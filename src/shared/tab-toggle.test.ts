import { describe, expect, it } from 'vitest';
import type { TabState } from './tab-state';
import { decideToggleAction, resolveTurnOnState } from './tab-toggle';

describe('decideToggleAction', () => {
  it('ON のタブは turn-off', () => {
    const prev: TabState = { enabled: true };
    expect(decideToggleAction(prev)).toBe('turn-off');
  });

  it('OFF のタブは turn-on', () => {
    const prev: TabState = { enabled: false };
    expect(decideToggleAction(prev)).toBe('turn-on');
  });

  it('未操作のタブ (TabState が無い) は turn-on', () => {
    expect(decideToggleAction(undefined)).toBe('turn-on');
  });
});

describe('resolveTurnOnState', () => {
  it('ON にした状態の TabState を返す', () => {
    expect(resolveTurnOnState()).toEqual({ enabled: true });
  });
});
