// ツールバーのアイコンにタブごとに出すバッジの種類を決める。
// 1 つのタブに出せるバッジは 1 つなので、次の優先順で 1 つを選ぶ。
// 1. on: コンプレッサーが ON
// 2. auto-off: キャプチャを失って自動で OFF になり、まだ popup を開いていない
// 3. not-applied: 自動有効化の対象 (popup を開けば自動で ON になる) のタブで音が出ている。
//    tabCapture はユーザーが拡張を呼び出したタブでしか使えないため、タブを開いただけでは ON にできない。
//    アイコンのクリックかショートカット・右クリックメニューの操作が必要なことを知らせる
// 4. none: バッジを出さない
// 失敗を知らせる ERR は一時的な表示なので、ここでは扱わない。Service Worker が数秒だけ出してから、
// この判定で付け直す。
export type TabBadgeKind = 'on' | 'auto-off' | 'not-applied' | 'none';

export type TabBadgeInput = {
  // タブの TabState の enabled
  enabled: boolean;
  // 自動 OFF の記録がある (popup を開くか、ON にすると消える)
  autoOff: boolean;
  // 未操作のタブで、自動有効化の設定に従えば ON になる (decideAutoEnableState が null 以外を返す)
  awaitingAutoEnable: boolean;
  // タブで音が出ている (chrome.tabs.Tab の audible)
  audible: boolean;
};

export const decideTabBadge = (input: TabBadgeInput): TabBadgeKind => {
  if (input.enabled) return 'on';
  if (input.autoOff) return 'auto-off';
  if (input.awaitingAutoEnable && input.audible) return 'not-applied';
  return 'none';
};
