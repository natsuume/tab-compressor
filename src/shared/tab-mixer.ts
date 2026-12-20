// タブごとのミキサーの状態。いずれも chrome.storage.session にタブごとの別キーで保存する。
// - 手動比率 (0〜100%、既定は中央の 50%): popup がスライダーの操作で書く。別ページへの移動でリセットする設定が ON なら、
//   SW も既定値 (50%) を書く (どちらも値を丸ごと書くだけなので、後から書いた方が残る)
// - タイトル: popup を開いたときやショートカット等で ON にしたときに SW が書く
// - ページの URL: 別ページへの移動を判定するため、SW がナビゲーションのたびに書く

export const MIXER_RATIO_RANGE = { min: 0, max: 100, step: 1, unit: '%' } as const;

// バーの中央 (50%) を既定値とする。特定のタブだけ他より上げたいときに、他のタブを下げずに引き上げられるようにするため。
export const DEFAULT_MIXER_RATIO_PERCENT = 50;

export const mixerRatioStorageKey = (tabId: number): string => `mixer_ratio_${tabId}`;

export const mixerTitleStorageKey = (tabId: number): string => `mixer_title_${tabId}`;

export const mixerPageUrlStorageKey = (tabId: number): string => `mixer_page_url_${tabId}`;

// storage から読んだ比率を 0〜100 の整数 (%) に整える。
// 未保存 (undefined)・NaN・Infinity・数値以外は既定値 50 (中央) を返す。
export const normalizeMixerRatioPercent = (raw: unknown): number => {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_MIXER_RATIO_PERCENT;
  const clamped = Math.min(MIXER_RATIO_RANGE.max, Math.max(MIXER_RATIO_RANGE.min, raw));
  return Math.round(clamped);
};

// 0〜100 (%) のバー位置を、中央 (50% = 1.0) を基準にした重み (0.0〜2.0) に変換する。
// 0% は 0 (ミュート)、50% は 1.0 (基準)、100% は 2.0 (基準の 2 倍の比率)。
export const ratioPercentToWeight = (ratioPercent: number): number =>
  normalizeMixerRatioPercent(ratioPercent) / DEFAULT_MIXER_RATIO_PERCENT;

export const loadMixerRatioPercent = async (tabId: number): Promise<number> => {
  const key = mixerRatioStorageKey(tabId);
  const result = await chrome.storage.session.get(key);
  return normalizeMixerRatioPercent(result[key]);
};

export const saveMixerRatioPercent = async (tabId: number, ratioPercent: number): Promise<void> => {
  await chrome.storage.session.set({
    [mixerRatioStorageKey(tabId)]: normalizeMixerRatioPercent(ratioPercent),
  });
};

export const loadTabTitle = async (tabId: number): Promise<string | null> => {
  const key = mixerTitleStorageKey(tabId);
  const result = await chrome.storage.session.get(key);
  const title = result[key];
  return typeof title === 'string' ? title : null;
};

export const saveTabTitle = async (tabId: number, title: string): Promise<void> => {
  await chrome.storage.session.set({ [mixerTitleStorageKey(tabId)]: title });
};

export const loadTabPageUrl = async (tabId: number): Promise<string | null> => {
  const key = mixerPageUrlStorageKey(tabId);
  const result = await chrome.storage.session.get(key);
  const url = result[key];
  return typeof url === 'string' ? url : null;
};

export const saveTabPageUrl = async (tabId: number, url: string): Promise<void> => {
  await chrome.storage.session.set({ [mixerPageUrlStorageKey(tabId)]: url });
};

export const removeTabPageUrl = async (tabId: number): Promise<void> => {
  await chrome.storage.session.remove(mixerPageUrlStorageKey(tabId));
};
