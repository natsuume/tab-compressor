import { updateExponentialAverage } from './auto-makeup';
import { clampDb, meanSquareToDb } from './level-math';

// ミキサー: コンプレッサー ON のタブのうち「音が出ている」タブの音量の中央値に、各タブの音量を寄せる。
// 中央値を基準にすることで、1 つだけ極端に大きい (または小さい) タブに全体の基準が引っ張られない。
// 比べる相手がいない間は自動補正を動かさない。ON のタブが 1 つだけなら補正を 0 に戻し、
// 音が出ているタブが 1 つ以下の間は直前の補正を据え置く。
// 各タブのミキサーゲイン = 自動補正 (自動追従 ON のとき) + 手動オフセット。
// 自動追従 OFF のときは手動オフセットだけが掛かる、単純なタブ別ボリュームになる。
// 揃える音量 (バランス基準の音量) には手動 Makeup を含めない。手動 Makeup は自動 Makeup と同じく
// 基準に加算するオフセットなので、自動追従 ON でも「他のタブよりその dB だけ大きい・小さい」が残る。

// タブの音量は 2 つの速さの指数移動平均で測る。中央値の計算に使うのは遅い平均で、普段は長い時定数で
// 平均してコンテンツの細かな抑揚にゲインが揺れないようにする。速い平均と遅い平均の差が開いたときは
// 音量そのものが変わった (動画の切り替え・広告・場面転換など) とみなし、遅い平均も速い時定数で
// 追従させる (追従モード)。

// ミキサーの制御パラメータ。
export type MixerConfig = {
  // 遅い平均 (中央値の計算に使うタブの音量) の時定数 (秒)
  loudnessTimeConstantSec: number;
  // 速い平均の時定数 (秒)。追従モード中は遅い平均もこの時定数で更新する
  fastLoudnessTimeConstantSec: number;
  // 速い平均と遅い平均の差 (dB) がこれを超えたら追従モードを始める
  catchUpEnterDb: number;
  // 追従モード中に、速い平均と遅い平均の差 (dB) がこれ未満に戻ったら追従モードを終える。
  // 追従モード中は 2 つの平均が同じ時定数で同じ音量を追うため、差は入力のばらつきに関係なく一定の割合で
  // 縮む。その間、遅い平均と実際の音量の差は「2 つの平均の差 × (変化の大きさ ÷ catchUpEnterDb)」程度で
  // 推移するので、大きな変化でも追いつき切ってから抜けられるよう小さい値にする
  catchUpExitDb: number;
  // 入力の RMS (dBFS) がこれ未満のブロックは無音として扱い、音量の平均を更新しない
  gateDb: number;
  // 最後に音が出てからこの秒数までは「音が出ているタブ」として中央値の計算に含める
  soundingHoldSec: number;
  // 自動補正の下限 (dB)
  minAutoGainDb: number;
  // 自動補正の上限 (dB)
  maxAutoGainDb: number;
  // 状態を初期化してからこの秒数までのブロックは平均に使わない。コンプレッサーを ON にした直後は
  // compressor 出力側の AnalyserNode の窓 (2048 サンプル) がまだ新しい音で埋まっておらず、
  // 実際より低い値を平均の初期値にしてしまうため
  warmupSec: number;
};

export const MIXER_CONFIG: MixerConfig = {
  loudnessTimeConstantSec: 5,
  fastLoudnessTimeConstantSec: 0.5,
  catchUpEnterDb: 5,
  catchUpExitDb: 0.1,
  gateDb: -50,
  soundingHoldSec: 3,
  minAutoGainDb: -12,
  maxAutoGainDb: 12,
  warmupSec: 0.2,
};

// タブ 1 つ分の音量の計測状態。
export type TabLoudnessState = {
  // バランス基準の音量 (dB) の遅い平均。中央値の計算に使う。未計測なら null
  loudnessDb: number | null;
  // バランス基準の音量 (dB) の速い平均。未計測なら null
  fastLoudnessDb: number | null;
  // 遅い平均を速い時定数で更新している間 (追従モード) は true
  catchingUp: boolean;
  // 最後に入力がゲートを超えてからの経過秒
  silentSec: number;
  // 状態を初期化してからの経過秒 (warmupSec の判定に使う)
  elapsedSec: number;
};

