import type { TabBadgeKind } from '@/shared/tab-badge';

// decideTabBadge で決めたバッジの種類を、ツールバーのアイコンのタブ固有のバッジとして表示する。
// 文字と色は popup の配色 (src/popup/styles.css) に合わせる。
// - on: 緑の「ON」(--color-accent-strong)
// - auto-off: 赤の「OFF」(これまでの自動 OFF のバッジと同じ色)
// - not-applied: 黄色の「!」(--color-warn。白い文字では読みにくいので文字は --color-text)
// - none: バッジを消す
// 失敗を知らせる「ERR」(赤) は showTabErrorBadge で数秒だけ出し、その後は呼び出し側が付け直す。
// タブが閉じられた後などに呼ばれて失敗しても、表示だけの処理なので握りつぶす。

type BadgeStyle = {
  text: string;
  backgroundColor: string;
  textColor: string;
};

const WHITE = '#ffffff';
const DANGER_RED = '#d75c5c';

const BADGE_STYLES: Record<Exclude<TabBadgeKind, 'none'>, BadgeStyle> = {
  'on': { text: 'ON', backgroundColor: '#2f7a4d', textColor: WHITE },
  'auto-off': { text: 'OFF', backgroundColor: DANGER_RED, textColor: WHITE },
  'not-applied': { text: '!', backgroundColor: '#dba13c', textColor: '#1a1d21' },
};

const ERROR_BADGE_STYLE: BadgeStyle = { text: 'ERR', backgroundColor: DANGER_RED, textColor: WHITE };

export const ERROR_BADGE_DURATION_MS = 3000;

const ignoreError = (): undefined => undefined;

const applyBadgeStyle = (tabId: number, style: BadgeStyle | null): void => {
  if (style === null) {
    void chrome.action.setBadgeText({ tabId, text: '' }).catch(ignoreError);
    return;
  }
  void Promise.all([
    chrome.action.setBadgeBackgroundColor({ tabId, color: style.backgroundColor }),
    chrome.action.setBadgeTextColor({ tabId, color: style.textColor }),
    chrome.action.setBadgeText({ tabId, text: style.text }),
  ]).catch(ignoreError);
};

export const showTabBadge = (tabId: number, kind: TabBadgeKind): void => {
  applyBadgeStyle(tabId, kind === 'none' ? null : BADGE_STYLES[kind]);
};

// 「ERR」を出し、ERROR_BADGE_DURATION_MS 後に onExpired を呼ぶ (呼び出し側がバッジを付け直す)。
export const showTabErrorBadge = (tabId: number, onExpired: () => void): void => {
  applyBadgeStyle(tabId, ERROR_BADGE_STYLE);
  setTimeout(onExpired, ERROR_BADGE_DURATION_MS);
};
