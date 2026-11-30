import { normalizeCompressorParams } from './compressor-params';
import { DEFAULT_PRESET, DEFAULT_PRESET_ID } from './presets';
import type { TabState } from './tab-state';

// ショートカットと右クリックメニューで、popup を開かずにタブのコンプレッサーを切り替えるときの判断。
// ON のタブは OFF に、それ以外 (OFF のタブ・未操作のタブ) は ON にする。
export type ToggleAction = 'turn-on' | 'turn-off';

export const decideToggleAction = (prev: TabState | undefined): ToggleAction =>
  prev?.enabled === true ? 'turn-off' : 'turn-on';

// 切り替えで ON にするときに保存する TabState を決める。popup を開いて ON にしたときと同じ結果にする。
// - TabState があるタブ (一度でも操作したタブ): 保存済みの presetId / params
// - 未操作で自動有効化の対象のタブ: 自動有効化の設定のプリセット (autoEnableState)
// - それ以外 (自動有効化の設定が OFF、手動 OFF の記録だけが残るタブなど): 既定のプリセット
// autoEnableState は decideAutoEnableState の戻り値 (対象外なら null) を渡す。
// 保存済みの params は、フィールドが欠けていても使えるよう正規化する。
export const resolveTurnOnState = (
  prev: TabState | undefined,
  autoEnableState: TabState | null,
): TabState => {
  if (prev !== undefined) {
    return {
      enabled: true,
      presetId: prev.presetId,
      params: normalizeCompressorParams(prev.params),
    };
  }
  if (autoEnableState !== null) return { ...autoEnableState, enabled: true };
  return { enabled: true, presetId: DEFAULT_PRESET_ID, params: DEFAULT_PRESET.params };
};
