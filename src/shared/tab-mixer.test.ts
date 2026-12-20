import { describe, expect, it } from 'vitest';
import { STORAGE_KEY_PREFIX } from './constants';
import {
  DEFAULT_MIXER_RATIO_PERCENT,
  MIXER_RATIO_RANGE,
  mixerPageUrlStorageKey,
  mixerRatioStorageKey,
  mixerTitleStorageKey,
  normalizeMixerRatioPercent,
  ratioPercentToWeight,
} from './tab-mixer';

describe('mixerRatioStorageKey / mixerTitleStorageKey / mixerPageUrlStorageKey', () => {
  it('タブ ID ごとに mixer_ で始まるキーを返す', () => {
    expect(mixerRatioStorageKey(5)).toBe('mixer_ratio_5');
    expect(mixerTitleStorageKey(5)).toBe('mixer_title_5');
    expect(mixerPageUrlStorageKey(5)).toBe('mixer_page_url_5');
  });

  it('TabState のキーの接頭辞 (tab_) で始まらない', () => {
    expect(mixerRatioStorageKey(5).startsWith(STORAGE_KEY_PREFIX)).toBe(false);
    expect(mixerTitleStorageKey(5).startsWith(STORAGE_KEY_PREFIX)).toBe(false);
    expect(mixerPageUrlStorageKey(5).startsWith(STORAGE_KEY_PREFIX)).toBe(false);
  });
});

describe('normalizeMixerRatioPercent', () => {
  it('既定値はバー中央の 50%', () => {
    expect(DEFAULT_MIXER_RATIO_PERCENT).toBe(50);
  });

  it('範囲内の数値は 1% 刻みに丸めて返す', () => {
    expect(normalizeMixerRatioPercent(75)).toBe(75);
    expect(normalizeMixerRatioPercent(75.4)).toBe(75);
    expect(normalizeMixerRatioPercent(0)).toBe(0);
    expect(normalizeMixerRatioPercent(100)).toBe(100);
  });

  it('範囲外の数値は上限・下限 (0〜100%) に収める', () => {
    expect(normalizeMixerRatioPercent(150)).toBe(MIXER_RATIO_RANGE.max);
    expect(normalizeMixerRatioPercent(-20)).toBe(MIXER_RATIO_RANGE.min);
  });

  it('有限の数値以外 (未保存・NaN・Infinity・文字列) は既定値 (中央の 50%) にする', () => {
    expect(normalizeMixerRatioPercent(undefined)).toBe(DEFAULT_MIXER_RATIO_PERCENT);
    expect(normalizeMixerRatioPercent(Number.NaN)).toBe(DEFAULT_MIXER_RATIO_PERCENT);
    expect(normalizeMixerRatioPercent(Number.POSITIVE_INFINITY)).toBe(DEFAULT_MIXER_RATIO_PERCENT);
    expect(normalizeMixerRatioPercent('80')).toBe(DEFAULT_MIXER_RATIO_PERCENT);
  });
});

describe('ratioPercentToWeight', () => {
  it('中央 (50%) を 1.0 として 0〜100% を 0.0〜2.0 の比率重みに変換する', () => {
    expect(ratioPercentToWeight(0)).toBe(0);
    expect(ratioPercentToWeight(25)).toBe(0.5);
    expect(ratioPercentToWeight(50)).toBe(1);
    expect(ratioPercentToWeight(100)).toBe(2);
    expect(ratioPercentToWeight(120)).toBe(2);
    expect(ratioPercentToWeight(-10)).toBe(0);
  });
});
