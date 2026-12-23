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
  // 計測を始めてからこの秒数までは、最初の差を保つ。この間の補正はすぐに目標に合わせるので (MixerConfig の
  // initialAlignSec)、短い破裂音などで差が大きくなると、補正が一度に下がるため
  startupHoldSec: number;
  // 最初の差を、この秒数だけ計測した平均とみなす。計測した時間が短い間に、短い音で差が大きく動かないようにする
  initialMeasuredSec: number;
  // 大きくなる向きの追従モードに入ったときに戻す差を、控える間隔 (秒)。この 1〜2 倍の秒数だけ前の差に戻す。
  // 音量が変わり始めてから追従モードに入るまでの約 0.5 秒以上にする
  checkpointIntervalSec: number;
  // 1 ブロックのパワーを、今の音圧 (遅い平均 + 差) からこの dB だけ大きい値までに抑える。追従モードに入らない
  // ごく短い音で、パワーの平均が大きく動かないようにする。今の音圧から測るので、鋭い音が繰り返すときは、音圧が
  // 上がるにつれて抑える値も上がり、実際のパワーの平均に近づく
  maxBlockExcessDb: number;
  // 最初のブロックの差の上限 (dB)。K 特性で大きくなるのは最大でも約 3.3 dB なので、これより大きい差は、鳴り始めの
  // 雑音などがフィルターに残ったものとみなす
  maxInitialOffsetDb: number;
  // 差の下限 (dB)。ほとんど聞こえない低音だけの音を、大きく持ち上げないため
  minOffsetDb: number;
};

export const LOUDNESS_OFFSET_CONFIG: LoudnessOffsetConfig = {
  timeConstantSec: 5,
  startupHoldSec: 0.5,
  initialMeasuredSec: 1,
  checkpointIntervalSec: 0.5,
  maxBlockExcessDb: 15,
  maxInitialOffsetDb: 4,
  minOffsetDb: -12,
};

// 音圧との差と、コンプレッサーの設定の変更で差が変わると予測した量
type OffsetEstimate = {
  // 遅い平均に足すと音圧になる差 (dB、下限を掛ける前)
  offsetDb: number;
  // 設定の変更で差が変わると予測した量の合計のうち、まだ計測で置き換わっていない分 (dB)。
  // 圧縮を強めると負、弱めると正の向きに動き、元の設定に戻せば 0 に戻る
  predictedShiftDb: number;
  // predictedShiftDb のうち、offsetDb に反映した分 (dB、0 以下)
  appliedShiftDb: number;
  // 差を求めるために計測した秒数。遅い平均を据え置いている間は数えない。追従モードの間は、続きの音で差を早く
  // 測り直せるよう、LoudnessOffsetConfig の startupHoldSec までに抑える
  measuredSec: number;
};

// 計測を始めた後の状態
type MeasuredLoudnessOffset = {
  // K 特性を掛けた音のパワーの平均。遅い平均 + 差 に等しい
  weightedMeanSquare: number;
  // 今の差
  current: OffsetEstimate;
  // 控えた差。新しい方と、その 1 つ前
  recentCheckpoint: OffsetEstimate;
  olderCheckpoint: OffsetEstimate;
  // 新しい方の差を控えてから平均した秒数
  sinceCheckpointSec: number;
  // 大きくなる向きの追従モードに入る前の差。大きな音が終わって遅い平均が元の値に戻ったら、この差に戻す
  beforeRise: OffsetEstimate;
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
  config: LoudnessOffsetConfig,
): MeasuredLoudnessOffset => {
  const estimate = {
    offsetDb: Math.min(config.maxInitialOffsetDb, weightedLevelDb - loudnessDb),
    predictedShiftDb: 0,
    appliedShiftDb: 0,
    measuredSec: dtSec,
  };
  return {
    weightedMeanSquare: dbToPower(loudnessDb + estimate.offsetDb),
    current: estimate,
    recentCheckpoint: estimate,
    olderCheckpoint: estimate,
    sinceCheckpointSec: 0,
    beforeRise: estimate,
    ...flags,
  };
};

