import { describe, expect, it } from 'vitest';
import { FALLBACK_PARAMS } from './compressor-params';
import { DEFAULT_PRESET_ID } from './presets';
import {
  DEFAULT_COMMON_COMPRESSOR_SETTINGS,
  nextCommonCompressorSettingsUpdatedAt,
  normalizeCommonCompressorSettings,
  pickNewerCommonCompressorSettings,
  type CommonCompressorSettings,
} from './common-compressor-settings';

describe('normalizeCommonCompressorSettings', () => {
  it('不正な値や未保存のときは既定の共通設定を返す', () => {
    expect(normalizeCommonCompressorSettings(undefined)).toEqual(DEFAULT_COMMON_COMPRESSOR_SETTINGS);
    expect(normalizeCommonCompressorSettings(null)).toEqual(DEFAULT_COMMON_COMPRESSOR_SETTINGS);
    expect(normalizeCommonCompressorSettings('invalid')).toEqual(DEFAULT_COMMON_COMPRESSOR_SETTINGS);
  });

  it('組み込みプリセット・ユーザー定義プリセット・custom の presetId を保持し、不正な presetId は既定値に戻す', () => {
    expect(normalizeCommonCompressorSettings({ presetId: 'quiet' }).presetId).toBe('quiet');
    expect(normalizeCommonCompressorSettings({ presetId: 'user_123' }).presetId).toBe('user_123');
    expect(normalizeCommonCompressorSettings({ presetId: 'custom' }).presetId).toBe('custom');
    expect(normalizeCommonCompressorSettings({ presetId: 'unknown' }).presetId).toBe(DEFAULT_PRESET_ID);
  });

  it('params の欠損フィールドを補完し、updatedAt を 0 以上の有限値に正規化する', () => {
    const normalized = normalizeCommonCompressorSettings({
      presetId: 'custom',
      params: { threshold: -18 },
      updatedAt: -5,
    });
    expect(normalized.params).toEqual({
      ...FALLBACK_PARAMS,
      threshold: -18,
    });
    expect(normalized.updatedAt).toBe(0);
  });
});

describe('pickNewerCommonCompressorSettings / nextCommonCompressorSettingsUpdatedAt', () => {
  it('updatedAt が大きい方を返し、同じなら incoming を採る', () => {
    const older: CommonCompressorSettings = { ...DEFAULT_COMMON_COMPRESSOR_SETTINGS, updatedAt: 10 };
    const newer: CommonCompressorSettings = { ...DEFAULT_COMMON_COMPRESSOR_SETTINGS, presetId: 'custom', updatedAt: 20 };
    expect(pickNewerCommonCompressorSettings(older, newer)).toBe(newer);
    expect(pickNewerCommonCompressorSettings(newer, older)).toBe(newer);

    const sameVersionIncoming: CommonCompressorSettings = {
      ...DEFAULT_COMMON_COMPRESSOR_SETTINGS,
      presetId: 'custom',
      updatedAt: 20,
    };
    expect(pickNewerCommonCompressorSettings(newer, sameVersionIncoming)).toBe(sameVersionIncoming);
  });

  it('時計が戻っても必ず previousUpdatedAt より大きい版数を返す', () => {
    expect(nextCommonCompressorSettingsUpdatedAt(100, 150)).toBe(150);
    expect(nextCommonCompressorSettingsUpdatedAt(100, 100)).toBe(101);
    expect(nextCommonCompressorSettingsUpdatedAt(100, 80)).toBe(101);
  });
});
