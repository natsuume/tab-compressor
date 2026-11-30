import type { TabState } from './tab-state';

// ショートカットと右クリックメニューで、popup を開かずにタブのコンプレッサーを切り替えるときの判断。
// ON のタブは OFF に、それ以外 (OFF のタブ・未操作のタブ) は ON にする。
export type ToggleAction = 'turn-on' | 'turn-off';

export const decideToggleAction = (_prev: TabState | undefined): ToggleAction => {
  throw new Error('decideToggleAction is not implemented yet');
};

// 切り替えで ON にするときに保存する TabState を決める。popup を開いて ON にしたときと同じ結果にする。
// - TabState があるタブ (一度でも操作したタブ): 保存済みの presetId / params
// - 未操作で自動有効化の対象のタブ: 自動有効化の設定のプリセット (autoEnableState)
// - それ以外 (自動有効化の設定が OFF、手動 OFF の記録だけが残るタブなど): 既定のプリセット
// autoEnableState は decideAutoEnableState の戻り値 (対象外なら null) を渡す。
export const resolveTurnOnState = (
  _prev: TabState | undefined,
  _autoEnableState: TabState | null,
): TabState => {
  throw new Error('resolveTurnOnState is not implemented yet');
};