// 遅い平均が平均以外の方法で loudnessDb に動いたときに、差を estimate にし、パワーの平均を遅い平均 + 差に合わせる。
const keepOffset = (
  state: MeasuredLoudnessOffset,
  estimate: OffsetEstimate,
  loudnessDb: number,
): MeasuredLoudnessOffset => ({
  ...state,
  weightedMeanSquare: dbToPower(loudnessDb + estimate.offsetDb),
  current: estimate,
  recentCheckpoint: estimate,
  olderCheckpoint: estimate,
  sinceCheckpointSec: 0,
});

// 計測値 1 ブロック分で状態を更新し、新しい状態オブジェクトを返す (引数は変更しない)。
// weightedLevelDb は、今回のブロックの K 特性を掛けた音量 (dB)。計測できなければ null。
// loudness は、今回のブロックで更新した後の音量の状態。上から順に判定する。
// 1. weightedLevelDb か遅い平均が null か、無音のブロックなら、state をそのまま返す
// 2. 大きな音が終わって遅い平均が元の値に戻ったら、差も大きくなる前の値に戻す。元の値に戻るのと同時に、小さくなる
//    向きの保留が始まることもあるので、3 より先に判定する
// 3. 遅い平均を据え置いている間 (小さくなる向きの保留中) は、state をそのまま返す
// 4. 最初のブロックなら、その値で計測を始める
// 5. 大きくなる向きの追従モードに入ったら、控えた差のうち古い方に戻す。その値を、大きくなる前の差として覚える。
//    既に元の値に戻るのを待っている間は、待っている値 (levelsBeforeRise) が変わらないので、覚え直さない
// 6. 追従モードの間と、計測を始めてから config.startupHoldSec までは、差を保つ。追従モードの後は、別の音源に
//    切り替わったときに前の音源の差を長く持ち越さないよう、計測を始めた直後と同じ速さで差を測り直す。悲鳴などの
//    短い音で測り直した差は、2 で元に戻る
// 7. それ以外は、パワーの平均を更新して差を求める。計測した秒数が時定数より短い間は、最初の差を
//    config.initialMeasuredSec 秒分とみなした単純な平均にする。最初のブロックの値に長く引きずられないため
// 設定の変更で遅い平均を置き換えたときは、この関数ではなく applyPredictedOffsetShift で差を保つ。
export const stepLoudnessOffset = (
  state: LoudnessOffsetState,
  weightedLevelDb: number | null,
  loudness: TabLoudnessState,
  dtSec: number,
  config: LoudnessOffsetConfig = LOUDNESS_OFFSET_CONFIG,
): LoudnessOffsetState => {
  const { loudnessDb, silentSec, dropPendingSec, catchUpDirection, levelsBeforeRise } = loudness;
  if (weightedLevelDb === null || loudnessDb === null || silentSec > 0) return state;
  const flags = {
    wasRising: catchUpDirection === 'rising',
    wasAwaitingRevert: levelsBeforeRise?.awaitingRevert === true,
  };
  const reverted = state?.wasAwaitingRevert === true && levelsBeforeRise?.awaitingRevert === false;
  if (state !== null && reverted) {
    return keepOffset({ ...state, ...flags }, state.beforeRise, loudnessDb);
  }
  if (dropPendingSec > 0) return state;
  if (state === null) return startMeasuring(weightedLevelDb, loudnessDb, dtSec, flags, config);

  const next = { ...state, ...flags };
  if (flags.wasRising && !state.wasRising) {
    const beforeRise = state.wasAwaitingRevert ? state.beforeRise : state.olderCheckpoint;
    return { ...keepOffset(next, state.olderCheckpoint, loudnessDb), beforeRise };
  }
  if (catchUpDirection !== null) {
    const measuredSec = Math.min(state.current.measuredSec, config.startupHoldSec);
    return keepOffset(next, { ...state.current, measuredSec }, loudnessDb);
  }

  const measuredSec = state.current.measuredSec + dtSec;
  if (measuredSec < config.startupHoldSec) {
    return keepOffset(next, { ...state.current, measuredSec }, loudnessDb);
  }
  const averagedSec = measuredSec - config.startupHoldSec + config.initialMeasuredSec;
  const weight = Math.max(1 - Math.exp(-dtSec / config.timeConstantSec), dtSec / averagedSec);
  const maxBlockLevelDb = powerToDb(state.weightedMeanSquare) + config.maxBlockExcessDb;
  const blockPower = dbToPower(Math.min(weightedLevelDb, maxBlockLevelDb));
  const weightedMeanSquare =
    state.weightedMeanSquare + weight * (blockPower - state.weightedMeanSquare);
  // 予測は、計測した値がパワーの平均に入った分だけ薄れる
  const current = {
    offsetDb: powerToDb(weightedMeanSquare) - loudnessDb,
    predictedShiftDb: state.current.predictedShiftDb * (1 - weight),
    appliedShiftDb: state.current.appliedShiftDb * (1 - weight),
    measuredSec,
  };
  const measured = { ...next, weightedMeanSquare, current };
  const sinceCheckpointSec = state.sinceCheckpointSec + dtSec;
  return sinceCheckpointSec < config.checkpointIntervalSec
    ? { ...measured, sinceCheckpointSec }
    : {
      ...measured,
      sinceCheckpointSec: 0,
      recentCheckpoint: current,
      olderCheckpoint: state.recentCheckpoint,
    };
};

