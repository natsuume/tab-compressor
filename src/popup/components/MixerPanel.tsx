import { useId } from 'react';
import type { MixerSettings, MixerSettingsInput } from '@/shared/mixer-settings';
import type { MeterValues } from '../hooks/useMeterStream';
import type { MixerTab, MixerTabsStatus } from '../hooks/useMixerTabs';
import { MixerSettingToggle } from './MixerSettingToggle';
import { MixerTabRow } from './MixerTabRow';

type MixerPanelProps = {
  status: MixerTabsStatus;
  tabs: readonly MixerTab[];
  // popup を開いているタブ。一覧で「このタブ」と示すために使う
  currentTabId: number | null;
  meters: ReadonlyMap<number, MeterValues>;
  settings: MixerSettings;
  // 設定の読み込みが終わったか。終わるまでは設定の切り替えを受け付けない
  isSettingsReady: boolean;
  // 変えた項目だけを渡す
  onSettingsChange: (patch: Partial<MixerSettingsInput>) => void;
  onOffsetChange: (tabId: number, offsetDb: number) => void;
};

type MixerTabListProps = Pick<
  MixerPanelProps,
  'status' | 'tabs' | 'currentTabId' | 'meters' | 'onOffsetChange'
>;

// 一覧の読み込み中・エラー・空のときは、行 1 つ分の高さの枠に表示してレイアウトを跳ねさせない。
const MixerTabList = ({ status, tabs, currentTabId, meters, onOffsetChange }: MixerTabListProps) => {
  if (status === 'loading') {
    return (
      <div className="mixer-panel__placeholder" aria-busy="true">
        <span className="mixer-panel__skeleton" aria-hidden="true" />
        <span className="visually-hidden">ミキサーの状態を読み込んでいます</span>
      </div>
    );
  }
  if (status === 'error') {
    return <p className="mixer-panel__placeholder">ミキサーの状態を読み込めませんでした</p>;
  }
  if (tabs.length === 0) {
    return <p className="mixer-panel__placeholder">コンプレッサーが ON のタブはありません</p>;
  }
  return (
    <ul className="mixer-panel__rows">
      {tabs.map((tab) => (
        <MixerTabRow
          key={tab.tabId}
          tab={tab}
          isCurrent={tab.tabId === currentTabId}
          meter={meters.get(tab.tabId)}
          onOffsetChange={(offsetDb) => onOffsetChange(tab.tabId, offsetDb)}
        />
      ))}
    </ul>
  );
};

// コンプレッサー ON のタブの音量バランスを揃えるミキサー。
// 先頭に全タブ共通の設定 (自動追従・別ページへの移動でのリセット) の切り替え、その下にタブごとの行を並べる。
// 設定の読み込みが終わるまでは、どちらの切り替えも受け付けない。
export const MixerPanel = ({
  status,
  tabs,
  currentTabId,
  meters,
  settings,
  isSettingsReady,
  onSettingsChange,
  onOffsetChange,
}: MixerPanelProps) => {
  const disabledReasonId = useId();
  const toggleDisabled = !isSettingsReady;

  return (
    <div className="mixer-panel">
      <MixerSettingToggle
        checked={settings.autoBalance}
        disabled={toggleDisabled}
        disabledReasonId={disabledReasonId}
        label="音量バランスを自動で揃える"
        description="音が出ているタブの音量の中央値に、各タブの音量を寄せます。オフセットはその上に加算されます"
        onChange={(autoBalance) => onSettingsChange({ autoBalance })}
      />
      <MixerSettingToggle
        checked={settings.resetOnPageChange}
        disabled={toggleDisabled}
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
        onOffsetChange={onOffsetChange}
      />
    </div>
  );
};
