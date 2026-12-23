import type { TabLoudnessState } from './mixer-balance';

// タブの音圧 (LUFS に相当する、聞こえる大きさ) と、ミキサーが計測している音量 (stepTabLoudness の遅い平均) の差を測る。
// 遅い平均は 40 ms ごとの RMS を dB で平均した値で、次の 2 つを区別できない。
// - 音の高さ: 同じ RMS でも、低い音は小さく、高い音は大きく聞こえる (k-weighting.ts)
// - 強弱: 話し声のように小さい部分の多い音は、dB の平均が、聞こえる大きさ (パワーの平均) より小さくなる
// 音圧はパワーの平均なので、短い悲鳴の後も大きいまま長く残る。音圧だけで補正を決めると、悲鳴の後に小さく鳴り続ける。
// 遅い平均は、大きな音にすぐ追いつき、終われば元に戻る。そこで、音量が大きく変わっている間はパワーの平均を
// 更新せず、変わる前の差を保って、音量の変化は遅い平均に任せる。それ以外の間は、遅い平均に差を足した値が
// パワーの平均そのものになる。

export type LoudnessOffsetConfig = {
  // パワーを平均する時定数 (秒)。遅い平均の時定数 (MixerConfig の loudnessTimeConstantSec) と揃える
  timeConstantSec: number;
  // 大きくなる向きの追従モードに入ったときに戻す差を、控える間隔 (秒)。この 1〜2 倍の秒数だけ前の差に戻す。
  // 音量が変わり始めてから追従モードに入るまでの約 0.5 秒以上にする
  checkpointIntervalSec: number;
  // 1 ブロックのパワーを、遅い平均からこの dB だけ大きい値までに抑える。追従モードに入らないごく短い音で、
  // パワーの平均が大きく動かないようにする
  maxBlockExcessDb: number;
  // 1 ブロックで遅い平均がこの dB を超えて動いたら、設定の変更などで値を置き換えたものとみなす
  replacedLoudnessStepDb: number;
  // 差の下限 (dB)。ほとんど聞こえない低音だけの音を、大きく持ち上げないため
  minOffsetDb: number;
};

export const LOUDNESS_OFFSET_CONFIG: LoudnessOffsetConfig = {
  timeConstantSec: 5,
  checkpointIntervalSec: 0.5,
  maxBlockExcessDb: 15,
  replacedLoudnessStepDb: 0.3,
  minOffsetDb: -12,
};

// 計測を始めた後の状態
type MeasuredLoudnessOffset = {
  // K 特性を掛けた音のパワーの平均
  weightedMeanSquare: number;
  // 平均した秒数
  measuredSec: number;
  // 最後のブロックでの遅い平均 (dB)
  loudnessDb: number;
  // 遅い平均に足すと音圧になる差 (dB、下限を掛ける前)
  offsetDb: number;
  // 控えた差。新しい方と、その 1 つ前
  recentCheckpointDb: number;
  olderCheckpointDb: number;
  // 新しい方の差を控えてから平均した秒数
  sinceCheckpointSec: number;
  // 大きくなる向きの追従モードに入る前の差。大きな音が終わって遅い平均が元の値に戻ったら、この差に戻す
  offsetBeforeRiseDb: number;
  // 最後のブロックで、大きくなる向きの追従モードだったか
  wasRising: boolean;
  // 最後のブロックで、大きな音が終わって元の値に戻るのを待っていたか (LevelsBeforeRise の awaitingRevert)
  wasAwaitingRevert: boolean;
};

// 未計測なら null
export type LoudnessOffsetState = MeasuredLoudnessOffset | null;

const dbToPower = (db: number): number => 10 ** (db / 10);
const powerToDb = (power: number): number => 10 * Math.log10(Math.max(power, Number.MIN_VALUE));

const startMeasuring = (
  weightedLevelDb: number,
  loudnessDb: number,
  dtSec: number,
  flags: Pick<MeasuredLoudnessOffset, 'wasRising' | 'wasAwaitingRevert'>,
): MeasuredLoudnessOffset => {
  const offsetDb = weightedLevelDb - loudnessDb;
  return {
    weightedMeanSquare: dbToPower(weightedLevelDb),
    measuredSec: dtSec,
    loudnessDb,
    offsetDb,
    recentCheckpointDb: offsetDb,
    olderCheckpointDb: offsetDb,
    sinceCheckpointSec: 0,
    offsetBeforeRiseDb: offsetDb,
    ...flags,
  };
};

// 遅い平均を平均以外の方法で動かしたブロックで、差を offsetDb にし、パワーの平均を遅い平均 + 差に合わせる。
const keepOffset = (
  state: MeasuredLoudnessOffset,
  offsetDb: number,
  loudnessDb: number,
): MeasuredLoudnessOffset => ({
  ...state,
  offsetDb,
  loudnessDb,
  weightedMeanSquare: dbToPower(loudnessDb + offsetDb),
  recentCheckpointDb: offsetDb,
  olderCheckpointDb: offsetDb,
  sinceCheckpointSec: 0,
});

