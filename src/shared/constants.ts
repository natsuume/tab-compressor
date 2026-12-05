export const METER_HZ = 30;
export const METER_INTERVAL_MS = Math.round(1000 / METER_HZ);

export const BROADCAST_CHANNEL_METERS = 'tab-volume-balancer/meters';

// popup が Offscreen に、次のタイマーを待たずにメーター値を配信するよう求める BroadcastChannel の名前。
// メッセージの中身は使わない。
export const BROADCAST_CHANNEL_METER_REQUESTS = 'tab-volume-balancer/meter-requests';

// popup 生存検知用 Port の名前接頭辞。`monitor:<tabId>` 形式で接続する。
export const MONITOR_PORT_PREFIX = 'monitor:';

export const STORAGE_KEY_PREFIX = 'tab_';

export const OFFSCREEN_DOCUMENT_URL = 'src/offscreen/offscreen.html';

export const PARAM_SMOOTHING_TIME_CONSTANT = 0.02;

// 自動 Makeup のゲインを GainNode に反映するときの時定数 (秒)。
// 処理ループの tick ごとに目標値が変わるため、tick 間の段差を均す。
export const AUTO_MAKEUP_APPLY_SMOOTHING_SEC = 0.1;

// ミキサーのゲインを GainNode に反映するときの時定数 (秒)。
// 自動補正が下げる向きにすぐ移ったときや、手動オフセットを動かしたときの、ゲインの段差を均す。
// 音量の変化への追従の遅れに直列で加わるため、段差を均せる範囲で短くする。
export const MIXER_APPLY_SMOOTHING_SEC = 0.2;

// 音が出ていないタブのミキサーのゲインを GainNode に反映するときの時定数 (秒)。
// 無音の間はゲインの段差が聞こえないので短くし、一時停止中に外した正の自動補正が、
// 再開した直後の音に残らないようにする。
export const MIXER_SILENT_APPLY_SMOOTHING_SEC = 0.02;

// MIXER_SILENT_APPLY_SMOOTHING_SEC を使うのは、出力の RMS がこの値 (dBFS) 未満のときだけにする。
// ミキサーのゲート (-50 dBFS) を下回る入力でも、Makeup などで持ち上げた出力が聞こえる大きさなら、
// ゲインの段差が聞こえるため。一時停止中の出力は 0 で、DB_FLOOR (-100 dBFS) になる。
export const MIXER_INAUDIBLE_OUTPUT_DB = -80;

export const DB_FLOOR = -100;
