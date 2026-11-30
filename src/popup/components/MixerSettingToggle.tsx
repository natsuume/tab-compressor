type MixerSettingToggleProps = {
  checked: boolean;
  // 設定の読み込み中など、変更を受け付けない間は true
  disabled: boolean;
  // 変更できない理由を書いた要素の id。disabled の間だけ aria-describedby で参照する
  disabledReasonId: string;
  label: string;
  // マウスを重ねたときに表示する補足説明
  description: string;
  onChange: (next: boolean) => void;
};

// ミキサーの全タブ共通の設定 1 つ分のチェックボックス。
// 無効時もフォーカスできるよう native の disabled は使わず aria-disabled で表し、
// 変更できない理由を aria-describedby で読み上げられるようにする。
export const MixerSettingToggle = ({
  checked,
  disabled,
  disabledReasonId,
  label,
  description,
  onChange,
}: MixerSettingToggleProps) => (
  <label className="mixer-panel__toggle" data-disabled={disabled} title={description}>
    <input
      type="checkbox"
      checked={checked}
      aria-disabled={disabled}
      aria-describedby={disabled ? disabledReasonId : undefined}
      onChange={(e) => {
        if (disabled) return;
        onChange(e.target.checked);
      }}
    />
    {label}
  </label>
);
