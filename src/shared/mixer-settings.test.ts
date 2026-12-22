import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MIXER_SETTINGS,
  MIXER_TARGET_LEVEL_RANGE,
  nextMixerSettingsUpdatedAt,
  normalizeMixerSettings,
  pickNewerMixerSettings,
  type MixerSettings,
} from './mixer-settings';

// 版数の比較のテストで使う、自動追従 OFF の設定。
const settingsAt = (updatedAt: number, autoBalance = false): MixerSettings => ({
  ...DEFAULT_MIXER_SETTINGS,
  autoBalance,
  updatedAt,
});

describe('normalizeMixerSettings', () => {
  it('null や object 以外の値なら既定の設定を返す', () => {
    expect(normalizeMixerSettings(null)).toEqual(DEFAULT_MIXER_SETTINGS);
    expect(normalizeMixerSettings(undefined)).toEqual(DEFAULT_MIXER_SETTINGS);
    expect(normalizeMixerSettings('on')).toEqual(DEFAULT_MIXER_SETTINGS);
  });

  it('既定の目標の音量は -24 dB', () => {
    expect(DEFAULT_MIXER_SETTINGS.targetLevelDb).toBe(-24);
  });

  it('自動追従は既定で ON', () => {
    expect(DEFAULT_MIXER_SETTINGS.autoBalance).toBe(true);
  });

  it('保存済みの autoBalance は、既定値と違う false でもそのまま保持する', () => {
    expect(normalizeMixerSettings({ autoBalance: true }).autoBalance).toBe(true);
    expect(normalizeMixerSettings({ autoBalance: false }).autoBalance).toBe(false);
  });

  it('autoBalance が boolean 以外なら既定値にする', () => {
    expect(normalizeMixerSettings({ autoBalance: 'yes' })).toEqual(DEFAULT_MIXER_SETTINGS);
  });

  it('autoBalance が欠けていれば既定値にする', () => {
    expect(normalizeMixerSettings({})).toEqual(DEFAULT_MIXER_SETTINGS);
  });

  it('resetOnPageChange が true ならそのまま保持する', () => {
    expect(normalizeMixerSettings({ resetOnPageChange: true }).resetOnPageChange).toBe(true);
  });

  it('resetOnPageChange が欠けている、または boolean 以外なら false (既定値) にする', () => {
    expect(normalizeMixerSettings({ autoBalance: true }).resetOnPageChange).toBe(false);
    expect(normalizeMixerSettings({ resetOnPageChange: 'yes' }).resetOnPageChange).toBe(false);
    expect(normalizeMixerSettings({ resetOnPageChange: 1 }).resetOnPageChange).toBe(false);
  });

  it('targetLevelDb が範囲内の有限の数値ならそのまま保持する', () => {
    expect(normalizeMixerSettings({ targetLevelDb: -30 }).targetLevelDb).toBe(-30);
    expect(normalizeMixerSettings({ targetLevelDb: -18.5 }).targetLevelDb).toBe(-18.5);
    expect(
      normalizeMixerSettings({ targetLevelDb: MIXER_TARGET_LEVEL_RANGE.min }).targetLevelDb,
    ).toBe(MIXER_TARGET_LEVEL_RANGE.min);
    expect(
      normalizeMixerSettings({ targetLevelDb: MIXER_TARGET_LEVEL_RANGE.max }).targetLevelDb,
    ).toBe(MIXER_TARGET_LEVEL_RANGE.max);
  });

  it('targetLevelDb が範囲外なら、範囲の上限・下限に収める', () => {
    expect(normalizeMixerSettings({ targetLevelDb: 0 }).targetLevelDb)
      .toBe(MIXER_TARGET_LEVEL_RANGE.max);
    expect(normalizeMixerSettings({ targetLevelDb: -80 }).targetLevelDb)
      .toBe(MIXER_TARGET_LEVEL_RANGE.min);
  });

  it('targetLevelDb が欠落・NaN・Infinity・文字列なら既定値にする (この項目が加わる前に保存された設定を含む)', () => {
    const expected = DEFAULT_MIXER_SETTINGS.targetLevelDb;
    expect(normalizeMixerSettings({ autoBalance: true }).targetLevelDb).toBe(expected);
    expect(normalizeMixerSettings({ targetLevelDb: Number.NaN }).targetLevelDb).toBe(expected);
    expect(normalizeMixerSettings({ targetLevelDb: Number.POSITIVE_INFINITY }).targetLevelDb)
      .toBe(expected);
    expect(normalizeMixerSettings({ targetLevelDb: '-20' }).targetLevelDb).toBe(expected);
  });

  it('updatedAt が 0 以上の有限の数値ならそのまま保持する', () => {
    expect(normalizeMixerSettings({ autoBalance: true, updatedAt: 1700000000000 }).updatedAt)
      .toBe(1700000000000);
    expect(normalizeMixerSettings({ autoBalance: true, updatedAt: 0 }).updatedAt).toBe(0);
  });

  it('updatedAt が欠落・負数・NaN・Infinity・文字列なら 0 にする', () => {
    expect(normalizeMixerSettings({ autoBalance: true }).updatedAt).toBe(0);
    expect(normalizeMixerSettings({ autoBalance: true, updatedAt: -1 }).updatedAt).toBe(0);
    expect(normalizeMixerSettings({ autoBalance: true, updatedAt: Number.NaN }).updatedAt)
      .toBe(0);
    expect(
      normalizeMixerSettings({ autoBalance: true, updatedAt: Number.POSITIVE_INFINITY }).updatedAt,
    ).toBe(0);
    expect(normalizeMixerSettings({ autoBalance: true, updatedAt: '100' }).updatedAt).toBe(0);
  });
});

describe('pickNewerMixerSettings', () => {
  const current = settingsAt(200);

  it('届いた設定の方が新しければ、届いた設定を採る', () => {
    const incoming = settingsAt(300, true);
    expect(pickNewerMixerSettings(current, incoming)).toBe(incoming);
  });

  it('保存時刻が同じなら、届いた設定を採る', () => {
    const incoming = settingsAt(200, true);
    expect(pickNewerMixerSettings(current, incoming)).toBe(incoming);
  });

  it('届いた設定の方が古ければ無視して、手元の設定を保つ', () => {
    const incoming = settingsAt(100, true);
    expect(pickNewerMixerSettings(current, incoming)).toBe(current);
  });
});

describe('nextMixerSettingsUpdatedAt', () => {
  it('現在時刻が保存済みの値より後なら、現在時刻を返す', () => {
    expect(nextMixerSettingsUpdatedAt(1_000, 5_000)).toBe(5_000);
  });

  it('時計が過去に戻って現在時刻が保存済みの値以下なら、保存済みの値 + 1 を返す', () => {
    expect(nextMixerSettingsUpdatedAt(5_000, 1_000)).toBe(5_001);
    expect(nextMixerSettingsUpdatedAt(5_000, 5_000)).toBe(5_001);
  });

  it('返した値で保存した設定は、保存済みの設定より新しいものとして採られる', () => {
    const stored = settingsAt(5_000);
    const next = settingsAt(nextMixerSettingsUpdatedAt(stored.updatedAt, 1_000), true);
    expect(pickNewerMixerSettings(stored, next)).toBe(next);
  });
});
