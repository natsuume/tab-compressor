import type { TabState } from './tab-state';

// ショートカットと右クリックメニューで、popup を開かずにタブの有効状態を切り替えるときの判断。
// ON のタブは OFF に、それ以外 (OFF のタブ・未操作のタブ) は ON にする。
export type ToggleAction = 'turn-on' | 'turn-off';

export const decideToggleAction = (prev: TabState | undefined): ToggleAction =>
  prev?.enabled === true ? 'turn-off' : 'turn-on';

export const resolveTurnOnState = (): TabState => ({ enabled: true });
