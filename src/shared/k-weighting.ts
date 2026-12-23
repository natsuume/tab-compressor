// 音の周波数ごとの聞こえやすさを補正するフィルター (ITU-R BS.1770-5 の K 特性)。
// 低い音は小さく、約 2 kHz より高い音は大きく評価する。計測にだけ使い、鳴らす音には掛けない。
// 係数は、規格の 48 kHz の表と同じ特性を任意のサンプルレートで求める式 (libebur128 と同じ) で計算する。

// チャンネルごとの音のパワーの平均を返す計測器。呼ぶたびに続きの音を渡す
export type MeanSquareMeter = (channels: readonly Float32Array[]) => number;

// K 特性を掛けた後のパワーの平均を測る計測器を作る。フィルターの状態はチャンネルごとに持つ。
// 規格ではチャンネルのパワーを合計するが、RMS の計測 (measureMultiChannelStats) と同じく平均にする。
// 左右が同じ音なら、モノラルでもステレオでも同じ値になる。
// TODO: 未実装 (常に 0 を返す)
export const createKWeightedMeter = (_sampleRate: number): MeanSquareMeter => () => 0;
