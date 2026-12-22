import { describe, expect, it } from 'vitest';
import { FALLBACK_PARAMS } from './compressor-params';
import { DEFAULT_PRESET_ID } from './presets';
import {
  DEFAULT_MASTER_SETTINGS,
  nextMasterSettingsUpdatedAt,
  normalizeMasterSettings,
  pickNewerMasterSettings,
  type MasterSettings,
} from './master-settings';

describe('normalizeMasterSettings', () => {
  it('不正な値や未保存のときは既定のマスター設定を返す', () => {
    expect(normalizeMasterSettings(undefined)).toEqual(DEFAULT_MASTER_SETTINGS);
    expect(normalizeMasterSettings(null)).toEqual(DEFAULT_MASTER_SETTINGS);
    expect(normalizeMasterSettings('invalid')).toEqual(DEFAULT_MASTER_SETTINGS);
  });

  it('組み込みプリセット・ユーザー定義プリセット・custom の presetId を保持し、不正な presetId は既定値に戻す', () => {
    expect(normalizeMasterSettings({ presetId: 'quiet' }).presetId).toBe('quiet');
    expect(normalizeMasterSettings({ presetId: 'user_123' }).presetId).toBe('user_123');
    expect(normalizeMasterSettings({ presetId: 'custom' }).presetId).toBe('custom');
    expect(normalizeMasterSettings({ presetId: 'unknown' }).presetId).toBe(DEFAULT_PRESET_ID);
  });

  it('params の欠損フィールドを補完し、updatedAt を 0 以上の有限値に正規化する', () => {
    const normalized = normalizeMasterSettings({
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

describe('pickNewerMasterSettings / nextMasterSettingsUpdatedAt', () => {
  it('updatedAt が大きい方を返し、同じなら incoming を採る', () => {
    const older: MasterSettings = { ...DEFAULT_MASTER_SETTINGS, updatedAt: 10 };
    const newer: MasterSettings = { ...DEFAULT_MASTER_SETTINGS, presetId: 'custom', updatedAt: 20 };
    expect(pickNewerMasterSettings(older, newer)).toBe(newer);
    expect(pickNewerMasterSettings(newer, older)).toBe(newer);

    const sameVersionIncoming: MasterSettings = {
      ...DEFAULT_MASTER_SETTINGS,
      presetId: 'custom',
      updatedAt: 20,
    };
    expect(pickNewerMasterSettings(newer, sameVersionIncoming)).toBe(sameVersionIncoming);
  });

  it('時計が戻っても必ず previousUpdatedAt より大きい版数を返す', () => {
    expect(nextMasterSettingsUpdatedAt(100, 150)).toBe(150);
    expect(nextMasterSettingsUpdatedAt(100, 100)).toBe(101);
    expect(nextMasterSettingsUpdatedAt(100, 80)).toBe(101);
  });
});
