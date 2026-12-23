import { useId } from 'react';
import {
  MIXER_TARGET_LEVEL_RANGE,
  type MixerSettings,
  type MixerSettingsInput,
} from '@/shared/mixer-settings';
import { useDraftValue } from '../hooks/useDraftValue';
import type { MixerTab, MixerTabsStatus } from '../hooks/useMixerTabs';
import type { TabMeterValues } from '../hooks/useTabMeters';
import { arrangeMixerTabs } from '../mixer-tab-order';
import { MixerTabRow } from './MixerTabRow';
import { ParameterSlider } from './ParameterSlider';
import { SettingToggle } from './SettingToggle';

type MixerPanelProps = {
  status: MixerTabsStatus;
  tabs: readonly MixerTab[];
  // popup を開いているタブ。一覧で「このタブ」と示し、先頭に置くために使う
  currentTabId: number | null;
  meters: ReadonlyMap<number, TabMeterValues>;
  // 一覧に表示するタブと並び順を決める材料 (最初のメーター値と popup を開いているタブの ID) が揃ったか
  isRowOrderReady: boolean;
  settings: MixerSettings;
  // 設定の読み込みが終わったか。終わるまでは設定の切り替えを受け付けない
  isSettingsReady: boolean;
  // 設定の保存がすべて終わり、保存した値が settings に届いているか
  isSettingsSaveReflected: boolean;
  // 変えた項目だけを渡す
  onSettingsChange: (patch: Partial<MixerSettingsInput>) => void;
  onRatioChange: (tabId: number, ratioPercent: number) => void;
};

type MixerTabListProps = Pick<
  MixerPanelProps,
  'status' | 'tabs' | 'currentTabId' | 'meters' | 'isRowOrderReady' | 'onRatioChange'
>;

const MixerTabListSkeleton = () => (
  <div className="mixer-panel__placeholder" aria-busy="true">
    <span className="mixer-panel__skeleton" aria-hidden="true" />
    <span className="visually-hidden">ミキサーの状態を読み込んでいます</span>
  </div>
);

// 一覧の読み込み中・エラー・空のときは、行 1 つ分の高さの枠に表示してレイアウトを跳ねさせない。
// 表示するタブと並び順は arrangeMixerTabs で決める (1 分以上完全に無音のタブは表示しない)。
// 決める材料が揃うまでは読み込み中の表示にし、行が一度出てから消えたり、後から先頭に移ったりしないようにする。
// 全タブが非表示のときは、何も書かない行 1 つ分の枠だけを置く。
const MixerTabList = ({
  status,
  tabs,
  currentTabId,
  meters,
  isRowOrderReady,
  onRatioChange,
}: MixerTabListProps) => {
  if (status === 'loading') return <MixerTabListSkeleton />;
  if (status === 'error') {
    return <p className="mixer-panel__placeholder">ミキサーの状態を読み込めませんでした</p>;
  }
  if (tabs.length === 0) {
    return <p className="mixer-panel__placeholder">ON のタブはありません</p>;
  }
  if (!isRowOrderReady) return <MixerTabListSkeleton />;

  const visibleTabs = arrangeMixerTabs(tabs, currentTabId, meters);
  if (visibleTabs.length === 0) return <div className="mixer-panel__placeholder" />;
  return (
    <ul className="mixer-panel__rows">
      {visibleTabs.map((tab) => (
        <MixerTabRow
          key={tab.tabId}
          tab={tab}
          isCurrent={tab.tabId === currentTabId}
          meter={meters.get(tab.tabId)}
          onRatioChange={(ratioPercent) => onRatioChange(tab.tabId, ratioPercent)}
        />
      ))}
    </ul>
  );
};

// ON の各タブの、コンプレッサーを通した後の音量を揃え、比率で配分するミキサー。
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
  onRatioChange,
}: MixerPanelProps) => {
  const disabledReasonId = useId();
  const settingsDisabled = !isSettingsReady;
  // 目標の音量のスライダーは、保存の往復を待たずに入力した値を表示する
  const targetLevel = useDraftValue(settings.targetLevelDb, isSettingsSaveReflected);

  return (
    <div className="mixer-panel">
      <SettingToggle
        checked={settings.autoBalance}
        disabled={settingsDisabled}
        disabledReasonId={disabledReasonId}
        label="音量バランスを自動で揃える"
        description="各タブのコンプレッサーを通した後の音圧 (聞こえる大きさ) を目標の音量に寄せた上で、中央 (50%) を基準にした他タブとの比率で配分します。小さい音は過度に増幅しない範囲で持ち上げ、大きい音は徐々に下げます"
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
        description="コンプレッサーを通した後の各タブの音量を、この値に揃えます。Makeup スライダーの値は、揃えた後の音量に加算されます"
        onChange={(targetLevelDb) => {
          targetLevel.setDraft(targetLevelDb);
          onSettingsChange({ targetLevelDb });
        }}
      />
      <SettingToggle
        checked={settings.resetOnPageChange}
        disabled={settingsDisabled}
        disabledReasonId={disabledReasonId}
        label="別ページへ移動したら比率と自動補正をリセットする"
        description="ON のタブで別のページへ移動すると (同じページの再読み込みは除く)、そのタブの音量比率を中央 (50%) に戻し、自動補正を計測し直します"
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
        onRatioChange={onRatioChange}
      />
    </div>
  );
};
