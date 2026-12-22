import { describe, expect, it } from 'vitest';
import {
  computeCompressorSettlingSec,
  limitGainRaiseToCompression,
  limitLevelAfterResume,
  measureCompressionScale,
} from './compressor-settling';

describe('computeCompressorSettlingSec', () => {
  it('Attack が長いほど長くし、Attack が 0 なら 0 にする', () => {
    expect(computeCompressorSettlingSec(0)).toBe(0);
    expect(computeCompressorSettlingSec(5)).toBeCloseTo(0.02);
    expect(computeCompressorSettlingSec(1000)).toBeCloseTo(4);
  });
});

describe('limitGainRaiseToCompression', () => {
  const before = { gainDb: -10, gainReductionDb: 2 };

  it('ゲインを上げるのは、変える前から圧縮で下がった分までにする', () => {
    expect(limitGainRaiseToCompression(0, before, 2)).toBe(-10);
    expect(limitGainRaiseToCompression(0, before, 6)).toBe(-6);
    expect(limitGainRaiseToCompression(0, before, 20)).toBe(0);
  });

  it('圧縮で下がる量が変える前より小さくても、変える前のゲインより下げない', () => {
    expect(limitGainRaiseToCompression(0, before, 0)).toBe(-10);
  });

  it('ゲインを下げるときは抑えない', () => {
    expect(limitGainRaiseToCompression(-15, before, 2)).toBe(-15);
  });
});

describe('limitLevelAfterResume', () => {
  const averaged = { inputLoudnessDb: -14, loudnessDb: -30 };

  it('止まる前と同じ音量の音なら、止まる前の圧縮後の音量までに抑える', () => {
    expect(limitLevelAfterResume(-14, -14, averaged)).toBe(-30);
    expect(limitLevelAfterResume(-35, -14, averaged)).toBe(-35);
  });

  it('止まる前より大きい音なら、大きくなった分だけ上限を上げる', () => {
    expect(limitLevelAfterResume(-4, -4, averaged)).toBe(-20);
  });

  it('止まる前より小さい音でも、上限は下げない', () => {
    expect(limitLevelAfterResume(-31, -20, averaged)).toBe(-31);
    expect(limitLevelAfterResume(-20, -20, averaged)).toBe(-30);
  });
});

describe('measureCompressionScale', () => {
  it('実際の圧縮量と静的カーブ上の圧縮量の比を返す', () => {
    expect(measureCompressionScale({ inputLoudnessDb: -14, loudnessDb: -34 }, -34)).toBe(1);
    expect(measureCompressionScale({ inputLoudnessDb: -14, loudnessDb: -19 }, -34)).toBe(0.25);
    expect(measureCompressionScale({ inputLoudnessDb: -14, loudnessDb: -20 }, -18)).toBe(1.5);
  });

  it('比は 0 から 2 までにする', () => {
    expect(measureCompressionScale({ inputLoudnessDb: -14, loudnessDb: -12 }, -18)).toBe(0);
    expect(measureCompressionScale({ inputLoudnessDb: -14, loudnessDb: -30 }, -18)).toBe(2);
  });

  it('静的カーブでほとんど圧縮されない音量なら 1 にする', () => {
    expect(measureCompressionScale({ inputLoudnessDb: -30, loudnessDb: -33 }, -30)).toBe(1);
  });
});
