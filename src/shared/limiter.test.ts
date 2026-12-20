import { describe, expect, it } from 'vitest';
import { AUTO_MAKEUP_CONFIG } from './auto-makeup';
import { computeOutputDb } from './compressor-curve';
import { PARAM_RANGES } from './compressor-params';
import { computeLimiterCompensationDb, LIMITER_SETTINGS } from './limiter';
import { MIXER_CONFIG } from './mixer-balance';

describe('computeLimiterCompensationDb', () => {
  it('既定のリミッター設定では、Chrome の内部メイクアップ (+1.71 dB) を打ち消す補正を返す', () => {
    // threshold -3 / knee 0 / ratio 20 では curve(0 dBFS) = -2.85 dB で、
    // 内部メイクアップは 0.6 × 2.85 = +1.71 dB になる。
    expect(computeLimiterCompensationDb()).toBeCloseTo(-1.71, 1);
  });
});

describe('LIMITER_SETTINGS', () => {
  it('リミッターより前のゲインがすべて上限のときでも、出力は 0 dBFS 未満に収まる', () => {
    // 内部メイクアップは後段の補正ゲインで打ち消すので、最終出力はリミッターの静的カーブの値になる。
    // マスターコンプレッサー手前の自動補正上限 (比率上限 100% = 0 dB) と、マスターの手動・自動 Makeup の
    // 上限がすべて重なった過渡入力でも、リミッター後の出力は 0 dBFS 未満に収まる。
    const maxLimiterInputDb =
      PARAM_RANGES.manualMakeupGainDb.max +
      AUTO_MAKEUP_CONFIG.maxGainDb +
      MIXER_CONFIG.maxAutoGainDb;
    expect(computeOutputDb(maxLimiterInputDb, LIMITER_SETTINGS)).toBeLessThan(0);
  });
});
