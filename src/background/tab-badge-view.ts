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

// タブごとの「ERR」の表示を終える時刻 (performance.now() のミリ秒)。この時刻までは showTabBadge で
// 上書きせず、失敗の通知を ERROR_BADGE_DURATION_MS の間は必ず見せる。Service Worker が止まると消えるが、
// そのときはタイマーも消えるので、次の付け直しで状態どおりのバッジに戻る。
const errorBadgeExpiresAt = new Map<number, number>();

const isShowingErrorBadge = (tabId: number): boolean => {
  const expiresAt = errorBadgeExpiresAt.get(tabId);
  return expiresAt !== undefined && performance.now() < expiresAt;
};

// 「ERR」を表示中は、kind の代わりに「ERR」を出し直す。表示中にナビゲーションでブラウザがバッジを
// 消しても「ERR」に戻すため。表示を終えるときに showTabErrorBadge の onExpired が kind で付け直す。
export const showTabBadge = (tabId: number, kind: TabBadgeKind): void => {
  if (isShowingErrorBadge(tabId)) {
    applyBadgeStyle(tabId, ERROR_BADGE_STYLE);
    return;
  }
  applyBadgeStyle(tabId, kind === 'none' ? null : BADGE_STYLES[kind]);
};

// 「ERR」を出し、ERROR_BADGE_DURATION_MS 後に onExpired を呼ぶ (呼び出し側がバッジを付け直す)。
// 表示中にもう一度呼ばれたら、表示の期間を延ばし、最後に出した「ERR」のタイマーだけが onExpired を呼ぶ。
export const showTabErrorBadge = (tabId: number, onExpired: () => void): void => {
  const expiresAt = performance.now() + ERROR_BADGE_DURATION_MS;
  errorBadgeExpiresAt.set(tabId, expiresAt);
  applyBadgeStyle(tabId, ERROR_BADGE_STYLE);
  setTimeout(() => {
    if (errorBadgeExpiresAt.get(tabId) !== expiresAt) return;
    errorBadgeExpiresAt.delete(tabId);
    onExpired();
  }, ERROR_BADGE_DURATION_MS);
};

// 「ERR」の表示を打ち切る。ショートカット・右クリックメニューでもう一度切り替えるときに呼び、
// 切り替えの結果のバッジをすぐに出せるようにする。表示中だったタイマーは onExpired を呼ばなくなる。
export const clearTabErrorBadge = (tabId: number): void => {
  errorBadgeExpiresAt.delete(tabId);
};
