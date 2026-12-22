import { useCallback } from 'react';
import type { AutoEnableSettings } from '@/shared/auto-enable-settings';
import type { CompressorSettings } from '@/shared/common-compressor-settings';
import type { CompressorParams } from '@/shared/compressor-params';
import type { MixerSettingsInput } from '@/shared/mixer-settings';
import { findPreset, type PresetId } from '@/shared/presets';
import {
  resolveCompressorSettings,
  switchTabCompressorOverride,
} from '@/shared/tab-compressor-override';
import type { UserPreset, UserPresetId } from '@/shared/user-presets';
import { useCurrentTabId } from './hooks/useCurrentTabId';
import { useCommonCompressorSettings } from './hooks/useCommonCompressorSettings';
import { useTabCompressorOverride } from './hooks/useTabCompressorOverride';
import { useTabState } from './hooks/useTabState';
import { useMonitorTab } from './hooks/useMonitorTab';
import { useUserPresets } from './hooks/useUserPresets';
import { useAutoEnableSettings } from './hooks/useAutoEnableSettings';
import { useMixerSettings } from './hooks/useMixerSettings';
import { useMixerTabs } from './hooks/useMixerTabs';
import { IDLE_TAB_METER, useTabMeters } from './hooks/useTabMeters';
import { PowerToggle } from './components/PowerToggle';
import { CompressorScopeToggle } from './components/CompressorScopeToggle';
import { PresetSelector } from './components/PresetSelector';
import { ParameterPanel } from './components/ParameterPanel';
import { LevelMeters } from './components/LevelMeters';
import { CompressorCurveChart } from './components/CompressorCurveChart';
import { AutoEnableSettingsPanel } from './components/AutoEnableSettingsPanel';
import { MixerPanel } from './components/MixerPanel';

