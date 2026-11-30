// popup を開かずにタブのコンプレッサーを ON / OFF する、キーボードショートカットと右クリックメニューの入口。
//
// どちらの操作も、拡張の呼び出しとしてそのタブに activeTab を付与する (Chrome の activeTab の仕様) ので、
// popup を開いたときと同じく tabCapture でキャプチャを始められる。切り替えの処理そのものは
// Service Worker 側 (onToggle に渡す関数) が行い、このモジュールは入口の登録だけを受け持つ。
//
// - ショートカット: manifest の commands に TOGGLE_COMMAND_NAME で宣言する。既定のキーは設定しない
//   (ユーザーが chrome://extensions/shortcuts で割り当てる)
// - 右クリックメニュー: ページ内 (page / frame / video / audio) の右クリックに項目を出す。
//   ツールバーアイコンの右クリック (action) では activeTab が付与されるかを確かめていないので出さない

// manifest.config.ts の commands のキーと一致させる。
export const TOGGLE_COMMAND_NAME = 'toggle-compressor';

// runtime.onInstalled で呼び、右クリックメニューの項目を作り直す。
export const createToggleContextMenu = (): void => {
  // Phase B で実装する
};

// ショートカットと右クリックメニューのリスナーを登録する。Service Worker の起動時 (トップレベル) で呼ぶ。
// 操作されたタブの ID を onToggle に渡す。タブが分からない場合は何もしない。
export const registerToggleShortcutAndMenu = (_onToggle: (tabId: number) => void): void => {
  // Phase B で実装する
};
