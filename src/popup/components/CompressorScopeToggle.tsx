import { useId } from 'react';
import { SettingToggle } from './SettingToggle';

type CompressorScopeToggleProps = {
  // このタブだけの設定を使っているか
  usesTabOverride: boolean;
  disabled: boolean;
  onChange: (usesTabOverride: boolean) => void;
};

// Presets と Parameters の変更を、全タブ共通の設定とこのタブだけの設定のどちらに反映するかを切り替える。
// 今どちらを編集しているかを、切り替えの右に文字で示す。
export const CompressorScopeToggle = ({
  usesTabOverride,
  disabled,
  onChange,
}: CompressorScopeToggleProps) => {
  const disabledReasonId = useId();
  return (
    <div className="compressor-scope">
      <SettingToggle
        checked={usesTabOverride}
        disabled={disabled}
        disabledReasonId={disabledReasonId}
        label="このタブだけ別の設定を使う"
        description="ON にすると、Presets と Parameters の変更がこのタブだけに反映されます。OFF に戻すと全タブ共通の設定を使い、このタブの設定は次に ON にするときまで残ります"
        onChange={onChange}
      />
      <span className="compressor-scope__target">
        {usesTabOverride ? '編集中: このタブだけの設定' : '編集中: 全タブ共通の設定'}
      </span>
      <span id={disabledReasonId} className="visually-hidden">
        設定を読み込んでいるか、設定または対象のタブを取得できていません。続く場合は popup を開き直してください
      </span>
    </div>
  );
};
