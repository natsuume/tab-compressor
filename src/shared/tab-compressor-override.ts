import {
  isActivePresetRef,
  type CommonCompressorSettings,
  type CompressorSettings,
} from './common-compressor-settings';
import { normalizeCompressorParams } from './compressor-params';

// タブごとのコンプレッサー設定の上書き。chrome.storage.session にタブごとの別キーで保存する。
// enabled=true の間、そのタブのコンプレッサーには全タブ共通の設定の代わりにこの設定を使う。
// enabled=false に戻しても設定の値は残し、再び true にしたときに同じ値から使えるようにする。
export type TabCompressorOverride = CompressorSettings & {
  enabled: boolean;
};

const STORAGE_KEY_PREFIX = 'compressor_override_';

export const tabCompressorOverrideStorageKey = (tabId: number): string =>
  `${STORAGE_KEY_PREFIX}${String(tabId)}`;

// storage のキーがタブごとの設定の上書きのものなら、そのタブの ID を返す。それ以外は null
export const parseTabCompressorOverrideStorageKey = (key: string): number | null => {
  if (!key.startsWith(STORAGE_KEY_PREFIX)) return null;
  const tabIdText = key.slice(STORAGE_KEY_PREFIX.length);
  return /^\d+$/.test(tabIdText) ? Number(tabIdText) : null;
};

// storage から読んだ値を TabCompressorOverride に整える。
// object でない値と、params が object でない値は、上書きが無いもの (null) として扱う。
// presetId が不正なら 'custom' に、enabled が true 以外なら false にする。
export const normalizeTabCompressorOverride = (raw: unknown): TabCompressorOverride | null => {
  if (typeof raw !== 'object' || raw === null) return null;
  const params = 'params' in raw ? raw.params : undefined;
  if (typeof params !== 'object' || params === null) return null;
  const presetId = 'presetId' in raw ? raw.presetId : undefined;
  return {
    enabled: 'enabled' in raw && raw.enabled === true,
    presetId: isActivePresetRef(presetId) ? presetId : 'custom',
    params: normalizeCompressorParams(params),
  };
};

// タブのコンプレッサーに実際に使う設定を返す。上書きが有効ならその設定、それ以外は共通設定。
export const resolveCompressorSettings = (
  common: CommonCompressorSettings,
  override: TabCompressorOverride | null,
): CompressorSettings => {
  const { presetId, params } = override?.enabled === true ? override : common;
  return { presetId, params };
};

// 上書きの有効・無効を切り替えた値を返す。まだ上書きが無いタブでは、共通設定の値を写して作る
// (切り替えた瞬間に音が変わらないようにするため)。
export const switchTabCompressorOverride = (
  current: TabCompressorOverride | null,
  enabled: boolean,
  common: CommonCompressorSettings,
): TabCompressorOverride => {
  const { presetId, params } = current ?? common;
  return { enabled, presetId, params };
};

export const loadTabCompressorOverride = async (
  tabId: number,
): Promise<TabCompressorOverride | null> => {
  const key = tabCompressorOverrideStorageKey(tabId);
  const result = await chrome.storage.session.get(key);
  return normalizeTabCompressorOverride(result[key]);
};

export const saveTabCompressorOverride = async (
  tabId: number,
  override: TabCompressorOverride,
): Promise<void> => {
  await chrome.storage.session.set({ [tabCompressorOverrideStorageKey(tabId)]: override });
};
