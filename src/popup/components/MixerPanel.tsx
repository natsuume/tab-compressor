import { useId } from 'react';
import {
  MIXER_TARGET_LEVEL_RANGE,
  type MixerSettings,
  type MixerSettingsInput,
} from '@/shared/mixer-settings';
import { useDraftValue } from '../hooks/useDraftValue';
import type { MeterValues } from '../hooks/useMeterStream';
import type { MixerTab, MixerTabsStatus } from '../hooks/useMixerTabs';
import { arrangeMixerTabs } from '../mixer-tab-order';
import { MixerSettingToggle } from './MixerSettingToggle';
import { MixerTabRow } from './MixerTabRow';
import { ParameterSlider } from './ParameterSlider';

type MixerPanelProps = {
  status: MixerTabsStatus;
  tabs: readonly MixerTab[];
  // popup を開いているタブ。一覧で「このタブ」と示し、先頭に置くために使う
  currentTabId: number | null;
  meters: ReadonlyMap<number, MeterValues>;
  // 一覧に表示するタブと並び順を決める材料 (最初のメーター値と popup を開いているタブの ID) が揃ったか
  isRowOrderReady: boolean;
  settings: MixerSettings;
  // 設定の読み込みが終わったか。終わるまでは設定の切り替えを受け付けない
  isSettingsReady: boolean;
  // 設定の保存がすべて終わり、保存した値が settings に届いているか
  isSettingsSaveReflected: boolean;
  // 変えた項目だけを渡す
  onSettingsChange: (patch: Partial<MixerSettingsInput>) => void;
  onOffsetChange: (tabId: number, offsetDb: number) => void;
};

type MixerTabListProps = Pick<
  MixerPanelProps,
  'status' | 'tabs' | 'currentTabId' | 'meters' | 'isRowOrderReady' | 'onOffsetChange'
>;

const MixerTabListSkeleton = () => (
  <div className="mixer-panel__placeholder" aria-busy="true">
    <span className="mixer-panel__skeleton" aria-hidden="true" />
    <span className="visually-hidden">ミキサーの状態を読み込んでいます</span>
  </div>
);

const hiddenTabsText = (hiddenCount: number): string =>
  `1 分以上音が出ていない ${String(hiddenCount)} 個のタブを非表示にしています`;

// 一覧の読み込み中・エラー・空のときは、行 1 つ分の高さの枠に表示してレイアウトを跳ねさせない。
// 表示するタブと並び順は arrangeMixerTabs で決める (1 分以上完全に無音のタブは表示しない)。
// 決める材料が揃うまでは読み込み中の表示にし、行が一度出てから消えたり、後から先頭に移ったりしないようにする。
// 非表示にしたタブがあれば、その数を一覧の下に表示する (全タブが非表示なら一覧の代わりに表示する)。
const MixerTabList = ({
  status,
  tabs,
  currentTabId,
  meters,
  isRowOrderReady,
  onOffsetChange,
}: MixerTabListProps) => {
  if (status === 'loading') return <MixerTabListSkeleton />;
  if (status === 'error') {
    return <p className="mixer-panel__placeholder">ミキサーの状態を読み込めませんでした</p>;
  }
  if (tabs.length === 0) {
    return <p className="mixer-panel__placeholder">コンプレッサーが ON のタブはありません</p>;
  }
  if (!isRowOrderReady) return <MixerTabListSkeleton />;

  const { visibleTabs, hiddenCount } = arrangeMixerTabs(tabs, currentTabId, meters);
  if (visibleTabs.length === 0) {
    return <p className="mixer-panel__placeholder">{hiddenTabsText(hiddenCount)}</p>;
  }
  return (
    <>
      <ul className="mixer-panel__rows">
        {visibleTabs.map((tab) => (
          <MixerTabRow
            key={tab.tabId}
            tab={tab}
            isCurrent={tab.tabId === currentTabId}
            meter={meters.get(tab.tabId)}
            onOffsetChange={(offsetDb) => onOffsetChange(tab.tabId, offsetDb)}
          />
        ))}
      </ul>
      {hiddenCount > 0 && <p className="mixer-panel__note">{hiddenTabsText(hiddenCount)}</p>}
    </>
  );
};

// コンプレッサー ON のタブの音量バランスを揃えるミキサー。
// 先頭に全タブ共通の設定 (自動追従・目標の音量・別ページへの移動でのリセット)、その下にタブごとの行を並べる。
// 行は popup を開いているタブを先頭にし、その下を最後に音が出た時刻が新しい順に並べる。
// 設定の読み込みが終わるまでは、どの設定の変更も受け付けない。
// 目標の音量は自動追従が OFF の間も変えられる (ON にする前に用意しておけるようにする)。
export const MixerPanel = ({
  status,
  tabs,
  currentTabId,
  meters,
  isRowOrderReady,
  settings,
  isSettingsReady,
  isSettingsSaveReflected,
  onSettingsChange,
  onOffsetChange,
}: MixerPanelProps) => {
  const disabledReasonId = useId();
  const settingsDisabled = !isSettingsReady;
  // 目標の音量のスライダーは、保存の往復を待たずに入力した値を表示する
  const targetLevel = useDraftValue(settings.targetLevelDb, isSettingsSaveReflected);

  return (
    <div className="mixer-panel">
      <MixerSettingToggle
        checked={settings.autoBalance}
        disabled={settingsDisabled}
        disabledReasonId={disabledReasonId}
        label="音量バランスを自動で揃える"
        description="各タブの音量を目標の音量に寄せます。大きいタブはすぐに下げ、小さいタブはゆっくり上げます。オフセットはその上に加算されます"
        onChange={(autoBalance) => onSettingsChange({ autoBalance })}
      />
      <ParameterSlider
        label="目標の音量"
        value={targetLevel.value}
        min={MIXER_TARGET_LEVEL_RANGE.min}
        max={MIXER_TARGET_LEVEL_RANGE.max}
        step={MIXER_TARGET_LEVEL_RANGE.step}
        unit={MIXER_TARGET_LEVEL_RANGE.unit}
        precision={0}
        disabled={settingsDisabled}
        disabledReasonId={disabledReasonId}
        description="音量バランスを自動で揃えるときに、各タブを寄せる音量です。手動 Makeup とオフセットを掛ける前の音量で表します"
        onChange={(targetLevelDb) => {
          targetLevel.setDraft(targetLevelDb);
          onSettingsChange({ targetLevelDb });
        }}
      />
      <MixerSettingToggle
        checked={settings.resetOnPageChange}
        disabled={settingsDisabled}
        disabledReasonId={disabledReasonId}
        label="別ページへ移動したらオフセットと自動補正をリセットする"
        description="コンプレッサーが ON のタブで別のページへ移動すると (同じページの再読み込みは除く)、そのタブのオフセットを 0 dB に戻し、自動補正を計測し直します"
        onChange={(resetOnPageChange) => onSettingsChange({ resetOnPageChange })}
      />
      <span id={disabledReasonId} className="visually-hidden">
        設定を読み込んでいます
      </span>
      <MixerTabList
        status={status}
        tabs={tabs}
        currentTabId={currentTabId}
        meters={meters}
        isRowOrderReady={isRowOrderReady}
        onOffsetChange={onOffsetChange}
      />
    </div>
  );
};
