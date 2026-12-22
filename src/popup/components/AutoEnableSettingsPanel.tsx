import type { AutoEnableSettings } from '@/shared/auto-enable-settings';

type AutoEnableSettingsPanelProps = {
  settings: AutoEnableSettings;
  // settings の読み込みが終わったか。終わるまでは操作を受け付けない
  isReady: boolean;
  onChange: (next: AutoEnableSettings) => void;
};

// 全タブ共通の自動有効化設定を 1 行で編集する。
// マスターのプリセットとパラメーターは全タブ共通になったため、自動有効化は対象タブを ON にするかだけを扱う。
export const AutoEnableSettingsPanel = ({
  settings,
  isReady,
  onChange,
}: AutoEnableSettingsPanelProps) => (
  <div className="auto-enable-panel">
    <label className="auto-enable-panel__toggle">
      <input
        type="checkbox"
        checked={settings.enabled}
        disabled={!isReady}
        onChange={(e) => onChange({ enabled: e.target.checked })}
      />
      popup を開いたタブを自動で ON にする
    </label>
  </div>
);