// 未計測のタブは、一度も音が出ていない (経過秒が無限大) ものとして扱う。
export const INITIAL_TAB_LOUDNESS_STATE: TabLoudnessState = {
  loudnessDb: null,
  fastLoudnessDb: null,
  catchingUp: false,
  silentSec: Number.POSITIVE_INFINITY,
  elapsedSec: 0,
};

export type TabLoudnessMeasurement = {
  // 今回のブロックの入力 RMS (dBFS)。ゲート判定に使う
  inputDb: number;
  // 今回のブロックのバランス基準の音量 (dBFS)。compressor 出力が 0 で計測できなければ null
  balanceLevelDb: number | null;
  // 前回の計測からの経過秒
  dtSec: number;
};

// 計測値 1 ブロック分でタブの音量の状態を更新し、新しい状態オブジェクトを返す (引数は変更しない)。
// どの場合も elapsedSec に dtSec を足す。そのうえで上から順に判定する。
// 1. 足した後の elapsedSec が config.warmupSec 未満なら、それ以外のフィールドは据え置く
// 2. inputDb が config.gateDb 未満なら、silentSec に dtSec を足し、それ以外のフィールドは据え置く
// 3. balanceLevelDb が null なら、それ以外のフィールドは据え置く
// 4. それ以外は次の順に更新し、silentSec を 0 に戻す
//    a. fastLoudnessDb = updateExponentialAverage(
//         fastLoudnessDb, balanceLevelDb, dtSec, config.fastLoudnessTimeConstantSec)
//    b. 更新後の fastLoudnessDb と更新前の loudnessDb の差の絶対値で catchingUp を決める。
//       loudnessDb が未計測 (null) なら false。catchingUp が true だった場合は差が
//       config.catchUpExitDb 以上なら true、false だった場合は差が config.catchUpEnterDb を超えたら true
//    c. loudnessDb = updateExponentialAverage(loudnessDb, balanceLevelDb, dtSec, 時定数)
//       時定数は catchingUp が true なら config.fastLoudnessTimeConstantSec、
//       false なら config.loudnessTimeConstantSec
export const stepTabLoudness = (
  state: TabLoudnessState,
  measurement: TabLoudnessMeasurement,
  config: MixerConfig = MIXER_CONFIG,
): TabLoudnessState => {
  const elapsedSec = state.elapsedSec + measurement.dtSec;
  if (elapsedSec < config.warmupSec) {
    return { ...state, elapsedSec };
  }
  if (measurement.inputDb < config.gateDb) {
    return { ...state, silentSec: state.silentSec + measurement.dtSec, elapsedSec };
  }
  if (measurement.balanceLevelDb === null) {
    return { ...state, elapsedSec };
  }
  const fastLoudnessDb = updateExponentialAverage(
    state.fastLoudnessDb,
    measurement.balanceLevelDb,
    measurement.dtSec,
    config.fastLoudnessTimeConstantSec,
  );
  const catchingUp = decideCatchingUp(state, fastLoudnessDb, config);
  const loudnessDb = updateExponentialAverage(
    state.loudnessDb,
    measurement.balanceLevelDb,
    measurement.dtSec,
    catchingUp ? config.fastLoudnessTimeConstantSec : config.loudnessTimeConstantSec,
  );
  return { loudnessDb, fastLoudnessDb, catchingUp, silentSec: 0, elapsedSec };
};

// stepTabLoudness の手順 4-b。更新後の速い平均と更新前の遅い平均の差で、追従モードにするかを返す。
// 開始 (catchUpEnterDb) と終了 (catchUpExitDb) で閾値を分け、差が開始の閾値を下回った時点で
// 追従モードを抜けて、残りの差を遅い時定数で詰めることにならないようにする。
const decideCatchingUp = (
  state: TabLoudnessState,
  fastLoudnessDb: number,
  config: MixerConfig,
): boolean => {
  if (state.loudnessDb === null) return false;
  const differenceDb = Math.abs(fastLoudnessDb - state.loudnessDb);
  return state.catchingUp
    ? differenceDb >= config.catchUpExitDb
    : differenceDb > config.catchUpEnterDb;
};

