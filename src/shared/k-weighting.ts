// 音の周波数ごとの聞こえやすさを補正するフィルター (ITU-R BS.1770-5 の K 特性)。
// 低い音は小さく、約 2 kHz より高い音は大きく評価する。計測にだけ使い、鳴らす音には掛けない。
// 係数は、規格の 48 kHz の表と同じ特性を任意のサンプルレートで求める式 (libebur128 と同じ) で計算する。

// 2 次フィルターの係数 (a0 で割った値)
type BiquadCoefficients = { b0: number; b1: number; b2: number; a1: number; a2: number };

// 1 段目: 高い音を約 4 dB 上げるシェルビング フィルター
const highShelfCoefficients = (sampleRate: number): BiquadCoefficients => {
  const centerHz = 1681.974450955533;
  const gainDb = 3.999843853973347;
  const q = 0.7071752369554196;
  const k = Math.tan((Math.PI * centerHz) / sampleRate);
  const highGain = 10 ** (gainDb / 20);
  const bandGain = highGain ** 0.4996667741545416;
  const a0 = 1 + k / q + k * k;
  return {
    b0: (highGain + (bandGain * k) / q + k * k) / a0,
    b1: (2 * (k * k - highGain)) / a0,
    b2: (highGain - (bandGain * k) / q + k * k) / a0,
    a1: (2 * (k * k - 1)) / a0,
    a2: (1 - k / q + k * k) / a0,
  };
};

// 2 段目: 約 38 Hz より低い音を下げるハイパス フィルター
const highPassCoefficients = (sampleRate: number): BiquadCoefficients => {
  const cutoffHz = 38.13547087602444;
  const q = 0.5003270373238773;
  const k = Math.tan((Math.PI * cutoffHz) / sampleRate);
  const a0 = 1 + k / q + k * k;
  return { b0: 1, b1: -2, b2: 1, a1: (2 * (k * k - 1)) / a0, a2: (1 - k / q + k * k) / a0 };
};

// 997 Hz でのフィルターのゲイン (dB)。引くと、約 1 kHz の正弦波の値が RMS と同じになる
const GAIN_AT_997_HZ_DB = 0.691;

// チャンネルごとの音のパワーの平均を返す計測器。呼ぶたびに続きの音を渡す
export type MeanSquareMeter = (channels: readonly Float32Array[]) => number;

// これより小さいフィルターの内部の値は 0 にする。無音が続くと値が非正規化数まで小さくなり、計算が遅くなるため
const NEGLIGIBLE_FILTER_STATE = 1e-20;
const dropNegligible = (value: number): number =>
  Math.abs(value) < NEGLIGIBLE_FILTER_STATE ? 0 : value;

// 2 次フィルター 1 段を作る。呼ぶたびに続きのサンプルを渡す
const createBiquad = ({ b0, b1, b2, a1, a2 }: BiquadCoefficients): ((sample: number) => number) => {
  let state1 = 0;
  let state2 = 0;
  return (sample) => {
    const output = b0 * sample + state1;
    state1 = dropNegligible(b1 * sample - a1 * output + state2);
    state2 = dropNegligible(b2 * sample - a2 * output);
    return output;
  };
};

const createKWeightingFilter = (sampleRate: number): ((sample: number) => number) => {
  const highShelf = createBiquad(highShelfCoefficients(sampleRate));
  const highPass = createBiquad(highPassCoefficients(sampleRate));
  return (sample) => highPass(highShelf(sample));
};

// K 特性を掛けた後のパワーの平均を測る計測器を作る。フィルターの状態はチャンネルごとに持つ。
// 規格ではチャンネルのパワーを合計するが、RMS の計測 (measureMultiChannelStats) と同じく平均にする。
// 左右が同じ音なら、モノラルでもステレオでも同じ値になる。
export const createKWeightedMeter = (sampleRate: number): MeanSquareMeter => {
  const powerScale = 10 ** (-GAIN_AT_997_HZ_DB / 10);
  const filters: ((sample: number) => number)[] = [];
  return (channels) => {
    let sumSquares = 0;
    let sampleCount = 0;
    for (const [index, samples] of channels.entries()) {
      const filter = (filters[index] ??= createKWeightingFilter(sampleRate));
      for (let i = 0; i < samples.length; i += 1) {
        const weighted = filter(samples[i] ?? 0);
        sumSquares += weighted * weighted;
      }
      sampleCount += samples.length;
    }
    return sampleCount === 0 ? 0 : (sumSquares / sampleCount) * powerScale;
  };
};
