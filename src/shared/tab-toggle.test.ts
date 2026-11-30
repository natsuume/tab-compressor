import { describe, expect, it } from 'vitest';
import { DEFAULT_PRESET, DEFAULT_PRESET_ID } from './presets';
import type { TabState } from './tab-state';
import { decideToggleAction, resolveTurnOnState } from './tab-toggle';

const customParams = {
  threshold: -20,
  knee: 10,
  ratio: 3,
  attackMs: 10,
  releaseMs: 200,
  manualMakeupGainDb: 2,
  autoMakeup: true,
};

describe('decideToggleAction', () => {
  it('ON のタブは turn-off', () => {
    const prev: TabState = { enabled: true, presetId: DEFAULT_PRESET_ID, params: DEFAULT_PRESET.params };
    expect(decideToggleAction(prev)).toBe('turn-off');
  });

  it('OFF のタブは turn-on', () => {
    const prev: TabState = { enabled: false, presetId: DEFAULT_PRESET_ID, params: DEFAULT_PRESET.params };
    expect(decideToggleAction(prev)).toBe('turn-on');
  });

  it('未操作のタブ (TabState が無い) は turn-on', () => {
    expect(decideToggleAction(undefined)).toBe('turn-on');
  });
});

describe('resolveTurnOnState', () => {
  it('TabState があるタブは、保存済みの presetId と params で ON にする', () => {
    const prev: TabState = { enabled: false, presetId: 'custom', params: customParams };
    expect(resolveTurnOnState(prev, null)).toEqual({
      enabled: true,
      presetId: 'custom',
      params: customParams,
    });
  });

  it('TabState があるタブは、自動有効化の対象の値が渡されても保存済みの値を使う', () => {
    const prev: TabState = { enabled: false, presetId: 'custom', params: customParams };
    const autoEnableState: TabState = {
      enabled: true,
      presetId: DEFAULT_PRESET_ID,
      params: DEFAULT_PRESET.params,
    };
    expect(resolveTurnOnState(prev, autoEnableState)).toEqual({
      enabled: true,
      presetId: 'custom',
      params: customParams,
    });
  });

  it('保存済みの params に欠けたフィールドがあれば補完値で埋める', () => {
    const { autoMakeup: _omitted, ...partialParams } = customParams;
    const prev = { enabled: false, presetId: 'custom', params: partialParams } as unknown as TabState;
    expect(resolveTurnOnState(prev, null).params).toEqual({ ...customParams, autoMakeup: false });
  });

  it('未操作で自動有効化の対象のタブは、自動有効化のプリセットで ON にする', () => {
    const autoEnableState: TabState = {
      enabled: true,
      presetId: 'user_abc',
      params: customParams,
    };
    expect(resolveTurnOnState(undefined, autoEnableState)).toEqual(autoEnableState);
  });

  it('未操作で自動有効化の対象でないタブは、既定のプリセットで ON にする', () => {
    expect(resolveTurnOnState(undefined, null)).toEqual({
      enabled: true,
      presetId: DEFAULT_PRESET_ID,
      params: DEFAULT_PRESET.params,
    });
  });
});
