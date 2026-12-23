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

// TODO: 以下の 3 つの関数は未実装 (差を常に 0 dB とする)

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
  _weightedLevelDb: number | null,
  _loudness: TabLoudnessState,
  _dtSec: number,
  _config: LoudnessOffsetConfig = LOUDNESS_OFFSET_CONFIG,
): LoudnessOffsetState => {
  return state;
};

// コンプレッサーの設定を変えて、遅い平均が loudnessDb に、差が offsetShiftDb だけ変わると見積もったときに、
// 状態へ反映する。控えた差と、大きくなる前の差も同じだけ変える。
export const shiftLoudnessOffset = (
  state: LoudnessOffsetState,
  _loudnessDb: number,
  _offsetShiftDb: number,
): LoudnessOffsetState => state;

// 遅い平均に足すと音圧になる差 (dB) を返す。未計測なら 0。
export const loudnessOffsetDb = (
  _state: LoudnessOffsetState,
  _config: LoudnessOffsetConfig = LOUDNESS_OFFSET_CONFIG,
): number => 0;
