import { useCallback } from 'react';
import type { AutoEnableSettings } from '@/shared/auto-enable-settings';
import type { CompressorParams } from '@/shared/compressor-params';
import type { MixerSettingsInput } from '@/shared/mixer-settings';
import { findPreset, type PresetId } from '@/shared/presets';
import type { UserPreset, UserPresetId } from '@/shared/user-presets';
import { useCurrentTabId } from './hooks/useCurrentTabId';
import { useCommonCompressorSettings } from './hooks/useCommonCompressorSettings';
import { useTabState } from './hooks/useTabState';
import { useMeterStream } from './hooks/useMeterStream';
import { useMonitorTab } from './hooks/useMonitorTab';
import { useUserPresets } from './hooks/useUserPresets';
import { useAutoEnableSettings } from './hooks/useAutoEnableSettings';
import { useMixerSettings } from './hooks/useMixerSettings';
import { useMixerTabs } from './hooks/useMixerTabs';
import { useTabMeters } from './hooks/useTabMeters';
import { PowerToggle } from './components/PowerToggle';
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
    isReady: isMasterReady,
    update: updateCommonCompressorSettings,
  } = useCommonCompressorSettings();
  const meters = useMeterStream();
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

  const handleToggle = useCallback(() => {
    if (state.enabled) {
      void disable();
    } else {
      void enable();
    }
  }, [state.enabled, enable, disable]);

  const handleParamsChange = useCallback(
    (params: CompressorParams) => {
      void updateCommonCompressorSettings({ presetId: 'custom', params });
    },
    [updateCommonCompressorSettings],
  );

  const handleBuiltinPresetSelect = useCallback(
    (id: PresetId) => {
      const preset = findPreset(id);
      if (preset === undefined) return;
      void updateCommonCompressorSettings({ presetId: id, params: preset.params });
    },
    [updateCommonCompressorSettings],
  );

  const handleUserPresetSelect = useCallback(
    (preset: UserPreset) => {
      void updateCommonCompressorSettings({ presetId: preset.id, params: preset.params });
    },
    [updateCommonCompressorSettings],
  );

  const handleSaveCurrent = useCallback(() => {
    const input = window.prompt('プリセット名を入力してください');
    if (input === null) return;
    const name = input.trim();
    if (name.length === 0) return;

    void userPresets.add(name, commonSettings.params).then((preset) => {
      void updateCommonCompressorSettings({ presetId: preset.id, params: preset.params });
    });
  }, [commonSettings.params, updateCommonCompressorSettings, userPresets]);

  const handleUserPresetRemove = useCallback(
    (id: UserPresetId) => {
      if (!window.confirm('このプリセットを削除しますか？')) return;
      void userPresets.remove(id).then(() => {
        if (commonSettings.presetId === id) {
          void updateCommonCompressorSettings({ presetId: 'custom' });
        }
      });
    },
    [commonSettings.presetId, updateCommonCompressorSettings, userPresets],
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

  const masterControlsDisabled = !isMasterReady;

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
        <PresetSelector
          userPresets={userPresets.presets}
          activeId={commonSettings.presetId}
          disabled={masterControlsDisabled}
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
          <CompressorCurveChart params={commonSettings.params} inputDb={meters.inRmsDb} />
          <LevelMeters values={meters} />
        </section>

        <section className="section">
          <span className="section__heading">Parameters</span>
          <ParameterPanel
            params={commonSettings.params}
            disabled={masterControlsDisabled}
            autoMakeupDb={meters.autoMakeupDb}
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
