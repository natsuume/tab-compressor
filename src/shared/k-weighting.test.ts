import { describe, expect, it } from 'vitest';
import { createKWeightedMeter } from './k-weighting';
import { meanSquareToDb } from './level-math';

// 振幅 1 の正弦波 1 秒分に対する、フィルターの応答が落ち着いた後の 1 秒の音量 (dB) を測る。
const measureSineDb = (frequencyHz: number, sampleRate: number, channelCount = 1): number => {
  const measure = createKWeightedMeter(sampleRate);
  const second = (startIndex: number): Float32Array =>
    Float32Array.from({ length: sampleRate }, (_, i) =>
      Math.sin((2 * Math.PI * frequencyHz * (startIndex + i)) / sampleRate));
  const channels = (startIndex: number): Float32Array[] =>
    Array.from({ length: channelCount }, () => second(startIndex));
  measure(channels(0));
  return meanSquareToDb(measure(channels(sampleRate)));
};

const SINE_RMS_DB = -10 * Math.log10(2);

describe('createKWeightedMeter', () => {
  it.each([44_100, 48_000, 96_000])('%i Hz で、997 Hz の正弦波の音量は RMS と同じになる', (sampleRate) => {
    expect(measureSineDb(997, sampleRate)).toBeCloseTo(SINE_RMS_DB, 1);
  });

  // 規格 (ITU-R BS.1770-5) の 48 kHz の係数から求めた、997 Hz を基準にしたゲイン
  it.each([
    { frequencyHz: 40, gainDb: -6.26 },
    { frequencyHz: 100, gainDb: -1.82 },
    { frequencyHz: 4000, gainDb: 3.28 },
  ])('$frequencyHz Hz の正弦波では、RMS との差が $gainDb dB になる', ({ frequencyHz, gainDb }) => {
    expect(measureSineDb(frequencyHz, 48_000) - SINE_RMS_DB).toBeCloseTo(gainDb, 1);
  });

  it('左右が同じ音なら、モノラルとステレオで同じ値になる', () => {
    expect(measureSineDb(997, 48_000, 2)).toBeCloseTo(measureSineDb(997, 48_000, 1), 9);
  });

  it('空の入力と無音は 0 を返す', () => {
    const measure = createKWeightedMeter(48_000);
    expect(measure([])).toBe(0);
    expect(measure([new Float32Array(128)])).toBe(0);
  });
});