export const App = () => {
  const { tabId, isResolved: isTabIdResolved } = useCurrentTabId();
  const { state, isReady, enable, disable, applyAutoEnable } = useTabState(tabId);
  const {
    settings: commonSettings,
    isReady: isCommonSettingsReady,
    update: updateCommonCompressorSettings,
  } = useCommonCompressorSettings();
  const {
    override: tabOverride,
    isReady: isTabOverrideReady,
    save: saveTabOverride,
  } = useTabCompressorOverride(tabId);
  const userPresets = useUserPresets();
  const {
    settings: autoEnableSettings,
    isReady: isAutoEnableReady,
    update: updateAutoEnableSettings,
  } = useAutoEnableSettings();
  const {
    settings: mixerSettings,
    isReady: isMixerSettingsReady,
    isSaveReflected: isMixerSettingsSaveReflected,
    update: updateMixerSettings,
  } = useMixerSettings();
  const { status: mixerStatus, tabs: mixerTabs, setRatio: setMixerRatio } = useMixerTabs();
  const { meters: tabMeters, isReady: isTabMetersReady } = useTabMeters();
  useMonitorTab(tabId);

  // このタブのコンプレッサーに使っている設定。Presets・Parameters・Monitor はこの設定を表示し、編集する。
  const usesTabOverride = tabOverride?.enabled === true;
  const activeSettings = resolveCompressorSettings(commonSettings, tabOverride);
  const currentTabMeter = (tabId === null ? undefined : tabMeters.get(tabId)) ?? IDLE_TAB_METER;

  const handleToggle = useCallback(() => {
    if (state.enabled) {
      void disable();
    } else {
      void enable();
    }
  }, [state.enabled, enable, disable]);

  const updateActiveSettings = useCallback(
    async (next: CompressorSettings) => {
      if (usesTabOverride) {
        await saveTabOverride({ enabled: true, ...next });
      } else {
        await updateCommonCompressorSettings(next);
      }
    },
    [usesTabOverride, saveTabOverride, updateCommonCompressorSettings],
  );

  const handleCompressorScopeChange = useCallback(
    (enabled: boolean) => {
      void saveTabOverride(switchTabCompressorOverride(tabOverride, enabled, commonSettings));
    },
    [commonSettings, saveTabOverride, tabOverride],
  );

  const handleParamsChange = useCallback(
    (params: CompressorParams) => {
      void updateActiveSettings({ presetId: 'custom', params });
    },
    [updateActiveSettings],
  );

  const handleBuiltinPresetSelect = useCallback(
    (id: PresetId) => {
      const preset = findPreset(id);
      if (preset === undefined) return;
      void updateActiveSettings({ presetId: id, params: preset.params });
    },
    [updateActiveSettings],
  );

  const handleUserPresetSelect = useCallback(
    (preset: UserPreset) => {
      void updateActiveSettings({ presetId: preset.id, params: preset.params });
    },
    [updateActiveSettings],
  );

  const handleSaveCurrent = useCallback(() => {
    const input = window.prompt('プリセット名を入力してください');
    if (input === null) return;
    const name = input.trim();
    if (name.length === 0) return;

    void userPresets.add(name, activeSettings.params).then((preset) => {
      void updateActiveSettings({ presetId: preset.id, params: preset.params });
    });
  }, [activeSettings.params, updateActiveSettings, userPresets]);

  // 削除したプリセットを選んでいた設定は、パラメーターを変えずに custom にする。
  // ほかのタブの上書きは変えない (存在しないプリセットの ID が残っても、選択中の表示が無いだけになる)。
  const handleUserPresetRemove = useCallback(
    (id: UserPresetId) => {
      if (!window.confirm('このプリセットを削除しますか？')) return;
      void userPresets.remove(id).then(() => {
        if (commonSettings.presetId === id) {
          void updateCommonCompressorSettings({ presetId: 'custom' });
        }
        if (tabOverride?.presetId === id) {
          void saveTabOverride({ ...tabOverride, presetId: 'custom' });
        }
      });
    },
    [commonSettings.presetId, saveTabOverride, tabOverride, updateCommonCompressorSettings, userPresets],
  );

  // 設定を ON にしたときは、いま popup を開いているタブにもその場で適用する
  // (popup を開いた時点の自動判定は、まだ設定が OFF だったため何もしていない)。
  // SW は storage の設定を読んで判定するので、保存が終わってから依頼する。
  const handleAutoEnableChange = useCallback(
    (next: AutoEnableSettings) => {
      const turnedOn = next.enabled && !autoEnableSettings.enabled;
      void updateAutoEnableSettings(next).then(() => {
        if (turnedOn) void applyAutoEnable();
      });
    },
    [autoEnableSettings.enabled, updateAutoEnableSettings, applyAutoEnable],
  );

  const handleMixerSettingsChange = useCallback(
    (patch: Partial<MixerSettingsInput>) => {
      void updateMixerSettings(patch);
    },
    [updateMixerSettings],
  );

  const handleMixerRatioChange = useCallback(
    (targetTabId: number, ratioPercent: number) => {
      void setMixerRatio(targetTabId, ratioPercent);
    },
    [setMixerRatio],
  );

  // 対象のタブとその上書きを読み込むまでは、共通の設定とタブの設定のどちらを編集するかが決まらない。
  // 対象のタブが無いと決まったときは、共通の設定を編集できる
  const compressorControlsDisabled =
    !isCommonSettingsReady || !isTabIdResolved || (tabId !== null && !isTabOverrideReady);

  return (
    <div className="app">
      <header className="app__header">
        <h1 className="app__title">Tab Volume Balancer</h1>
        <PowerToggle
          enabled={state.enabled}
          disabled={tabId === null || !isReady}
          onToggle={handleToggle}
        />
      </header>

      {tabId === null && <p className="warning-text">アクティブなタブを取得できません。</p>}

      <section className="section">
        <span className="section__heading">Presets</span>
        <CompressorScopeToggle
          usesTabOverride={usesTabOverride}
          disabled={compressorControlsDisabled || tabId === null}
          onChange={handleCompressorScopeChange}
        />
        <PresetSelector
          userPresets={userPresets.presets}
          activeId={activeSettings.presetId}
          disabled={compressorControlsDisabled}
          onSelectBuiltin={handleBuiltinPresetSelect}
          onSelectUser={handleUserPresetSelect}
          onRemoveUser={handleUserPresetRemove}
          onSaveCurrent={handleSaveCurrent}
        />
        <AutoEnableSettingsPanel
          settings={autoEnableSettings}
          isReady={isAutoEnableReady}
          onChange={handleAutoEnableChange}
        />
      </section>

      {/* 同じ行の 2 枚は高さを揃える (Parameters 側がスライダーの間隔で吸収する) */}
      <div className="app__body">
        <section className="section">
          <span className="section__heading">Monitor</span>
          <CompressorCurveChart params={activeSettings.params} inputDb={currentTabMeter.inRmsDb} />
          <LevelMeters values={currentTabMeter} />
        </section>

        <section className="section">
          <span className="section__heading">Parameters</span>
          <ParameterPanel
            params={activeSettings.params}
            disabled={compressorControlsDisabled}
            autoMakeupDb={currentTabMeter.autoMakeupDb}
            onChange={handleParamsChange}
          />
        </section>
      </div>

      <section className="section">
        <span className="section__heading">Mixer</span>
        <MixerPanel
          status={mixerStatus}
          tabs={mixerTabs}
          currentTabId={tabId}
          meters={tabMeters}
          isRowOrderReady={isTabIdResolved && isTabMetersReady}
          settings={mixerSettings}
          isSettingsReady={isMixerSettingsReady}
          isSettingsSaveReflected={isMixerSettingsSaveReflected}
          onSettingsChange={handleMixerSettingsChange}
          onRatioChange={handleMixerRatioChange}
        />
      </section>
    </div>
  );
};
