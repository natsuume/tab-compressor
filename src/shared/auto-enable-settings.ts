import type { TabState } from './tab-state';

// 全タブ共通の自動有効化設定。chrome.storage.local に保存し、ブラウザ再起動後も保持する。
// enabled=true のとき、まだ一度も操作していないタブ (TabState が無いタブ) で popup を開くと、
// そのタブを自動で ON (マスターバスへ接続) にする。
export type AutoEnableSettings = {
  enabled: boolean;
};

export const AUTO_ENABLE_SETTINGS_STORAGE_KEY = 'auto_enable_settings';

export const DEFAULT_AUTO_ENABLE_SETTINGS: AutoEnableSettings = {
  enabled: false,
};

export const normalizeAutoEnableSettings = (raw: unknown): AutoEnableSettings => {
  if (typeof raw !== 'object' || raw === null) return DEFAULT_AUTO_ENABLE_SETTINGS;
  const enabled = 'enabled' in raw ? raw.enabled : undefined;
  return {
    enabled: typeof enabled === 'boolean' ? enabled : DEFAULT_AUTO_ENABLE_SETTINGS.enabled,
  };
};

export const loadAutoEnableSettings = async (): Promise<AutoEnableSettings> => {
  const result = await chrome.storage.local.get(AUTO_ENABLE_SETTINGS_STORAGE_KEY);
  return normalizeAutoEnableSettings(result[AUTO_ENABLE_SETTINGS_STORAGE_KEY]);
};

export const saveAutoEnableSettings = async (settings: AutoEnableSettings): Promise<void> => {
  await chrome.storage.local.set({ [AUTO_ENABLE_SETTINGS_STORAGE_KEY]: settings });
};

// popup を開いたタブを自動で ON にするかを判断する。
// ON にする場合は保存すべき TabState ({ enabled: true }) を返し、しない場合は null を返す。
export const decideAutoEnableState = (
  prev: TabState | undefined,
  wasManuallyDisabled: boolean,
  settings: AutoEnableSettings,
): TabState | null => {
  if (prev !== undefined) return null;
  if (wasManuallyDisabled) return null;
  if (!settings.enabled) return null;
  return { enabled: true };
};
