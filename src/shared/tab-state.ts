import { STORAGE_KEY_PREFIX } from './constants';

// タブごとの有効状態。コンプレッサーの設定は、全タブ共通の CommonCompressorSettings と、
// タブごとの上書き (TabCompressorOverride) で管理する。
export type TabState = {
  enabled: boolean;
};

export const tabStorageKey = (tabId: number): string => `${STORAGE_KEY_PREFIX}${tabId}`;

export const parseTabStorageKey = (key: string): number | null => {
  if (!key.startsWith(STORAGE_KEY_PREFIX)) return null;
  const id = Number.parseInt(key.slice(STORAGE_KEY_PREFIX.length), 10);
  return Number.isFinite(id) ? id : null;
};
