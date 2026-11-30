import { describe, expect, it } from 'vitest';
import { decideTabBadge, type TabBadgeInput } from './tab-badge';

const base: TabBadgeInput = {
  enabled: false,
  autoOff: false,
  awaitingAutoEnable: false,
  audible: false,
};

describe('decideTabBadge', () => {
  it('コンプレッサーが ON なら on', () => {
    expect(decideTabBadge({ ...base, enabled: true })).toBe('on');
  });

  it('ON なら、音が出ていても自動有効化の対象でも on', () => {
    expect(
      decideTabBadge({ ...base, enabled: true, audible: true, awaitingAutoEnable: true }),
    ).toBe('on');
  });

  it('ON なら、自動 OFF の記録が残っていても on', () => {
    expect(decideTabBadge({ ...base, enabled: true, autoOff: true })).toBe('on');
  });

  it('OFF で自動 OFF の記録があれば auto-off', () => {
    expect(decideTabBadge({ ...base, autoOff: true })).toBe('auto-off');
  });

  it('自動 OFF の記録があれば、音が出ていても auto-off', () => {
    expect(
      decideTabBadge({ ...base, autoOff: true, audible: true, awaitingAutoEnable: true }),
    ).toBe('auto-off');
  });

  it('自動有効化の対象のタブで音が出ていれば not-applied', () => {
    expect(decideTabBadge({ ...base, awaitingAutoEnable: true, audible: true })).toBe('not-applied');
  });

  it('自動有効化の対象でも、音が出ていなければ none', () => {
    expect(decideTabBadge({ ...base, awaitingAutoEnable: true })).toBe('none');
  });

  it('音が出ていても、自動有効化の対象でなければ none', () => {
    expect(decideTabBadge({ ...base, audible: true })).toBe('none');
  });

  it('どれにも当たらなければ none', () => {
    expect(decideTabBadge(base)).toBe('none');
  });
});