// 「音が出ているタブ」か (中央値の計算に含めるか) を返す。
// loudnessDb が計測済みで、silentSec が config.soundingHoldSec 以下なら true。
export const isTabSounding = (
  state: TabLoudnessState,
  config: MixerConfig = MIXER_CONFIG,
): boolean => state.loudnessDb !== null && state.silentSec <= config.soundingHoldSec;

// 中央値を返す。空配列は null。奇数個は中央の値、偶数個は中央 2 値の平均。
// 引数の配列は並べ替えない (コピーしてから数値として並べる)。
export const computeMedian = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return (sorted[middle - 1] + sorted[middle]) / 2;
};

export type AutoBalanceInput = {
  tabId: number;
  loudnessDb: number | null;
  sounding: boolean;
};

// 各タブの自動補正 (dB) を tabId → 補正値の Map で返す。tabs はコンプレッサー ON の全タブ。
// Map に含めないタブは、呼び出し側が前回値を据え置く。上から順に判定する。
// 1. tabs が 2 件未満なら、すべてのタブに 0 を割り当てる。比べる相手のタブが存在しないので
//    補正しない (他のタブを閉じた・OFF にした後に補正が残らないようにする)
// 2. 対象 (sounding が true かつ loudnessDb が計測済みのタブ) が 2 件未満なら、空の Map を返す
//    (他のタブを一時停止しても、残ったタブの音量が跳ねないようにする)
// 3. それ以外は対象だけで中央値 M を求め、対象の各タブに
//    clamp(M - loudnessDb, config.minAutoGainDb, config.maxAutoGainDb) を割り当てる。
//    対象外のタブは Map に含めない
export const computeAutoBalanceGains = (
  tabs: readonly AutoBalanceInput[],
  config: MixerConfig = MIXER_CONFIG,
): Map<number, number> => {
  const gains = new Map<number, number>();
  if (tabs.length < 2) {
    for (const tab of tabs) gains.set(tab.tabId, 0);
    return gains;
  }

  const targets: { tabId: number; loudnessDb: number }[] = [];
  for (const tab of tabs) {
    if (tab.sounding && tab.loudnessDb !== null) {
      targets.push({ tabId: tab.tabId, loudnessDb: tab.loudnessDb });
    }
  }
  if (targets.length < 2) return gains;

  const median = computeMedian(targets.map((target) => target.loudnessDb));
  if (median === null) return gains;
  for (const target of targets) {
    gains.set(
      target.tabId,
      clampDb(median - target.loudnessDb, config.minAutoGainDb, config.maxAutoGainDb),
    );
  }
  return gains;
};

export type BalanceLevelInput = {
  // compressor 出力 (makeupGain 手前) の平均二乗
  compressedMeanSquare: number;
  // makeupGain の静的補正
  staticCompensationDb: number;
  // 自動 Makeup のゲイン。動作していなければ null (0 dB として扱う)
  autoMakeupDb: number | null;
};

// バランス基準の音量 (dBFS) を、compressor 出力の計測値に静的補正と自動 Makeup のゲインを足して求める。
// 手動 Makeup は基準に加算するオフセットとして残すため含めない (ファイル冒頭のコメントを参照)。
// meanSquareToDb(compressedMeanSquare) + staticCompensationDb + (autoMakeupDb ?? 0)
// compressedMeanSquare が 0 以下なら計測できないものとして null を返す
// (DB_FLOOR に丸めた値を音量として平均に入れないため)。
export const estimateBalanceLevelDb = (input: BalanceLevelInput): number | null => {
  if (input.compressedMeanSquare <= 0) return null;
  return (
    meanSquareToDb(input.compressedMeanSquare)
    + input.staticCompensationDb
    + (input.autoMakeupDb ?? 0)
  );
};

// mixerGain に設定するゲイン (dB) を返す。
// 自動追従 ON なら自動補正 + 手動オフセット、OFF なら手動オフセットのみ。
export const computeMixerGainDb = (
  autoBalanceGainDb: number,
  offsetDb: number,
  autoBalance: boolean,
): number => (autoBalance ? autoBalanceGainDb : 0) + offsetDb;