// 計測値 1 ブロック分で状態を更新し、新しい状態オブジェクトを返す (引数は変更しない)。
// weightedLevelDb は、今回のブロックの K 特性を掛けた音量 (dB)。計測できなければ null。
// loudness は、今回のブロックで更新した後の音量の状態。上から順に判定する。
// 1. weightedLevelDb か遅い平均が null か、無音のブロックか、遅い平均を据え置いている間 (小さくなる向きの保留中) は、
//    state をそのまま返す
// 2. 最初のブロックなら、その値で計測を始める
// 3. 大きな音が終わって遅い平均が元の値に戻ったら、差も大きくなる前の値に戻す
// 4. 大きくなる向きの追従モードに入ったら、控えた差のうち古い方に戻す
// 5. 追従モードの間か、遅い平均を置き換えたブロックでは、差を保つ
// 6. それ以外は、パワーの平均を更新して差を求める。計測を始めてから時定数の秒数までは、それまでのブロックの
//    単純な平均にする。最初のブロックの値に長く引きずられないため
export const stepLoudnessOffset = (
  state: LoudnessOffsetState,
  weightedLevelDb: number | null,
  loudness: TabLoudnessState,
  dtSec: number,
  config: LoudnessOffsetConfig = LOUDNESS_OFFSET_CONFIG,
): LoudnessOffsetState => {
  const { loudnessDb, silentSec, dropPendingSec, catchUpDirection, levelsBeforeRise } = loudness;
  if (weightedLevelDb === null || loudnessDb === null || silentSec > 0 || dropPendingSec > 0) {
    return state;
  }
  const flags = {
    wasRising: catchUpDirection === 'rising',
    wasAwaitingRevert: levelsBeforeRise?.awaitingRevert === true,
  };
  if (state === null) return startMeasuring(weightedLevelDb, loudnessDb, dtSec, flags);
  const current = { ...state, ...flags };

  const reverted = state.wasAwaitingRevert && levelsBeforeRise?.awaitingRevert === false;
  if (reverted) return keepOffset(current, state.offsetBeforeRiseDb, loudnessDb);
  if (flags.wasRising && !state.wasRising) {
    const offsetBeforeRiseDb = state.olderCheckpointDb;
    return { ...keepOffset(current, offsetBeforeRiseDb, loudnessDb), offsetBeforeRiseDb };
  }
  const replaced = Math.abs(loudnessDb - state.loudnessDb) > config.replacedLoudnessStepDb;
  if (catchUpDirection !== null || replaced) return keepOffset(current, state.offsetDb, loudnessDb);

  const measuredSec = state.measuredSec + dtSec;
  const weight = Math.max(1 - Math.exp(-dtSec / config.timeConstantSec), dtSec / measuredSec);
  const blockPower = dbToPower(Math.min(weightedLevelDb, loudnessDb + config.maxBlockExcessDb));
  const weightedMeanSquare =
    state.weightedMeanSquare + weight * (blockPower - state.weightedMeanSquare);
  const offsetDb = powerToDb(weightedMeanSquare) - loudnessDb;
  const next = { ...current, weightedMeanSquare, measuredSec, loudnessDb, offsetDb };
  const sinceCheckpointSec = state.sinceCheckpointSec + dtSec;
  return sinceCheckpointSec < config.checkpointIntervalSec
    ? { ...next, sinceCheckpointSec }
    : {
      ...next,
      sinceCheckpointSec: 0,
      recentCheckpointDb: offsetDb,
      olderCheckpointDb: state.recentCheckpointDb,
    };
};

// コンプレッサーの設定を変えて、遅い平均が loudnessDb に、差が offsetShiftDb だけ変わると見積もったときに、
// 状態へ反映する。控えた差と、大きくなる前の差も同じだけ変える。
export const shiftLoudnessOffset = (
  state: LoudnessOffsetState,
  loudnessDb: number,
  offsetShiftDb: number,
): LoudnessOffsetState =>
  state === null
    ? null
    : {
      ...keepOffset(state, state.offsetDb + offsetShiftDb, loudnessDb),
      offsetBeforeRiseDb: state.offsetBeforeRiseDb + offsetShiftDb,
    };

// 遅い平均に足すと音圧になる差 (dB) を返す。未計測なら 0。
export const loudnessOffsetDb = (
  state: LoudnessOffsetState,
  config: LoudnessOffsetConfig = LOUDNESS_OFFSET_CONFIG,
): number => (state === null ? 0 : Math.max(config.minOffsetDb, state.offsetDb));
