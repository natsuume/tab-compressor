import { describe, expect, it } from 'vitest';
import {
  computeCompressorSettlingSec,
  limitGainRaiseToCompression,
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
