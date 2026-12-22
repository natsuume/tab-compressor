import { describe, expect, it } from 'vitest';
import {
  DEFAULT_COMMON_COMPRESSOR_SETTINGS,
  type CommonCompressorSettings,
} from './common-compressor-settings';
import { FALLBACK_PARAMS } from './compressor-params';
import {
  normalizeTabCompressorOverride,
  resolveCompressorSettings,
  switchTabCompressorOverride,
  parseTabCompressorOverrideStorageKey,
  tabCompressorOverrideStorageKey,
  type TabCompressorOverride,
} from './tab-compressor-override';
import { parseTabStorageKey } from './tab-state';

const COMMON: CommonCompressorSettings = { ...DEFAULT_COMMON_COMPRESSOR_SETTINGS, updatedAt: 5 };

const OVERRIDE: TabCompressorOverride = {
  enabled: true,
  presetId: 'custom',
  params: { ...FALLBACK_PARAMS, threshold: -45 },
};

describe('tabCompressorOverrideStorageKey', () => {
  it('タブの有効状態のキーとして読み取られない、タブごとの別キーを返す', () => {
    expect(tabCompressorOverrideStorageKey(12)).not.toBe(tabCompressorOverrideStorageKey(13));
    expect(parseTabStorageKey(tabCompressorOverrideStorageKey(12))).toBeNull();
  });
});

describe('normalizeTabCompressorOverride', () => {
  it('未保存・object でない値・params が無い値は、上書きが無いもの (null) として扱う', () => {
    expect(normalizeTabCompressorOverride(undefined)).toBeNull();
    expect(normalizeTabCompressorOverride(null)).toBeNull();
    expect(normalizeTabCompressorOverride('invalid')).toBeNull();
    expect(normalizeTabCompressorOverride({ enabled: true, presetId: 'quiet' })).toBeNull();
    expect(normalizeTabCompressorOverride({ enabled: true, params: null })).toBeNull();
  });

  it('正しい値はそのまま返す', () => {
    expect(normalizeTabCompressorOverride(OVERRIDE)).toEqual(OVERRIDE);
  });

  it('欠けた params を補い、不正な presetId は custom に、不正な enabled は false にする', () => {
    expect(
      normalizeTabCompressorOverride({
        enabled: 'yes',
        presetId: 'unknown',
        params: { threshold: -18 },
      }),
    ).toEqual({
      enabled: false,
      presetId: 'custom',
      params: { ...FALLBACK_PARAMS, threshold: -18 },
    });
  });
});

describe('parseTabCompressorOverrideStorageKey', () => {
  it('上書きのキーからタブの ID を取り出す', () => {
    expect(parseTabCompressorOverrideStorageKey(tabCompressorOverrideStorageKey(12))).toBe(12);
  });

  it('ほかのキーと、ID が数字でないキーは null にする', () => {
    expect(parseTabCompressorOverrideStorageKey('mixer_ratio_12')).toBeNull();
    expect(parseTabCompressorOverrideStorageKey('compressor_override_')).toBeNull();
    expect(parseTabCompressorOverrideStorageKey('compressor_override_abc')).toBeNull();
  });
});

describe('resolveCompressorSettings', () => {
  it('上書きが有効なタブでは上書きの設定を使う', () => {
    expect(resolveCompressorSettings(COMMON, OVERRIDE)).toEqual({
      presetId: OVERRIDE.presetId,
      params: OVERRIDE.params,
    });
  });

  it('上書きが無い・無効なタブでは共通設定を使う', () => {
    const expected = { presetId: COMMON.presetId, params: COMMON.params };
    expect(resolveCompressorSettings(COMMON, null)).toEqual(expected);
    expect(resolveCompressorSettings(COMMON, { ...OVERRIDE, enabled: false })).toEqual(expected);
  });
});

describe('switchTabCompressorOverride', () => {
  it('上書きが無いタブで有効にすると、共通設定の値を写して作る', () => {
    expect(switchTabCompressorOverride(null, true, COMMON)).toEqual({
      enabled: true,
      presetId: COMMON.presetId,
      params: COMMON.params,
    });
  });

  it('無効にしても設定の値を残し、再び有効にすると同じ値を使う', () => {
    const disabled = switchTabCompressorOverride(OVERRIDE, false, COMMON);
    expect(disabled).toEqual({ ...OVERRIDE, enabled: false });
    expect(switchTabCompressorOverride(disabled, true, COMMON)).toEqual(OVERRIDE);
  });
});
