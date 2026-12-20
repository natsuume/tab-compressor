import type { ChangeEvent } from 'react';
import { DB_FLOOR } from '@/shared/constants';
import { MIXER_RATIO_RANGE } from '@/shared/tab-mixer';
import { formatSignedDb } from '../format-db';
import type { MixerTab } from '../hooks/useMixerTabs';
import type { TabMeterValues } from '../hooks/useTabMeters';
import { dbToMeterScale } from '../meter-scale';

type MixerTabRowProps = {
  tab: MixerTab;
  // popup を開いているタブか
  isCurrent: boolean;
  // そのタブの最新のメーター値。まだ届いていなければ undefined
  meter: TabMeterValues | undefined;
  onRatioChange: (ratioPercent: number) => void;
};

// ミキサーの一覧の 1 行。5 列 (タイトル / 出力レベル / 自動補正 / 比率スライダー / 比率値) で並ぶ。
// タイトルは 1 行に収まらなければ省略し、全文は title 属性で確認できるようにする。
export const MixerTabRow = ({ tab, isCurrent, meter, onRatioChange }: MixerTabRowProps) => {
  const displayName = tab.title ?? `タブ ${String(tab.tabId)}`;
  const outputScale = dbToMeterScale(meter?.outRmsDb ?? DB_FLOOR);
  // LevelMeters と同じく、グラデーションはバー全幅に固定して clip-path で表示量を制御する。
  const clipPath = `inset(0 ${String((1 - outputScale) * 100)}% 0 0)`;
  const ratioText = `${String(tab.ratioPercent)}%`;

  const handleChange = (e: ChangeEvent<HTMLInputElement>): void => {
    const next = Number.parseFloat(e.target.value);
    if (Number.isFinite(next)) onRatioChange(next);
  };

  return (
    <li className="mixer-row">
      <span className="mixer-row__name">
        {isCurrent && <span className="mixer-row__current">このタブ</span>}
        <span className="mixer-row__title" title={displayName}>
          {displayName}
        </span>
      </span>
      <div className="meter-row__bar" aria-hidden="true">
        <div className="meter-row__fill" style={{ clipPath }} />
      </div>
      <span className="mixer-row__auto">自動 {formatSignedDb(meter?.mixerAutoDb ?? null)}</span>
      <input
        type="range"
        className="mixer-row__slider"
        min={MIXER_RATIO_RANGE.min}
        max={MIXER_RATIO_RANGE.max}
        step={MIXER_RATIO_RANGE.step}
        value={tab.ratioPercent}
        aria-label={`${displayName} の音量比率`}
        aria-valuetext={ratioText}
        onChange={handleChange}
      />
      <span className="mixer-row__value">{ratioText}</span>
    </li>
  );
};
