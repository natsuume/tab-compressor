import type { CommonCompressorSettings } from './common-compressor-settings';
import type { MixerSettings } from './mixer-settings';
import type { TabCompressorOverride } from './tab-compressor-override';

export type Msg =
  | { type: 'ENABLE_TAB'; tabId: number }
  | { type: 'DISABLE_TAB'; tabId: number }
  | { type: 'MONITOR_TAB'; tabId: number }
  // 自動有効化設定を ON にした直後に popup から送る。未操作のタブなら設定に従って ON にする
  | { type: 'APPLY_AUTO_ENABLE'; tabId: number }
  // popup → SW: 全タブ共通のコンプレッサー設定 (版数付き) を storage に保存した後に送る
  | { type: 'UPDATE_COMMON_COMPRESSOR_SETTINGS'; settings: CommonCompressorSettings }
  // SW → Offscreen: 共通設定を、上書きが無いタブのコンプレッサーに反映させる。Offscreen は版数の新しい方だけを採る
  | { type: 'SET_COMMON_COMPRESSOR_SETTINGS'; settings: CommonCompressorSettings }
  // popup → SW: タブごとの設定の上書きを storage に保存した後に送る。SW は storage の最新値を読んで転送する
  | { type: 'UPDATE_TAB_COMPRESSOR_OVERRIDE'; tabId: number }
  // SW → Offscreen: タブごとの設定の上書きを、そのタブのコンプレッサーに反映させる
  | {
    type: 'SET_TAB_COMPRESSOR_OVERRIDE';
    tabId: number;
    compressorOverride: TabCompressorOverride | null;
  }
  // SW → Offscreen: ON のタブのストリームを、タブごとのコンプレッサーを通して出力に接続する
  | {
    type: 'SET_STREAM';
    tabId: number;
    streamId: string;
    ratioPercent: number;
    commonSettings: CommonCompressorSettings;
    compressorOverride: TabCompressorOverride | null;
    mixerSettings: MixerSettings;
  }
  // SW → Offscreen: 指定 tabId のグラフが生きているかを確かめる
  | { type: 'PROBE_TAB_GRAPH'; tabId: number }
  | { type: 'DESTROY_GRAPH'; tabId: number }
  | { type: 'GRAPH_LOST'; tabId: number }
  // popup → SW: 手動比率 (0〜100%) を storage に保存した後に送る。SW → Offscreen: 同じ型でグラフに反映させる
  | { type: 'UPDATE_MIXER_RATIO'; tabId: number; ratioPercent: number }
  // popup → SW: ミキサー設定 (保存時刻付き) を storage に保存した後に送る
  | { type: 'UPDATE_MIXER_SETTINGS'; settings: MixerSettings }
  // SW → Offscreen: ミキサー設定を全タブのミキサーに反映させる。Offscreen は保存時刻の新しい方だけを採る
  | { type: 'SET_MIXER_SETTINGS'; settings: MixerSettings }
  // SW → Offscreen: タブが別ページへ移動したときに、そのタブの比率を中央 (50%) に戻し、自動補正の計測を始め直させる
  | { type: 'RESET_MIXER_TAB'; tabId: number }
  | { type: 'PING_OFFSCREEN' };

export type MsgType = Msg['type'];

export const isMsg = (value: unknown): value is Msg => {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as { type?: unknown };
  return typeof obj.type === 'string';
};

export const OFFSCREEN_TARGET = 'offscreen' as const;
export const BACKGROUND_TARGET = 'background' as const;

// Offscreen が「指定 tabId のグラフが存在しない」状態を示すために返す error 文字列。
export const OFFSCREEN_NO_GRAPH_ERROR = 'no graph for tab' as const;

export type TargetedMsg = Msg & { target: typeof OFFSCREEN_TARGET | typeof BACKGROUND_TARGET };
