import { describe, expect, it } from 'vitest';
import {
  AUTO_MAKEUP_CONFIG,
  INITIAL_AUTO_MAKEUP_STATE,
  settledAutoMakeupState,
  shiftAutoMakeupForCurveChange,
  stepAutoMakeup,
  updateExponentialAverage,
  type AutoMakeupMeasurement,
  type AutoMakeupState,
} from './auto-makeup';

describe('updateExponentialAverage', () => {
  it('前回値が null (未計測) なら今回のサンプルをそのまま返す', () => {
    expect(updateExponentialAverage(null, 0.3, 1 / 30, 3)).toBe(0.3);
  });

  it('経過秒が 0 以下なら前回値を返す', () => {
    expect(updateExponentialAverage(0.1, 0.3, 0, 3)).toBe(0.1);
    expect(updateExponentialAverage(0.1, 0.3, -1, 3)).toBe(0.1);
  });

  it('経過秒が時定数と等しいとき、前回値からサンプルへ約 63.2% 進む', () => {
    // 1 + (2 - 1) * (1 - e^-1) ≈ 1.632
    expect(updateExponentialAverage(1, 2, 3, 3)).toBeCloseTo(1.632, 3);
  });
});

describe('stepAutoMakeup', () => {
  // 入力 0.01 (-20 dB)、compressor 出力 0.0025 (約 -26.02 dB) を 0.1 秒間隔で計測した 1 ブロック。
  // 残差は約 +6.02 dB になる。
  const createMeasurement = (
    overrides: Partial<AutoMakeupMeasurement> = {},
  ): AutoMakeupMeasurement => ({
    inputMeanSquare: 0.01,
    compressedMeanSquare: 0.0025,
    dtSec: 0.1,
    ...overrides,
  });

  // 同じ計測値を count 回続けて与えたあとの状態を返す。
  const runSteps = (
    initialState: AutoMakeupState,
    measurement: AutoMakeupMeasurement,
    count: number,
  ): AutoMakeupState => {
    let state = initialState;
    for (let i = 0; i < count; i += 1) {
      state = stepAutoMakeup(state, measurement);
    }
    return state;
  };

  it('同じ計測値が続くと、compressor で下がった分 (約 6.02 dB) に収束する', () => {
    const next = runSteps(INITIAL_AUTO_MAKEUP_STATE, createMeasurement(), 1000);
    expect(next.gainDb).toBeCloseTo(6.02, 1);
  });

  it('時定数と同じ経過秒の 1 ブロックでは、残差 (約 6.02 dB) の約 63.2% だけ進む', () => {
    const next = stepAutoMakeup(
      INITIAL_AUTO_MAKEUP_STATE,
      createMeasurement({ dtSec: AUTO_MAKEUP_CONFIG.timeConstantSec }),
    );
    // 6.02 × (1 - e^-1) ≈ 3.81
    expect(next.gainDb).toBeCloseTo(3.81, 1);
  });

  it('入力がゲート未満 (-60 dB) ならゲインを更新しない', () => {
    const state: AutoMakeupState = { gainDb: 3 };
    const next = stepAutoMakeup(state, createMeasurement({ inputMeanSquare: 1e-6 }));
    expect(next).toEqual(state);
  });

  it('compressor 出力が入力より 40 dB 低い状態が続くと、上限に収束する', () => {
    const next = runSteps(
      INITIAL_AUTO_MAKEUP_STATE,
      createMeasurement({ compressedMeanSquare: 1e-6 }),
      1000,
    );
    expect(next.gainDb).toBe(AUTO_MAKEUP_CONFIG.maxGainDb);
  });

  it('compressor 出力が入力より 40 dB 高い状態が続くと、下限に収束する', () => {
    const next = runSteps(
      INITIAL_AUTO_MAKEUP_STATE,
      createMeasurement({ compressedMeanSquare: 100 }),
      1000,
    );
    expect(next.gainDb).toBe(AUTO_MAKEUP_CONFIG.minGainDb);
  });

  it('上限に張り付いた後に残差 0 dB を与えると、すぐに上限から下がり始める', () => {
    const saturated = runSteps(
      INITIAL_AUTO_MAKEUP_STATE,
      createMeasurement({ compressedMeanSquare: 1e-6 }),
      1000,
    );
    expect(saturated.gainDb).toBe(AUTO_MAKEUP_CONFIG.maxGainDb);

    // 入力と compressor 出力が等しいので、残差は 0 dB
    const next = stepAutoMakeup(saturated, createMeasurement({ compressedMeanSquare: 0.01 }));
    expect(next.gainDb).toBeLessThan(AUTO_MAKEUP_CONFIG.maxGainDb);
  });

  it('compressor 出力の平均二乗が 0 ならゲインを更新しない', () => {
    const state: AutoMakeupState = { gainDb: 3 };
    const next = stepAutoMakeup(state, createMeasurement({ compressedMeanSquare: 0 }));
    expect(next).toEqual(state);
  });

  it('引数の state と measurement を変更せず、新しい state を返す', () => {
    const state: AutoMakeupState = { gainDb: 1 };
    const measurement = createMeasurement();
    const stateBefore = { ...state };
    const measurementBefore = { ...measurement };

    const next = stepAutoMakeup(state, measurement);

    expect(state).toEqual(stateBefore);
    expect(measurement).toEqual(measurementBefore);
    expect(next).not.toBe(state);
  });
});

