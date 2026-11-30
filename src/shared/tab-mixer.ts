import { clampDb } from './level-math';

// タブごとのミキサーの状態。いずれも chrome.storage.session にタブごとの別キーで保存する。
// - 手動オフセット: popup がスライダーの操作で書く。別ページへの移動でリセットする設定が ON なら、
//   SW も 0 dB を書く (どちらも値を丸ごと書くだけなので、後から書いた方が残る)
// - タイトル: popup を開いたときに SW が書く
// - ページの URL: 別ページへの移動を判定するため、SW がナビゲーションのたびに書く
// 書き手が異なるため、キーを分けて読み込み→書き込みの競合を避ける。
// tabStorageKey の接頭辞 'tab_' と混ざらないよう、'mixer_' で始まるキーにする。

// 手動オフセットのスライダーの範囲。
export const MIXER_OFFSET_RANGE = { min: -12, max: 12, step: 0.5, unit: 'dB' } as const;

export const mixerOffsetStorageKey = (tabId: number): string => `mixer_offset_${tabId}`;

export const mixerTitleStorageKey = (tabId: number): string => `mixer_title_${tabId}`;

export const mixerPageUrlStorageKey = (tabId: number): string => `mixer_page_url_${tabId}`;

// storage から読んだ手動オフセットを dB 値に整える。
// - 有限の number なら MIXER_OFFSET_RANGE の min / max の範囲に収める
// - それ以外 (未保存の undefined・NaN・Infinity・文字列など) は 0 (音量を変えない)
export const normalizeMixerOffsetDb = (raw: unknown): number => {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  return clampDb(raw, MIXER_OFFSET_RANGE.min, MIXER_OFFSET_RANGE.max);
};

// chrome.storage.session からタブの手動オフセット (dB) を読み込む。未保存なら 0。
export const loadMixerOffsetDb = async (tabId: number): Promise<number> => {
  const key = mixerOffsetStorageKey(tabId);
  const result = await chrome.storage.session.get(key);
  return normalizeMixerOffsetDb(result[key]);
};

// chrome.storage.session にタブの手動オフセット (dB) を保存する。
export const saveMixerOffsetDb = async (tabId: number, offsetDb: number): Promise<void> => {
  await chrome.storage.session.set({ [mixerOffsetStorageKey(tabId)]: offsetDb });
};

// chrome.storage.session から記録済みのタブのタイトルを読み込む。未記録 (または文字列以外) なら null。
export const loadTabTitle = async (tabId: number): Promise<string | null> => {
  const key = mixerTitleStorageKey(tabId);
  const result = await chrome.storage.session.get(key);
  const title = result[key];
  return typeof title === 'string' ? title : null;
};

// chrome.storage.session にタブのタイトルを記録する。
export const saveTabTitle = async (tabId: number, title: string): Promise<void> => {
  await chrome.storage.session.set({ [mixerTitleStorageKey(tabId)]: title });
};

// chrome.storage.session から記録済みのタブのページの URL を読み込む。未記録 (または文字列以外) なら null。
export const loadTabPageUrl = async (tabId: number): Promise<string | null> => {
  const key = mixerPageUrlStorageKey(tabId);
  const result = await chrome.storage.session.get(key);
  const url = result[key];
  return typeof url === 'string' ? url : null;
};

// chrome.storage.session にタブのページの URL を記録する。
export const saveTabPageUrl = async (tabId: number, url: string): Promise<void> => {
  await chrome.storage.session.set({ [mixerPageUrlStorageKey(tabId)]: url });
};

// chrome.storage.session から記録済みのタブのページの URL を削除する。
export const removeTabPageUrl = async (tabId: number): Promise<void> => {
  await chrome.storage.session.remove(mixerPageUrlStorageKey(tabId));
};
