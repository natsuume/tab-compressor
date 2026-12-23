export const METER_HZ = 30;
export const METER_INTERVAL_MS = Math.round(1000 / METER_HZ);

export const BROADCAST_CHANNEL_METERS = 'tab-volume-balancer/meters';

export const STORAGE_KEY_PREFIX = 'tab_';

export const OFFSCREEN_DOCUMENT_URL = 'src/offscreen/offscreen.html';

export const PARAM_SMOOTHING_TIME_CONSTANT = 0.02;

// AudioWorklet 内でブロックごとのエネルギー (平均二乗) を移動平均する窓の長さ (秒)。
// 低域の基本周期や語中のごく短い子音の谷を跨いでリップルを抑えつつ、追従の遅れを小さく保つ。
export const LEVELER_ENERGY_WINDOW_SEC = 0.04;

// Chromium の DynamicsCompressorNode が内部に持つ先読み遅延 (秒)。
// 入力と compressor 出力の時間位置を揃えるために、入力側のエネルギー窓をこの秒数以上遅らせる。
export const COMPRESSOR_PRE_DELAY_SEC = 0.006;

// 自動 Makeup とミキサーの合計ゲインを下げる向きに AudioWorklet 内でサンプルごとに平滑化する時定数 (秒)。
// 鳴り始めの音量合わせや設定の変更で、クリックノイズを防ぐ。
export const LEVELER_DOWN_APPLY_SMOOTHING_SEC = 0.03;

// 自動 Makeup とミキサーの合計ゲインを上げる向きに AudioWorklet 内でサンプルごとに平滑化する時定数 (秒)。
// コンプレッサーの設定を変えて補正を上げるときなどに、音量が急激に膨らんで聞こえないようにする。
export const LEVELER_UP_APPLY_SMOOTHING_SEC = 0.25;

// 音が出ていないタブでミキサーのゲインを平滑化する時定数 (秒)。
// 無音の間はゲインの段差が聞こえないので短くし、一時停止中に外した正の自動補正が再開音に残らないようにする。
export const LEVELER_SILENT_APPLY_SMOOTHING_SEC = 0.005;

// LEVELER_SILENT_APPLY_SMOOTHING_SEC を使うのは、推定出力の RMS がこの値 (dBFS) 未満のときだけにする。
// ミキサーのゲート (-50 dBFS) を下回る入力でも、Makeup などで持ち上げた出力が聞こえる大きさなら、
// ゲインの段差が聞こえるため。一時停止中の出力は 0 で、DB_FLOOR (-100 dBFS) になる。
export const MIXER_INAUDIBLE_OUTPUT_DB = -80;

export const DB_FLOOR = -100;
