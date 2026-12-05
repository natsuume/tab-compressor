import { describe, expect, it } from 'vitest';
import { MIXER_ACTIVITY_CONFIG } from '@/shared/mixer-activity';
import { arrangeMixerTabs } from './mixer-tab-order';

const tabsOf = (...tabIds: number[]): { tabId: number }[] => tabIds.map((tabId) => ({ tabId }));

// tabId → 完全な無音の秒数 の組から、arrangeMixerTabs に渡す Map を作る。
const silenceOf = (
  entries: [number, number | null][],
): Map<number, { fullSilenceSec: number | null }> =>
  new Map(entries.map(([tabId, fullSilenceSec]) => [tabId, { fullSilenceSec }]));

const visibleIdsOf = (result: { visibleTabs: { tabId: number }[] }): number[] =>
  result.visibleTabs.map(({ tabId }) => tabId);

describe('arrangeMixerTabs', () => {
  it('popup を開いているタブを先頭にする', () => {
    const result = arrangeMixerTabs(tabsOf(1, 2, 3), 3, silenceOf([[1, 0], [2, 0], [3, 0]]));
    expect(visibleIdsOf(result)).toEqual([3, 1, 2]);
  });

  it('popup を開いているタブより下は、最後に音が出た時刻が新しい順 (完全な無音の秒数が小さい順) に並べる', () => {
    const result = arrangeMixerTabs(
      tabsOf(1, 2, 3, 4),
      null,
      silenceOf([[1, 40], [2, 0], [3, 12], [4, 25]]),
    );
    expect(visibleIdsOf(result)).toEqual([2, 3, 4, 1]);
  });

  it('完全な無音の秒数が 10 秒未満のタブは同順とみなし、tabId の昇順に並べる', () => {
    const result = arrangeMixerTabs(
      tabsOf(1, 2, 3, 4),
      null,
      silenceOf([[1, 9.9], [2, 0], [3, 10], [4, 1]]),
    );
    expect(visibleIdsOf(result)).toEqual([1, 2, 4, 3]);
  });

  it('完全な無音の秒数が同じタブは tabId の昇順に並べる', () => {
    const result = arrangeMixerTabs(tabsOf(5, 2), null, silenceOf([[5, 15], [2, 15]]));
    expect(visibleIdsOf(result)).toEqual([2, 5]);
  });

  it('休止中 (完全な無音が 60 秒以上) のタブは表示せず、数だけを返す', () => {
    const result = arrangeMixerTabs(
      tabsOf(1, 2, 3),
      null,
      silenceOf([[1, 60], [2, 59.9], [3, 300]]),
    );
    expect(visibleIdsOf(result)).toEqual([2]);
    expect(result.hiddenCount).toBe(2);
  });

  it('popup を開いているタブも、休止中なら表示しない', () => {
    const result = arrangeMixerTabs(tabsOf(1, 2), 1, silenceOf([[1, 61], [2, 5]]));
    expect(visibleIdsOf(result)).toEqual([2]);
    expect(result.hiddenCount).toBe(1);
  });

  it('秒数が分からないタブ (メーター値が無い・null) は表示し、末尾に tabId の昇順で置く', () => {
    const result = arrangeMixerTabs(
      tabsOf(1, 2, 3, 4),
      null,
      silenceOf([[2, null], [3, 50]]),
    );
    expect(visibleIdsOf(result)).toEqual([3, 1, 2, 4]);
    expect(result.hiddenCount).toBe(0);
  });

  it('popup を開いているタブは、秒数が分からなくても先頭にする', () => {
    const result = arrangeMixerTabs(tabsOf(1, 2), 2, silenceOf([[1, 0]]));
    expect(visibleIdsOf(result)).toEqual([2, 1]);
  });

  it('全タブが休止中なら、表示するタブは無い', () => {
    const result = arrangeMixerTabs(tabsOf(1, 2), 1, silenceOf([[1, 60], [2, 90]]));
    expect(result.visibleTabs).toEqual([]);
    expect(result.hiddenCount).toBe(2);
  });

  it('引数の配列を並べ替えず、渡したタブのオブジェクトをそのまま返す', () => {
    const tabs = [{ tabId: 2, title: 'b' }, { tabId: 1, title: 'a' }];
    const result = arrangeMixerTabs(tabs, null, silenceOf([[1, 0], [2, 20]]));
    expect(tabs.map(({ tabId }) => tabId)).toEqual([2, 1]);
    expect(result.visibleTabs).toEqual([tabs[1], tabs[0]]);
    expect(result.visibleTabs[0]).toBe(tabs[1]);
  });

  it('config の inactiveAfterSec と recentSoundSec で判定する', () => {
    const config = { ...MIXER_ACTIVITY_CONFIG, inactiveAfterSec: 10, recentSoundSec: 5 };
    const result = arrangeMixerTabs(
      tabsOf(1, 2, 3, 4),
      null,
      silenceOf([[1, 4], [2, 0], [3, 10], [4, 6]]),
      config,
    );
    expect(visibleIdsOf(result)).toEqual([1, 2, 4]);
    expect(result.hiddenCount).toBe(1);
  });
});
