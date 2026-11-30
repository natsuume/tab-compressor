// popup を開かずにタブのコンプレッサーを ON / OFF する、キーボードショートカットと右クリックメニューの入口。
//
// どちらの操作も、拡張の呼び出しとしてそのタブに activeTab を付与する (Chrome の activeTab の仕様) ので、
// popup を開いたときと同じく tabCapture でキャプチャを始められる。切り替えの処理そのものは
// Service Worker 側 (onToggle に渡す関数) が行い、このモジュールは入口の登録だけを受け持つ。
//
// - ショートカット: manifest の commands に TOGGLE_COMMAND_NAME で宣言する。既定のキーは設定しない
//   (ユーザーが chrome://extensions/shortcuts で割り当てる)
// - 右クリックメニュー: http / https / file のページ内 (page / frame / video / audio) の右クリックに項目を出す。
//   ツールバーアイコンの右クリック (action) では activeTab が付与されるかを確かめていないので出さない

// manifest.config.ts の commands のキーと一致させる。
export const TOGGLE_COMMAND_NAME = 'toggle-compressor';

const TOGGLE_MENU_ID = 'toggle-compressor';
const TOGGLE_MENU_TITLE = 'このタブのコンプレッサーを ON / OFF';
const TOGGLE_MENU_DOCUMENT_URL_PATTERNS = ['http://*/*', 'https://*/*', 'file:///*'];

const warnLastError = (label: string): void => {
  const err = chrome.runtime.lastError;
  if (err !== undefined) console.warn(`[tab-volume-balancer] ${label}`, err.message);
};

// runtime.onInstalled と runtime.onStartup で呼び、右クリックメニューの項目を作り直す。
// 同じ id の項目が残っていると create がエラーになるので、先にすべて消す。
// contextMenus の Promise 形式は Chrome 123 以降なので、最低バージョン (116) でも動くコールバック形式で呼ぶ。
// メニューが作れなくても、呼び出し元 (起動時の後片付けなど) を止めないよう、例外は投げずログだけ出す。
export const createToggleContextMenu = (): void => {
  try {
    chrome.contextMenus.removeAll(() => {
      warnLastError('context menu reset failed');
      chrome.contextMenus.create(
        {
          id: TOGGLE_MENU_ID,
          title: TOGGLE_MENU_TITLE,
          contexts: ['page', 'frame', 'video', 'audio'],
          // 拡張自身のページ (popup など) で選ばれても切り替えるタブが無いので、通常のページにだけ出す。
          documentUrlPatterns: TOGGLE_MENU_DOCUMENT_URL_PATTERNS,
        },
        () => {
          warnLastError('context menu create failed');
        },
      );
    });
  } catch (err) {
    console.warn('[tab-volume-balancer] context menu reset failed', err);
  }
};

// onCommand の tab は省略されることがある。そのときは、ショートカットを受け取った
// (最後にフォーカスした) ウィンドウのアクティブなタブを使う。見つからなければ null。
const resolveCommandTabId = async (tab: chrome.tabs.Tab | undefined): Promise<number | null> => {
  if (tab?.id !== undefined) return tab.id;
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return activeTab?.id ?? null;
};

// ショートカットと右クリックメニューのリスナーを登録する。Service Worker の起動時 (トップレベル) で呼ぶ。
// 操作されたタブの ID を onToggle に渡す。タブが分からない場合は何もしない。
export const registerToggleShortcutAndMenu = (onToggle: (tabId: number) => void): void => {
  chrome.commands.onCommand.addListener((command, tab) => {
    if (command !== TOGGLE_COMMAND_NAME) return;
    void resolveCommandTabId(tab).then((tabId) => {
      if (tabId !== null) onToggle(tabId);
    }).catch((err: unknown) => {
      console.warn('[tab-volume-balancer] active tab lookup for shortcut failed', err);
    });
  });

  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== TOGGLE_MENU_ID) return;
    // タブに属さないページ (拡張の画面など) では tab.id が無いか、tabs.TAB_ID_NONE (-1) になる。
    if (tab?.id === undefined || tab.id === chrome.tabs.TAB_ID_NONE) return;
    onToggle(tab.id);
  });
};