describe('settledAutoMakeupState', () => {
  it('圧縮前と圧縮後の音量の差を、下限と上限の範囲でゲインにする', () => {
    expect(settledAutoMakeupState(5)).toEqual({ gainDb: 5 });
    expect(settledAutoMakeupState(20).gainDb).toBe(AUTO_MAKEUP_CONFIG.maxGainDb);
    expect(settledAutoMakeupState(-20).gainDb).toBe(AUTO_MAKEUP_CONFIG.minGainDb);
  });
});

describe('shiftAutoMakeupForCurveChange', () => {
  it('圧縮後の音量が下がる分だけゲインを上げ、上がる分だけ下げる', () => {
    expect(shiftAutoMakeupForCurveChange({ gainDb: 2 }, -5, 2)).toEqual({ gainDb: 7 });
    expect(shiftAutoMakeupForCurveChange({ gainDb: 7 }, 5, 7)).toEqual({ gainDb: 2 });
  });

  it('下限と上限を超えない', () => {
    const { minGainDb, maxGainDb } = AUTO_MAKEUP_CONFIG;
    expect(shiftAutoMakeupForCurveChange({ gainDb: 8 }, -20, 8).gainDb).toBe(maxGainDb);
    expect(shiftAutoMakeupForCurveChange({ gainDb: 0 }, 20, 0).gainDb).toBe(minGainDb);
  });

  it('収束する途中の値からは、新しいカーブで収束する値を通り過ぎない', () => {
    // 10 dB に収束する途中の 3 dB から、圧縮をやめる (収束する値は 0 dB)
    expect(shiftAutoMakeupForCurveChange({ gainDb: 3 }, 10, 10)).toEqual({ gainDb: 0 });
    // 圧縮を半分にする (収束する値は 5 dB)。今の値の方が小さいので動かさない
    expect(shiftAutoMakeupForCurveChange({ gainDb: 3 }, 5, 10)).toEqual({ gainDb: 3 });
    // 0 dB に収束する途中の 6 dB から、圧縮を強める (収束する値は 4 dB)。今の値の方が大きいので動かさない
    expect(shiftAutoMakeupForCurveChange({ gainDb: 6 }, -4, 0)).toEqual({ gainDb: 6 });
  });

  it('ゲインが上限か下限で切られているときも、新しいカーブで収束する値になる', () => {
    const { minGainDb, maxGainDb } = AUTO_MAKEUP_CONFIG;
    expect(shiftAutoMakeupForCurveChange({ gainDb: maxGainDb }, 15, 20)).toEqual({ gainDb: 5 });
    expect(shiftAutoMakeupForCurveChange({ gainDb: minGainDb }, -15, -20)).toEqual({ gainDb: -5 });
  });
});
