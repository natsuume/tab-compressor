import type { TabBadgeKind } from '@/shared/tab-badge';

// decideTabBadge で決めたバッジの種類を、ツールバーのアイコンのタブ固有のバッジとして表示する。
// 文字と色は popup の配色 (src/popup/styles.css) に合わせる。
// - on: 緑の「ON」
// - auto-off: 赤の「OFF」
// - not-applied: 黄色の「!」
// - none: バッジを消す
// 失敗を知らせる「ERR」(赤) は showTabErrorBadge で数秒だけ出し、その後は呼び出し側が付け直す。
// タブが閉じられた後などに呼ばれて失敗しても、表示だけの処理なので握りつぶす。

export const showTabBadge = (_tabId: number, _kind: TabBadgeKind): void => {
  // Phase B で実装する
};

// 「ERR」を出し、ERROR_BADGE_DURATION_MS 後に onExpired を呼ぶ (呼び出し側がバッジを付け直す)。
export const showTabErrorBadge = (_tabId: number, _onExpired: () => void): void => {
  // Phase B で実装する
};
