import type { ChangeEvent } from 'react';

type ParameterSliderProps = {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  precision?: number;
  disabled?: boolean;
  // 変更できない理由を書いた要素の id。渡したときは native の disabled ではなく aria-disabled で
  // 無効を表し、フォーカスを残したまま disabled の間だけ aria-describedby で理由を読み上げる
  disabledReasonId?: string;
  // マウスを重ねたときに表示する補足説明
  description?: string;
  onChange: (value: number) => void;
};

const formatValue = (value: number, precision: number, unit: string): string => {
  const formatted = value.toFixed(precision);
  return `${formatted}${unit}`;
};

export const ParameterSlider = ({
  label,
  value,
  min,
  max,
  step,
  unit,
  precision = 1,
  disabled = false,
  disabledReasonId,
  description,
  onChange,
}: ParameterSliderProps) => {
  const usesAriaDisabled = disabledReasonId !== undefined;

  const handleChange = (e: ChangeEvent<HTMLInputElement>): void => {
    if (disabled) return;
    const next = Number.parseFloat(e.target.value);
    if (Number.isFinite(next)) onChange(next);
  };

  return (
    <label className="parameter-slider" data-disabled={disabled} title={description}>
      <span className="parameter-slider__label">{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled && !usesAriaDisabled}
        aria-disabled={usesAriaDisabled ? disabled : undefined}
        aria-describedby={usesAriaDisabled && disabled ? disabledReasonId : undefined}
        onChange={handleChange}
      />
      <span className="parameter-slider__value">{formatValue(value, precision, unit)}</span>
    </label>
  );
};
