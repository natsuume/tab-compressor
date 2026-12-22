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
// gainReductionDb は、いま圧縮で下がっている量 (dB)。
export const limitGainRaiseToCompression = (
  gainDb: number,
  before: GainBeforeCurveChange,
  gainReductionDb: number,
): number => {
  if (gainDb <= before.gainDb) return gainDb;
  const addedReductionDb = Math.max(0, gainReductionDb - before.gainReductionDb);
  return Math.min(gainDb, before.gainDb + addedReductionDb);
};