// 差が shiftDb (dB) だけ変わるという予測を加え、予測の合計のうち負 (圧縮を強めた) の分だけを差に反映する。
const applyPredictedShift = (estimate: OffsetEstimate, shiftDb: number): OffsetEstimate => {
  const predictedShiftDb = estimate.predictedShiftDb + shiftDb;
  const appliedShiftDb = Math.min(0, predictedShiftDb);
  return {
    ...estimate,
    offsetDb: estimate.offsetDb + appliedShiftDb - estimate.appliedShiftDb,
    predictedShiftDb,
    appliedShiftDb,
  };
};

// コンプレッサーの設定の変更で差が変わると予測した量 (dB)
export type PredictedOffsetShift = {
  // 今の音の差
  currentDb: number;
  // 大きくなる前の音の差
  beforeRiseDb: number;
};

// コンプレッサーの設定を変えて、遅い平均を loudnessDb に置き換えたときに、差の予測を反映する。
// 予測の合計が負 (圧縮を強めた) の分だけを反映するのは、実際のコンプレッサーは音が小さくなった後もしばらく圧縮を
// 続け、カーブから求めるほど強弱が縮んでいないため。弱めたときにも反映すると差を大きくしすぎる (Chrome での計測
// では 6 dB ほど小さく鳴る)。反映しない分も合計には含めるので、弱めてから元に戻したときも、強めてから元に
// 戻したときも、差は元の値に戻る。
export const shiftLoudnessOffset = (
  state: LoudnessOffsetState,
  loudnessDb: number,
  shift: PredictedOffsetShift,
): LoudnessOffsetState =>
  state === null
    ? null
    : {
      ...keepOffset(state, applyPredictedShift(state.current, shift.currentDb), loudnessDb),
      // 大きくなり始めた直後かもしれないので、控えた差は今の差で置き換えず、同じ予測を反映して残す
      recentCheckpoint: applyPredictedShift(state.recentCheckpoint, shift.currentDb),
      olderCheckpoint: applyPredictedShift(state.olderCheckpoint, shift.currentDb),
      sinceCheckpointSec: state.sinceCheckpointSec,
      beforeRise: applyPredictedShift(state.beforeRise, shift.beforeRiseDb),
    };

// 遅い平均に足すと音圧になる差 (dB) を返す。未計測なら 0。
export const loudnessOffsetDb = (
  state: LoudnessOffsetState,
  config: LoudnessOffsetConfig = LOUDNESS_OFFSET_CONFIG,
): number => (state === null ? 0 : Math.max(config.minOffsetDb, state.current.offsetDb));

// 大きくなる向きの追従モードに入る前の音の差 (dB) を返す。未計測なら 0。
export const loudnessOffsetBeforeRiseDb = (
  state: LoudnessOffsetState,
  config: LoudnessOffsetConfig = LOUDNESS_OFFSET_CONFIG,
): number => (state === null ? 0 : Math.max(config.minOffsetDb, state.beforeRise.offsetDb));
