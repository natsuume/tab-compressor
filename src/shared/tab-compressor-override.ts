import type {
  CommonCompressorSettings,
  CompressorSettings,
} from './common-compressor-settings';

// タブごとのコンプレッサー設定の上書き。chrome.storage.session にタブごとの別キーで保存する。
// enabled=true の間、そのタブのコンプレッサーには全タブ共通の設定の代わりにこの設定を使う。
// enabled=false に戻しても設定の値は残し、再び true にしたときに同じ値から使えるようにする。
export type TabCompressorOverride = CompressorSettings & {
  enabled: boolean;
};

export const tabCompressorOverrideStorageKey = (tabId: number): string =>
  `compressor_override_${String(tabId)}`;

// storage から読んだ値を TabCompressorOverride に整える。
// object でない値と、params が object でない値は、上書きが無いもの (null) として扱う。
// presetId が不正なら 'custom' に、enabled が true 以外なら false にする。
export const normalizeTabCompressorOverride = (_raw: unknown): TabCompressorOverride | null => {
  throw new Error('not implemented');
};

// タブのコンプレッサーに実際に使う設定を返す。上書きが有効ならその設定、それ以外は共通設定。
export const resolveCompressorSettings = (
  _common: CommonCompressorSettings,
  _override: TabCompressorOverride | null,
): CompressorSettings => {
  throw new Error('not implemented');
};

// 上書きの有効・無効を切り替えた値を返す。まだ上書きが無いタブでは、共通設定の値を写して作る
// (切り替えた瞬間に音が変わらないようにするため)。
export const switchTabCompressorOverride = (
  _current: TabCompressorOverride | null,
  _enabled: boolean,
  _common: CommonCompressorSettings,
): TabCompressorOverride => {
  throw new Error('not implemented');
};
