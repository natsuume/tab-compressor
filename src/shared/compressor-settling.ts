// コンプレッサーは Attack の速さで掛かっていくため、鳴り始めやカーブを変えた直後は、静的カーブどおりには
// 圧縮されていない。その間の音量の計測とゲインの扱いを決める。

// 圧縮が掛かりきるまでの時間とみなす、Attack の時間に対する倍率。Attack は 10 dB 下げるのに掛かる時間なので、
// 40 dB 下がる圧縮までを見込む
const SETTLING_ATTACK_RATIO = 4;

// 完全な無音がこの秒数続いたら、コンプレッサーの圧縮が解け、再開したときに掛かり直すとみなす
export const COMPRESSOR_RELEASED_SILENCE_SEC = 1;

export const computeCompressorSettlingSec = (attackMs: number): number =>
  (Math.max(0, attackMs) / 1000) * SETTLING_ATTACK_RATIO;

// カーブを変える直前の状態。圧縮が掛かりきるまで、ゲインを上げる量の上限を決めるのに使う
export type GainBeforeCurveChange = {
  // 音に掛けていたゲイン (自動補正 + 自動 Makeup、dB)
  gainDb: number;
  // 圧縮で下がっていた量 (圧縮前の音量 - 圧縮後の音量、dB)
  gainReductionDb: number;
};

// カーブを変えた後のゲイン gainDb を、変える前から実際に圧縮で下がった分までの引き上げに抑えた値を返す。
// 圧縮が掛かる前にゲインを上げきると、その間大きすぎる音が出るため。下げるときは抑えない。
// gainReductionDb は、変えてから今までに圧縮で下がった量の最大 (dB)。
export const limitGainRaiseToCompression = (
  gainDb: number,
  before: GainBeforeCurveChange,
  gainReductionDb: number,
): number => {
  if (gainDb <= before.gainDb) return gainDb;
  const addedReductionDb = Math.max(0, gainReductionDb - before.gainReductionDb);
  return Math.min(gainDb, before.gainDb + addedReductionDb);
};

// 音が止まる前に平均した音量。再開した直後の音量の上限を決めるのに使う
export type AveragedLevels = {
  // 圧縮前の音量 (dB)
  inputLoudnessDb: number;
  // 圧縮後の音量 (dB)
  loudnessDb: number;
};

// 再開してから圧縮が掛かりきるまでの、圧縮後の音量 measuredLevelDb を、止まる前と同じだけ圧縮されたときの
// 音量までに抑えた値を返す。掛かりきる前の大きい音量を使うと、その後に圧縮で下がった分を「音源が静かに
// なった」とみなし、小さく鳴り続けるため。
// 音源が止まる前の平均より大きければ (sourceDb > inputLoudnessDb)、その分は上限を上げる。
// 静的カーブの出力を上限にしないのは、強弱のある音に遅い Attack を使うと、カーブどおりには圧縮されないため。
export const limitLevelAfterResume = (
  measuredLevelDb: number,
  sourceDb: number,
  averaged: AveragedLevels,
): number =>
  Math.min(
    measuredLevelDb,
    averaged.loudnessDb + Math.max(0, sourceDb - averaged.inputLoudnessDb),
  );

// これより静的カーブ上の圧縮量が小さいと、実際の圧縮量との比が計測の誤差で大きく変わるため、比を求めない (dB)
const MIN_CURVE_REDUCTION_DB = 1;
// 実際の圧縮量が静的カーブ上の圧縮量の何倍までなら、比として使うか
const MAX_COMPRESSION_SCALE = 2;

// 平均した音量での実際の圧縮量が、静的カーブ上の圧縮量の何倍かを返す。カーブを変えたときの音量の変化を、
// 静的カーブから見積もった値にこの比を掛けて求める。強弱のある音では、Attack が遅いとカーブほどには圧縮されず、
// Attack が速いとピークに反応してカーブより大きく圧縮されるため。
// curveOutputDb は、inputLoudnessDb を静的カーブに当てたときの出力 (dB)。
export const measureCompressionScale = (
  averaged: AveragedLevels,
  curveOutputDb: number,
): number => {
  const curveReductionDb = averaged.inputLoudnessDb - curveOutputDb;
  if (curveReductionDb < MIN_CURVE_REDUCTION_DB) return 1;
  const measuredReductionDb = averaged.inputLoudnessDb - averaged.loudnessDb;
  return Math.min(MAX_COMPRESSION_SCALE, Math.max(0, measuredReductionDb / curveReductionDb));
};
