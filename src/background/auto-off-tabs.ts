// キャプチャを失って自動で OFF になった (auto-OFF) タブの記録。ツールバーのバッジ「OFF」を出すために使う。
//
// バッジはナビゲーションや音の出始めのたびに TabState などから付け直すため、「OFF」を出すべきタブを
// バッジとは別に覚えておく必要がある。chrome.storage.session にタブごとのキーで保存する。
// - 自動 OFF に降格したときに記録する
// - popup を開いたとき (気づけたので役目を終える)・ON にしたとき・タブを閉じたときに消す
// - ブラウザの再起動や拡張の更新では chrome.storage.session ごと消える
//
// 記録はバッジの表示のためだけのものなので、読み書きに失敗しても例外は投げずログだけ出す。

const AUTO_OFF_TAB_KEY_PREFIX = 'auto_off_tab_';

const autoOffTabKey = (tabId: number): string => `${AUTO_OFF_TAB_KEY_PREFIX}${tabId}`;

export const markTabAutoOff = async (tabId: number): Promise<void> => {
  try {
    await chrome.storage.session.set({ [autoOffTabKey(tabId)]: true });
  } catch (err) {
    console.warn('[tab-volume-balancer] failed to record auto OFF', err);
  }
};

export const clearTabAutoOff = async (tabId: number): Promise<void> => {
  try {
    await chrome.storage.session.remove(autoOffTabKey(tabId));
  } catch (err) {
    console.warn('[tab-volume-balancer] failed to clear auto OFF record', err);
  }
};

// 読み込みに失敗した場合は記録なし (false) として扱う。
export const isTabAutoOff = async (tabId: number): Promise<boolean> => {
  const key = autoOffTabKey(tabId);
  try {
    const result = await chrome.storage.session.get(key);
    return result[key] === true;
  } catch (err) {
    console.warn('[tab-volume-balancer] failed to read auto OFF record', err);
    return false;
  }
};
