// キャプチャを失って自動で OFF になった (auto-OFF) タブの記録。ツールバーのバッジ「OFF」を出すために使う。
//
// バッジはナビゲーションや音の出始めのたびに TabState などから付け直すため、「OFF」を出すべきタブを
// バッジとは別に覚えておく必要がある。chrome.storage.session にタブごとのキーで保存する。
// - 自動 OFF に降格したときに記録する
// - popup を開いたとき (気づけたので役目を終える)・ON にしたとき・タブを閉じたときに消す
// - ブラウザの再起動や拡張の更新では chrome.storage.session ごと消える
//
// 記録はバッジの表示のためだけのものなので、読み書きに失敗しても例外は投げずログだけ出す。

export const markTabAutoOff = async (_tabId: number): Promise<void> => {
  // Phase B で実装する
};

export const clearTabAutoOff = async (_tabId: number): Promise<void> => {
  // Phase B で実装する
};

// 読み込みに失敗した場合は記録なし (false) として扱う。
export const isTabAutoOff = async (_tabId: number): Promise<boolean> => false;
