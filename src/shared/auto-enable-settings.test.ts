import { describe, expect, it } from 'vitest';
import {
  decideAutoEnableState,
  DEFAULT_AUTO_ENABLE_SETTINGS,
  normalizeAutoEnableSettings,
} from './auto-enable-settings';

describe('normalizeAutoEnableSettings', () => {
  it('enabled が true のオブジェクトだけ enabled: true にし、それ以外は既定値にする', () => {
    expect(normalizeAutoEnableSettings({ enabled: true })).toEqual({ enabled: true });
    expect(normalizeAutoEnableSettings({ enabled: false })).toEqual({ enabled: false });
    expect(normalizeAutoEnableSettings(undefined)).toEqual(DEFAULT_AUTO_ENABLE_SETTINGS);
    expect(normalizeAutoEnableSettings('invalid')).toEqual(DEFAULT_AUTO_ENABLE_SETTINGS);
  });
});

describe('decideAutoEnableState', () => {
  it('自動有効化が ON で未操作かつ手動 OFF 履歴がないタブだけ { enabled: true } を返す', () => {
    expect(decideAutoEnableState(undefined, false, { enabled: true })).toEqual({ enabled: true });
    expect(decideAutoEnableState(undefined, false, { enabled: false })).toBeNull();
    expect(decideAutoEnableState(undefined, true, { enabled: true })).toBeNull();
    expect(decideAutoEnableState({ enabled: false }, false, { enabled: true })).toBeNull();
    expect(decideAutoEnableState({ enabled: true }, false, { enabled: true })).toBeNull();
  });
});
