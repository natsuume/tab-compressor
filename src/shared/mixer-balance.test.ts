import { describe, expect, it } from 'vitest';
import {
  compensateLevelShift,
  computeChannelLinearGain,
  computeMultiTabAllocationTargetDb,
  INITIAL_TAB_LOUDNESS_STATE,
  isTabSounding,
  measureBalanceLevelDb,
  MIXER_CONFIG,
  compensateSettingChange,
  shiftLoudnessForCurveChange,
  stepAllocationGainDb,
  stepAutoBalanceGain,
  stepEffectiveOtherWeightSquare,
  stepTabLoudness,
  type AutoBalanceGainInput,
  type LevelsBeforeRise,
  type TabLoudnessMeasurement,
  type TabLoudnessState,
} from './mixer-balance';

// 処理ループの tick 間隔 (30 Hz) と同じ経過秒。
const TICK_SEC = 1 / 30;

// warm-up を過ぎた未計測の状態 (ON にしてから十分時間が経ち、まだ音が出ていないタブ)。
const WARMED_UP_INITIAL_STATE: TabLoudnessState = {
  ...INITIAL_TAB_LOUDNESS_STATE,
  elapsedSec: MIXER_CONFIG.warmupSec,
};

// 入力の音量を変えないテストで使う入力 RMS (dBFS)。
const INPUT_DB = -20;

// 計測済みで、速い平均と遅い平均が一致して落ち着いている (追従モードでも保留中でもない) 状態。
// 入力の音量の平均は INPUT_DB で落ち着いているものとする。
const settledState = (
  loudnessDb: number | null,
  overrides: Partial<TabLoudnessState> = {},
): TabLoudnessState => ({
  loudnessDb,
  fastLoudnessDb: loudnessDb,
  inputLoudnessDb: INPUT_DB,
  fastInputLoudnessDb: INPUT_DB,
  recentLoudnessDb: loudnessDb,
  recentInputLoudnessDb: INPUT_DB,
  catchUpDirection: null,
  dropPendingSec: 0,
  silentSec: 0,
  elapsedSec: 10,
  levelsBeforeRise: null,
  nextRiseIsReturn: false,
  sinceRiseSec: Number.POSITIVE_INFINITY,
  louderReturnSec: 0,
  revertToGainDb: null,
  ...overrides,
});

// 計測済みで落ち着いている状態。入力の音量とバランス基準の音量はどちらも levelDb とする。
const settledAt = (levelDb: number): TabLoudnessState =>
  settledState(levelDb, {
    inputLoudnessDb: levelDb,
    fastInputLoudnessDb: levelDb,
    recentInputLoudnessDb: levelDb,
  });

// 小さくなる向きの追従モードを始めるまでの保留の秒数。
const HOLD_SEC = MIXER_CONFIG.catchUpDropHoldSec;

// 大きくなる向きの追従モードに入る直前の値を覚えておく秒数。
const MEMORY_SEC = MIXER_CONFIG.levelsBeforeRiseMemorySec;

// 音量 levelDb (入力とバランス基準の音量が同じ) のブロックを tick 間隔で seconds 秒与えた後の状態を返す。
const feedLevel = (
  initial: TabLoudnessState,
  levelDb: number,
  seconds: number,
): TabLoudnessState => {
  let state = initial;
  for (let tick = 0; tick < Math.round(seconds / TICK_SEC); tick += 1) {
    state = stepTabLoudness(state, { inputDb: levelDb, balanceLevelDb: levelDb, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
  }
  return state;
};

// 音量 balanceLevelDb (入力は INPUT_DB のまま) のブロックを tick 間隔で与え続け、遅い平均が
// balanceLevelDb の toleranceDb 以内に入るまでの秒数を返す。maxSec までに入らなければ Infinity。
const secondsUntilSettled = (
  initial: TabLoudnessState,
  balanceLevelDb: number,
  toleranceDb: number,
  maxSec: number,
): number => {
  let state = initial;
  for (let tick = 1; tick * TICK_SEC <= maxSec; tick += 1) {
    state = stepTabLoudness(state, { inputDb: INPUT_DB, balanceLevelDb, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
    if (state.loudnessDb !== null && Math.abs(state.loudnessDb - balanceLevelDb) < toleranceDb) {
      return tick * TICK_SEC;
    }
  }
  return Number.POSITIVE_INFINITY;
};

describe('stepTabLoudness', () => {
  it('warm-up を過ぎた未計測の状態にゲート以上のブロックを与えると、4 つの平均をその音量で始め、無音の経過秒を 0 にする', () => {
    const next = stepTabLoudness(WARMED_UP_INITIAL_STATE, {
      inputDb: -20,
      balanceLevelDb: -24,
      dtSec: 0.1,
      autoBalanceGainDb: 0,
    });
    expect(next.loudnessDb).toBe(-24);
    expect(next.fastLoudnessDb).toBe(-24);
    expect(next.inputLoudnessDb).toBe(-20);
    expect(next.fastInputLoudnessDb).toBe(-20);
    expect(next.catchUpDirection).toBeNull();
    expect(next.dropPendingSec).toBe(0);
    expect(next.silentSec).toBe(0);
    expect(next.elapsedSec).toBeCloseTo(MIXER_CONFIG.warmupSec + 0.1);
  });

  it('初期化から warm-up (0.06 秒) 未満のブロックは、ゲート以上でも平均に使わない', () => {
    const next = stepTabLoudness(INITIAL_TAB_LOUDNESS_STATE, {
      inputDb: -20,
      balanceLevelDb: -90,
      dtSec: 0.04,
      autoBalanceGainDb: 0,
    });
    expect(next.loudnessDb).toBeNull();
    expect(next.fastLoudnessDb).toBeNull();
    expect(next.silentSec).toBe(Number.POSITIVE_INFINITY);
    expect(next.elapsedSec).toBeCloseTo(0.04);
  });

  it('warm-up を過ぎた最初のブロックから平均に使う', () => {
    const afterWarmup = stepTabLoudness(
      { ...INITIAL_TAB_LOUDNESS_STATE, elapsedSec: 0.05 },
      { inputDb: -20, balanceLevelDb: -24, dtSec: 0.02, autoBalanceGainDb: 0 },
    );
    expect(afterWarmup.loudnessDb).toBe(-24);
  });

  it('入力がゲート未満なら、無音が保持時間 (3 秒) 以内の間は 2 つの平均と追従モードを据え置き、無音の経過秒が dtSec だけ増える', () => {
    const state = settledState(-24, { fastLoudnessDb: -18, catchUpDirection: 'rising', silentSec: 1 });
    const next = stepTabLoudness(state, { inputDb: -60, balanceLevelDb: -70, dtSec: 0.1, autoBalanceGainDb: 0 });
    expect(next.loudnessDb).toBe(-24);
    expect(next.fastLoudnessDb).toBe(-18);
    expect(next.catchUpDirection).toBe('rising');
    expect(next.silentSec).toBeCloseTo(1.1);
  });

  it('無音の経過秒は、渡されていれば dtSec ではなく silenceDtSec で数える', () => {
    // タイマーが間引かれ、平均に使う経過秒は 0.5 秒に抑えられているが、無音の経過秒には 1.5 秒を足す
    const state = settledState(-24, { silentSec: 2 });
    const next = stepTabLoudness(state, {
      inputDb: -60,
      balanceLevelDb: null,
      dtSec: 0.5,
      silenceDtSec: 1.5,
      autoBalanceGainDb: 0,
    });
    expect(next.silentSec).toBeCloseTo(3.5);
    expect(isTabSounding(next)).toBe(false);
    expect(next.elapsedSec).toBeCloseTo(10.5);
  });

  it('無音が保持時間 (3 秒) を超えたら、追従モードと保留をやめ、速い平均と直近の音量を遅い平均の値に戻す (遅い平均は据え置く)', () => {
    const rising = settledState(-24, {
      fastLoudnessDb: -18,
      fastInputLoudnessDb: -14,
      recentLoudnessDb: -17,
      recentInputLoudnessDb: -13,
      catchUpDirection: 'rising',
      silentSec: 2.95,
    });
    const afterRising = stepTabLoudness(rising, { inputDb: -60, balanceLevelDb: -70, dtSec: 0.1, autoBalanceGainDb: 0 });
    expect(afterRising.catchUpDirection).toBeNull();
    expect(afterRising.loudnessDb).toBe(-24);
    expect(afterRising.inputLoudnessDb).toBe(INPUT_DB);
    expect(afterRising.fastLoudnessDb).toBe(-24);
    expect(afterRising.fastInputLoudnessDb).toBe(INPUT_DB);
    expect(afterRising.recentLoudnessDb).toBe(-24);
    expect(afterRising.recentInputLoudnessDb).toBe(INPUT_DB);

    const holding = settledState(-20, { fastLoudnessDb: -27, dropPendingSec: 2, silentSec: 2.95 });
    const afterHolding = stepTabLoudness(holding, { inputDb: -60, balanceLevelDb: -70, dtSec: 0.1, autoBalanceGainDb: 0 });
    expect(afterHolding.dropPendingSec).toBe(0);
    expect(afterHolding.loudnessDb).toBe(-20);
    expect(afterHolding.fastLoudnessDb).toBe(-20);
  });

  it('大きい場面で一時停止してから元の音量で再開しても、追従モードに入らず、遅い平均は元の音量のまま', () => {
    let state = settledState(-20);
    // 0.1 秒間 30 dB 大きくなる (大きくなる向きの追従モードに入り、速い平均が遅い平均より 5 dB を超えて上にある)
    for (let tick = 0; tick < 3; tick += 1) {
      state = stepTabLoudness(state, { inputDb: 10, balanceLevelDb: 10, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
    }
    expect(state.catchUpDirection).toBe('rising');
    const loudnessAtPause = state.loudnessDb ?? Number.NaN;
    expect((state.fastLoudnessDb ?? Number.NaN) - loudnessAtPause).toBeGreaterThan(5);
    // 4 秒間一時停止する (入力がゲート未満)
    for (let tick = 0; tick < 120; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -80, balanceLevelDb: -90, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
    }
    // 一時停止の前の遅い平均と同じ音量で再開する
    for (let tick = 0; tick < 60; tick += 1) {
      state = stepTabLoudness(state, {
        inputDb: loudnessAtPause,
        balanceLevelDb: loudnessAtPause,
        dtSec: TICK_SEC,
        autoBalanceGainDb: 0,
      });
      expect(state.catchUpDirection).toBeNull();
      expect(state.loudnessDb ?? Number.NaN).toBeLessThan(loudnessAtPause + 0.5);
    }
  });

  it('バランス基準の音量が計測できない (null) ブロックでは、2 つの平均・追従モード・無音の経過秒を据え置く', () => {
    const state = settledState(-24, { fastLoudnessDb: -18, catchUpDirection: 'rising', silentSec: 1 });
    const next = stepTabLoudness(state, { inputDb: -20, balanceLevelDb: null, dtSec: 0.1, autoBalanceGainDb: 0 });
    expect(next.loudnessDb).toBe(-24);
    expect(next.fastLoudnessDb).toBe(-18);
    expect(next.catchUpDirection).toBe('rising');
    expect(next.silentSec).toBe(1);
    expect(next.elapsedSec).toBeCloseTo(10.1);
  });

  it('速い平均と遅い平均の差が追従開始の閾値 (5 dB) 以下なら、遅い平均は遅い時定数 (5 秒) で進む', () => {
    const next = stepTabLoudness(settledState(-24), {
      inputDb: -20,
      balanceLevelDb: -21,
      dtSec: MIXER_CONFIG.loudnessTimeConstantSec,
      autoBalanceGainDb: 0,
    });
    // 速い平均: -24 + 3 × (1 - e^(-5 / 0.3)) ≈ -21.00 → 遅い平均 (-24) との差は約 3 dB
    expect(next.fastLoudnessDb).toBeCloseTo(-21, 3);
    expect(next.catchUpDirection).toBeNull();
    // 遅い平均: -24 + 3 × (1 - e^-1) ≈ -22.10
    expect(next.loudnessDb).toBeCloseTo(-22.1, 2);
    expect(next.silentSec).toBe(0);
  });

  it('速い平均と遅い平均の差が追従開始の閾値 (5 dB) を超えたら追従モードになり、遅い平均は速い平均に向けて追従の時定数で進む', () => {
    const next = stepTabLoudness(settledState(-30), {
      inputDb: -20,
      balanceLevelDb: -20,
      dtSec: MIXER_CONFIG.fastLoudnessTimeConstantSec,
      autoBalanceGainDb: 0,
    });
    // 速い平均: -30 + 10 × (1 - e^-1) ≈ -23.68 → 遅い平均 (-30) との差は約 6.3 dB
    expect(next.fastLoudnessDb).toBeCloseTo(-23.68, 2);
    expect(next.catchUpDirection).toBe('rising');
    // 遅い平均: -30 + (-23.68 + 30) × (1 - e^(-0.2 / 0.12)) ≈ -24.87
    expect(next.loudnessDb).toBeCloseTo(-24.87, 2);
  });

  it('追従モード中は、遅い平均をブロックの音量ではなく速い平均に向けて更新する', () => {
    const state = settledState(-24, { fastLoudnessDb: -20, catchUpDirection: 'rising' });
    const next = stepTabLoudness(state, { inputDb: INPUT_DB, balanceLevelDb: -26, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
    const fastWeight = 1 - Math.exp(-TICK_SEC / MIXER_CONFIG.fastLoudnessTimeConstantSec);
    const catchUpWeight = 1 - Math.exp(-TICK_SEC / MIXER_CONFIG.catchUpTimeConstantSec);
    // 速い平均 (-20 → 約 -20.92) はまだ遅い平均より大きいので、rising の追従モードは続く
    const expectedFast = -20 + (-26 + 20) * fastWeight;
    expect(next.fastLoudnessDb).toBeCloseTo(expectedFast, 6);
    expect(next.catchUpDirection).toBe('rising');
    // 遅い平均は、ブロックの音量 (-26) ではなく速い平均に向けて進む (下がらない)
    expect(next.loudnessDb).toBeCloseTo(-24 + (expectedFast + 24) * catchUpWeight, 6);
  });

  it('追従モード中は、差が終了の閾値 (0.3 dB) 以上の間は追従モードを続ける', () => {
    const state = settledState(-22, { fastLoudnessDb: -20, catchUpDirection: 'rising' });
    const next = stepTabLoudness(state, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
    expect(next.catchUpDirection).toBe('rising');
    // -22 + 2 × (1 - e^(-(1/30) / 0.18)) ≈ -21.66
    expect(next.loudnessDb).toBeCloseTo(-21.66, 2);
  });

  it('追従モード中に差が終了の閾値 (0.3 dB) 未満に戻ったら、追従モードを終えて遅い時定数に戻る', () => {
    const state = settledState(-20.2, { fastLoudnessDb: -20, catchUpDirection: 'rising' });
    const next = stepTabLoudness(state, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
    expect(next.catchUpDirection).toBeNull();
    // 遅い時定数 (3 秒) で 1 tick 分進む
    const expected =
      -20.2 + 0.2 * (1 - Math.exp(-TICK_SEC / MIXER_CONFIG.loudnessTimeConstantSec));
    expect(next.loudnessDb).toBeCloseTo(expected, 6);
  });

  it('音量が 10 dB 大きくなったら、1.1 秒以内に遅い平均が 1 dB 以内まで追いつく', () => {
    expect(secondsUntilSettled(settledState(-30), -20, 1, 1.1)).toBeLessThanOrEqual(1.1);
  });

  it('音量が 10 dB 小さくなったときは、保留 (10 秒) の後に追従モードに入り、その 1.1 秒以内に遅い平均が 1 dB 以内まで追いつく', () => {
    expect(HOLD_SEC).toBe(10);
    expect(secondsUntilSettled(settledState(-20), -30, 1, HOLD_SEC)).toBe(Number.POSITIVE_INFINITY);
    expect(secondsUntilSettled(settledState(-20), -30, 1, HOLD_SEC + 1.1)).toBeLessThanOrEqual(
      HOLD_SEC + 1.1,
    );
  });

  it('tick が 1 秒おきに間引かれても、保留の秒数は実際の経過秒 (silenceDtSec) で数え、約 10 秒で追従モードに入る', () => {
    // 平均の更新に使う dtSec は 0.5 秒で打ち切られ、silenceDtSec には実際の経過秒 (1 秒) が渡る
    let state = settledState(-20);
    let fallingAtSec = Number.POSITIVE_INFINITY;
    for (let tick = 1; tick <= 40; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -40, balanceLevelDb: -40, dtSec: 0.5, silenceDtSec: 1, autoBalanceGainDb: 0 });
      if (state.catchUpDirection === 'falling') {
        fallingAtSec = tick;
        break;
      }
    }
    // 保留の秒数より早くは入らず (実際の時間で数えすぎない)、遅くとも 1 tick 後には入る
    expect(fallingAtSec).toBeGreaterThanOrEqual(HOLD_SEC);
    expect(fallingAtSec).toBeLessThanOrEqual(HOLD_SEC + 1);
  });

  it('BGM だけが鳴る 9 秒の静かな区間 (15 dB 小さい) では、遅い平均を下げない', () => {
    const quiet = feedLevel(settledState(-20), -35, 9);
    expect(quiet.catchUpDirection).toBeNull();
    expect(quiet.dropPendingSec).toBeGreaterThan(0);
    expect(quiet.loudnessDb ?? Number.NaN).toBeGreaterThan(-21);
    const resumed = feedLevel(quiet, -20, 2);
    expect(resumed.dropPendingSec).toBe(0);
    expect(resumed.loudnessDb ?? Number.NaN).toBeGreaterThan(-21);
  });

  it('音量が小さくなる方向の差が開いている間は保留し、遅い平均を更新しない', () => {
    let state = settledState(-20);
    // 速い平均が遅い平均より 5 dB を超えて下がるまで (約 0.35 秒) は、遅い時定数で少しだけ下がる
    for (let tick = 0; tick < 15; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -30, balanceLevelDb: -30, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
    }
    expect(state.dropPendingSec).toBeGreaterThan(0);
    const heldLoudnessDb = state.loudnessDb;
    // 保留中 (合計 2.5 秒まで) は追従モードに入らず、遅い平均も変わらない
    for (let tick = 15; tick < 75; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -30, balanceLevelDb: -30, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
      expect(state.catchUpDirection).toBeNull();
      expect(state.loudnessDb).toBe(heldLoudnessDb);
    }
    expect(heldLoudnessDb).toBeGreaterThan(-21);
  });

  it('保留中に元の音量へ戻ったら保留をやめ、遅い平均はほとんど下がらない (静かな区間の後に持ち上げすぎない)', () => {
    let state = settledState(-20);
    // 2 秒間 20 dB 静かになる
    for (let tick = 0; tick < 60; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -40, balanceLevelDb: -40, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
      expect(state.loudnessDb ?? Number.NaN).toBeGreaterThan(-22);
    }
    // 元の音量に戻る
    for (let tick = 0; tick < 60; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
      expect(state.loudnessDb ?? Number.NaN).toBeGreaterThan(-22);
    }
    expect(state.dropPendingSec).toBe(0);
    expect(state.catchUpDirection).toBeNull();
  });

  it('保留の秒数が保留の秒数の上限に届く直前に元の音量へ戻ったら、速い平均が戻りきる前に届いても追従モードに入らない', () => {
    let state = settledState(-20);
    // 上限より 0.1 秒短い間 20 dB 静かになる (保留は差が開いた約 0.35 秒後から数えるので、戻った時点では
    // 上限に届かない)
    for (let tick = 0; tick < Math.round((HOLD_SEC - 0.1) / TICK_SEC); tick += 1) {
      state = stepTabLoudness(state, { inputDb: -40, balanceLevelDb: -40, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
    }
    expect(state.dropPendingSec).toBeGreaterThan(0);
    expect(state.dropPendingSec).toBeLessThan(MIXER_CONFIG.catchUpDropHoldSec);
    // 元の音量に戻る。速い平均が戻りきるまでの間に保留の秒数は上限に届くが、ブロックの音量は戻っている
    for (let tick = 0; tick < 60; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
      expect(state.catchUpDirection).not.toBe('falling');
      expect(state.loudnessDb ?? Number.NaN).toBeGreaterThan(-22);
    }
    expect(state.dropPendingSec).toBe(0);
    expect(state.catchUpDirection).toBeNull();
  });

  it('保留の秒数が上限に届いても、直近の音量が戻っていれば追従モードに入らず、直近の音量も小さければ入る', () => {
    // 保留の秒数が上限の直前で、速い平均はまだ 10 dB 下にある状態
    const pendingOverrides = {
      fastLoudnessDb: -30,
      fastInputLoudnessDb: -30,
      dropPendingSec: MIXER_CONFIG.catchUpDropHoldSec - TICK_SEC / 2,
    };
    const recoveredState = settledState(-20, { ...pendingOverrides, recentLoudnessDb: -20, recentInputLoudnessDb: -20 });
    const recovered = stepTabLoudness(recoveredState, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
    expect(recovered.catchUpDirection).toBeNull();
    expect(recovered.dropPendingSec).toBeGreaterThan(0);
    expect(recovered.loudnessDb).toBe(-20);
    const quietState = settledState(-20, { ...pendingOverrides, recentLoudnessDb: -30, recentInputLoudnessDb: -30 });
    const quiet = stepTabLoudness(quietState, { inputDb: -30, balanceLevelDb: -30, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
    expect(quiet.catchUpDirection).toBe('falling');
    expect(quiet.dropPendingSec).toBe(0);
  });

  it('保留の秒数が上限に届く直前に戻った音量がブロックごとに揺らいでいても、小さいブロック 1 つでは追従モードに入らない', () => {
    let state = settledState(-20);
    // 上限より 0.1 秒短い間 20 dB 静かになる
    for (let tick = 0; tick < Math.round((HOLD_SEC - 0.1) / TICK_SEC); tick += 1) {
      state = stepTabLoudness(state, { inputDb: -40, balanceLevelDb: -40, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
    }
    // 元の音量に戻るが、ブロックの音量は 1 tick おきに +6 dB と -8 dB に揺らぐ (-8 dB のブロックは、
    // 遅い平均より開始の閾値 (5 dB) を超えて小さい)
    for (let tick = 0; tick < 60; tick += 1) {
      const levelDb = tick % 2 === 0 ? -14 : -28;
      state = stepTabLoudness(state, { inputDb: levelDb, balanceLevelDb: levelDb, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
      expect(state.catchUpDirection).not.toBe('falling');
      expect(state.loudnessDb ?? Number.NaN).toBeGreaterThan(-22);
    }
    expect(state.dropPendingSec).toBe(0);
  });

  it('追従モード中に差の符号が追従の向きと逆になったら、追従モードを終える', () => {
    // rising の追従で、遅い平均が速い平均を追い越した状態
    const state = settledState(-19.8, { fastLoudnessDb: -20, catchUpDirection: 'rising' });
    const next = stepTabLoudness(state, { inputDb: INPUT_DB, balanceLevelDb: -20, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
    expect(next.catchUpDirection).toBeNull();
    expect(next.dropPendingSec).toBe(0);
  });

  it('大きくなる向きの追従モード中に大きくなる前より静かな区間が来たら、遅い平均を大きくなる前の値までしか下げず、そこから保留する', () => {
    let state = settledAt(-30);
    // 10 dB 大きくなって追従モード (rising) に入る
    for (let tick = 0; tick < 15; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
    }
    expect(state.catchUpDirection).toBe('rising');
    const loudnessBeforeRise = state.levelsBeforeRise?.loudnessDb ?? Number.NaN;
    expect(loudnessBeforeRise).toBeGreaterThan(-31);
    // 追従モードの途中で 2 秒間、大きくなる前より 10 dB 静かになる
    for (let tick = 0; tick < 60; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -40, balanceLevelDb: -40, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
      expect(state.catchUpDirection).not.toBe('falling');
      // 戻した直後は、大きくなる前の値から小さくなり始めたときと同じく、速い平均が 5 dB を超えて下がるまで
      // 遅い時定数で少しだけ下がる
      expect(state.loudnessDb ?? Number.NaN).toBeGreaterThan(loudnessBeforeRise - 1);
    }
    expect(state.dropPendingSec).toBeGreaterThan(0);
  });

  it('入力の音量が 5 dB を超えて大きくなれば、バランス基準の音量の差が 5 dB 以下でも追従モードに入る', () => {
    // compressor で縮められ、バランス基準の音量は 4 dB しか上がらない
    const state = settledState(-24, { inputLoudnessDb: -30, fastInputLoudnessDb: -30 });
    const next = stepTabLoudness(state, {
      inputDb: -20,
      balanceLevelDb: -20,
      dtSec: MIXER_CONFIG.fastLoudnessTimeConstantSec,
      autoBalanceGainDb: 0,
    });
    // 入力の速い平均: -30 + 10 × (1 - e^-1) ≈ -23.68 → 入力の遅い平均 (-30) との差は約 6.3 dB
    expect(next.fastInputLoudnessDb).toBeCloseTo(-23.68, 2);
    expect(next.catchUpDirection).toBe('rising');
    // バランス基準の遅い平均は、速い平均 (-24 + 4 × (1 - e^-1) ≈ -21.47) に向けて追従の時定数で進む:
    // -24 + (-21.47 + 24) × (1 - e^(-0.2 / 0.12)) ≈ -21.95
    expect(next.fastLoudnessDb).toBeCloseTo(-21.47, 2);
    expect(next.loudnessDb).toBeCloseTo(-21.95, 2);
    // 入力の遅い平均も、速い平均 (-23.68) に向けて進む: -30 + 6.32 × (1 - e^(-0.2 / 0.12)) ≈ -24.87
    expect(next.inputLoudnessDb).toBeCloseTo(-24.87, 2);
  });

  it('音量が 20 dB 変わったときも、1.3 秒以内に遅い平均が 1 dB 以内まで追いつく (追いつく前に追従モードを抜けない)', () => {
    expect(secondsUntilSettled(settledState(-40), -20, 1, 1.3)).toBeLessThanOrEqual(1.3);
  });

  it('追従開始の閾値以下の変化 (4 dB) では追従モードにならず、遅い時定数のまま進む', () => {
    let state = settledState(-24);
    for (let tick = 0; tick < 60; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
      expect(state.catchUpDirection).toBeNull();
    }
    // 2 秒後の遅い平均: -24 + 4 × (1 - e^(-2 / 5)) ≈ -22.68
    expect(state.loudnessDb).toBeCloseTo(-22.68, 1);
  });

  it('引数の state と measurement を変更せず、ゲートの有無に関わらず新しい state を返す', () => {
    const state = settledState(-24, { silentSec: 1 });
    const sounding: TabLoudnessMeasurement = { inputDb: -20, balanceLevelDb: -14, dtSec: 0.1, autoBalanceGainDb: 0 };
    const silent: TabLoudnessMeasurement = { inputDb: -60, balanceLevelDb: -70, dtSec: 0.1, autoBalanceGainDb: 0 };
    const stateBefore = { ...state };
    const soundingBefore = { ...sounding };
    const silentBefore = { ...silent };

    const afterSounding = stepTabLoudness(state, sounding);
    const afterSilent = stepTabLoudness(state, silent);

    expect(state).toEqual(stateBefore);
    expect(sounding).toEqual(soundingBefore);
    expect(silent).toEqual(silentBefore);
    expect(afterSounding).not.toBe(state);
    expect(afterSilent).not.toBe(state);
  });
});

describe('stepTabLoudness: 大きくなる向きの追従モードに入る直前の値 (levelsBeforeRise)', () => {
  // 覚えた値の例 (覚えてから 3 秒、settledState(-30) の遅い平均の近く)
  const REMEMBERED: LevelsBeforeRise = {
    loudnessDb: -32,
    inputLoudnessDb: -22,
    autoBalanceGainDb: 8,
    elapsedSec: 3,
    raisedSec: 1,
    returnHoldSec: 0,
    sinceRevertSec: 0,
    awaitingRevert: true,
  };

  // 音量 levelDb (入力とバランス基準の音量が同じ) のブロックを、自動補正 gainDb のタブとして tick 間隔で
  // seconds 秒与える。onTick には tick ごとの状態を渡す。
  const feedWithGain = (
    initial: TabLoudnessState,
    levels: { inputDb: number; balanceLevelDb: number },
    seconds: number,
    gainDb: number,
    onTick: (state: TabLoudnessState) => void = () => undefined,
  ): TabLoudnessState => {
    let state = initial;
    for (let tick = 0; tick < Math.round(seconds / TICK_SEC); tick += 1) {
      state = stepTabLoudness(state, { ...levels, dtSec: TICK_SEC, autoBalanceGainDb: gainDb });
      onTick(state);
    }
    return state;
  };
  const level = (levelDb: number) => ({ inputDb: levelDb, balanceLevelDb: levelDb });

  it('覚えておく秒数は 10 秒', () => {
    expect(MEMORY_SEC).toBe(10);
  });

  it('大きくなる向きの追従モードに入った tick に、更新前の 2 つの遅い平均と、渡された自動補正を覚える', () => {
    const next = stepTabLoudness(settledState(-30), {
      inputDb: -20,
      balanceLevelDb: -20,
      dtSec: MIXER_CONFIG.fastLoudnessTimeConstantSec,
      autoBalanceGainDb: 6,
    });
    expect(next.catchUpDirection).toBe('rising');
    expect(next.levelsBeforeRise).toEqual({
      loudnessDb: -30,
      inputLoudnessDb: INPUT_DB,
      autoBalanceGainDb: 6,
      elapsedSec: 0,
      raisedSec: 0,
      returnHoldSec: 0,
      sinceRevertSec: 0,
      awaitingRevert: true,
    });
    expect(next.revertToGainDb).toBeNull();
    expect(next.sinceRiseSec).toBe(0);
  });

  it('nextRiseIsReturn が true なら、大きくなる向きの追従モードに入っても覚えず、nextRiseIsReturn を false、sinceRiseSec を 0 に戻す', () => {
    const next = stepTabLoudness(settledState(-30, { nextRiseIsReturn: true, sinceRiseSec: 100 }), {
      inputDb: -20,
      balanceLevelDb: -20,
      dtSec: MIXER_CONFIG.fastLoudnessTimeConstantSec,
      autoBalanceGainDb: 6,
    });
    expect(next.catchUpDirection).toBe('rising');
    expect(next.levelsBeforeRise).toBeNull();
    expect(next.nextRiseIsReturn).toBe(false);
    expect(next.sinceRiseSec).toBe(0);
  });

  it('小さくなる向きの追従モードに入った tick に、大きくなる向きの追従モードに入ってから 20 秒を超えていれば nextRiseIsReturn を true にする (20 秒以内なら変えない)', () => {
    // 保留の秒数が上限の直前で、速い平均と直近の音量が 10 dB 下にある状態
    const pending = (sinceRiseSec: number): TabLoudnessState =>
      settledState(-20, {
        fastLoudnessDb: -30,
        fastInputLoudnessDb: -30,
        recentLoudnessDb: -30,
        recentInputLoudnessDb: -30,
        dropPendingSec: MIXER_CONFIG.catchUpDropHoldSec - TICK_SEC / 2,
        sinceRiseSec,
      });
    const measurement = { inputDb: -30, balanceLevelDb: -30, dtSec: TICK_SEC, autoBalanceGainDb: 0 };
    const quieted = stepTabLoudness(pending(Number.POSITIVE_INFINITY), measurement);
    expect(quieted.catchUpDirection).toBe('falling');
    expect(quieted.nextRiseIsReturn).toBe(true);
    const limitSec = MIXER_CONFIG.catchUpDropHoldSec + MEMORY_SEC;
    expect(limitSec).toBe(20);
    const afterLoud = stepTabLoudness(pending(limitSec - 1), measurement);
    expect(afterLoud.catchUpDirection).toBe('falling');
    expect(afterLoud.nextRiseIsReturn).toBe(false);
    expect(afterLoud.sinceRiseSec).toBeCloseTo(limitSec - 1 + TICK_SEC);
  });

  it('追従モードに入らない tick では覚えない', () => {
    const next = stepTabLoudness(settledState(-24), {
      inputDb: -20,
      balanceLevelDb: -21,
      dtSec: TICK_SEC,
      autoBalanceGainDb: 6,
    });
    expect(next.levelsBeforeRise).toBeNull();
  });

  it('まだ戻していない値を覚えている間に大きくなる向きの追従モードに入っても、覚えた値を書き換えない', () => {
    const next = stepTabLoudness(settledState(-30, { levelsBeforeRise: REMEMBERED }), {
      inputDb: -20,
      balanceLevelDb: -20,
      dtSec: MIXER_CONFIG.fastLoudnessTimeConstantSec,
      autoBalanceGainDb: 6,
    });
    expect(next.catchUpDirection).toBe('rising');
    expect(next.levelsBeforeRise).toEqual({
      ...REMEMBERED,
      elapsedSec: REMEMBERED.elapsedSec + MIXER_CONFIG.fastLoudnessTimeConstantSec,
    });
  });

  it('戻し終えてから minRevertIntervalSec 以上経った後に大きくなる向きの追従モードに入ったら、経過秒は保ったまま、その直前の 2 つの遅い平均と補正で覚え直す', () => {
    const next = stepTabLoudness(
      settledState(-30, {
        levelsBeforeRise: {
          ...REMEMBERED,
          sinceRevertSec: MIXER_CONFIG.minRevertIntervalSec,
          awaitingRevert: false,
        },
      }),
      {
        inputDb: -20,
        balanceLevelDb: -20,
        dtSec: MIXER_CONFIG.fastLoudnessTimeConstantSec,
        autoBalanceGainDb: 6,
      },
    );
    expect(next.catchUpDirection).toBe('rising');
    expect(next.levelsBeforeRise).toEqual({
      loudnessDb: -30,
      inputLoudnessDb: INPUT_DB,
      autoBalanceGainDb: 6,
      elapsedSec: REMEMBERED.elapsedSec + MIXER_CONFIG.fastLoudnessTimeConstantSec,
      raisedSec: REMEMBERED.raisedSec,
      returnHoldSec: 0,
      sinceRevertSec: 0,
      awaitingRevert: true,
    });
  });

  it('戻し終えてから minRevertIntervalSec 未満の短い間隔で再び大きくなったら、覚えた値を捨てて louderReturnSec を設定し発振を止める', () => {
    const next = stepTabLoudness(
      settledState(-30, {
        levelsBeforeRise: {
          ...REMEMBERED,
          sinceRevertSec: 0.5,
          awaitingRevert: false,
        },
      }),
      {
        inputDb: -20,
        balanceLevelDb: -20,
        dtSec: MIXER_CONFIG.fastLoudnessTimeConstantSec,
        autoBalanceGainDb: 6,
      },
    );
    expect(next.catchUpDirection).toBe('rising');
    expect(next.levelsBeforeRise).toBeNull();
    expect(next.louderReturnSec).toBe(MEMORY_SEC);
  });

  it('覚えてからの経過秒は、音が出ている tick でも出ていない tick でも silenceDtSec で数える', () => {
    const measurement = { dtSec: 0.5, silenceDtSec: 1, autoBalanceGainDb: 6 };
    const state = settledState(-30, { levelsBeforeRise: REMEMBERED });
    const sounding = stepTabLoudness(state, { ...measurement, inputDb: INPUT_DB, balanceLevelDb: -30 });
    expect(sounding.levelsBeforeRise?.elapsedSec).toBeCloseTo(REMEMBERED.elapsedSec + 1);
    const silent = stepTabLoudness(state, { ...measurement, inputDb: -60, balanceLevelDb: null });
    expect(silent.levelsBeforeRise?.elapsedSec).toBeCloseTo(REMEMBERED.elapsedSec + 1);
  });

  it('大きくなる向きの追従モードに入ってからの秒数 (sinceRiseSec) も silenceDtSec で数える', () => {
    const measurement = { dtSec: 0.5, silenceDtSec: 1, autoBalanceGainDb: 6 };
    const state = settledState(-30, { sinceRiseSec: 5 });
    expect(stepTabLoudness(state, { ...measurement, inputDb: INPUT_DB, balanceLevelDb: -30 }).sinceRiseSec)
      .toBeCloseTo(6);
    expect(stepTabLoudness(state, { ...measurement, inputDb: -60, balanceLevelDb: null }).sinceRiseSec)
      .toBeCloseTo(6);
  });

  it('覚えてからの経過秒が levelsBeforeRiseMemorySec を超えたとき、音量が覚えた値の近くにあれば捨てる (ちょうどなら残す)', () => {
    const measurement = { inputDb: INPUT_DB, balanceLevelDb: -30, dtSec: 0.5, silenceDtSec: 1, autoBalanceGainDb: 6 };
    const atLimit = stepTabLoudness(
      settledState(-30, { levelsBeforeRise: { ...REMEMBERED, elapsedSec: MEMORY_SEC - 1 } }),
      measurement,
    );
    expect(atLimit.levelsBeforeRise?.elapsedSec).toBe(MEMORY_SEC);
    const expired = stepTabLoudness(atLimit, measurement);
    expect(expired.levelsBeforeRise).toBeNull();
  });

  it('更新前の速い平均か遅い平均が覚えた値 + 5 dB より大きければ、raisedSec にも silenceDtSec を足す', () => {
    const measurement = { inputDb: INPUT_DB, dtSec: 0.5, silenceDtSec: 1, autoBalanceGainDb: 0 };
    // バランス基準の遅い平均 (-20) が覚えた値 (-32) + 5 dB より大きい
    const raised = stepTabLoudness(
      settledState(-20, { levelsBeforeRise: REMEMBERED }),
      { ...measurement, balanceLevelDb: -20 },
    );
    expect(raised.levelsBeforeRise?.raisedSec).toBeCloseTo(REMEMBERED.raisedSec + 1);
    const near = stepTabLoudness(
      settledState(-30, { levelsBeforeRise: REMEMBERED }),
      { ...measurement, balanceLevelDb: -30 },
    );
    expect(near.levelsBeforeRise?.raisedSec).toBe(REMEMBERED.raisedSec);
  });

  it('levelsBeforeRiseMemorySec を過ぎて捨てるとき、大きく鳴っていた時間の方が長く、遅い平均が覚えた値の近くにあれば、louderReturnSec を levelsBeforeRiseMemorySec にする', () => {
    // 戻した直後 (遅い平均は覚えた値) で、大きく鳴っていた時間 (8 秒) が経過秒の半分を超えている
    const reverted = settledState(-32, {
      inputLoudnessDb: -22,
      fastInputLoudnessDb: -22,
      recentInputLoudnessDb: -22,
      levelsBeforeRise: { ...REMEMBERED, elapsedSec: MEMORY_SEC, raisedSec: 8, awaitingRevert: false },
    });
    const measurement = { inputDb: -22, balanceLevelDb: -32, dtSec: TICK_SEC, autoBalanceGainDb: 0 };
    const next = stepTabLoudness(reverted, measurement);
    expect(next.levelsBeforeRise).toBeNull();
    expect(next.louderReturnSec).toBe(MEMORY_SEC);
    expect(next.nextRiseIsReturn).toBe(false);
    // 覚えた値の近くで鳴っていた時間の方が長ければ (悲鳴が続く場合など)、捨てても true にしない
    const screams = stepTabLoudness(
      { ...reverted, levelsBeforeRise: { ...REMEMBERED, elapsedSec: MEMORY_SEC, raisedSec: 3, awaitingRevert: false } },
      measurement,
    );
    expect(screams.levelsBeforeRise).toBeNull();
    expect(screams.louderReturnSec).toBe(0);
    // まだ戻していない覚えた値を捨てたときは true にしない
    const notReverted = stepTabLoudness(
      { ...reverted, levelsBeforeRise: { ...REMEMBERED, elapsedSec: MEMORY_SEC, raisedSec: 8, awaitingRevert: true } },
      measurement,
    );
    expect(notReverted.levelsBeforeRise).toBeNull();
    expect(notReverted.louderReturnSec).toBe(0);
    // 遅い平均が大きい音量に付いていった後 (大きい音が 10 秒を超えて続いた場合) は true にしない
    const louder = stepTabLoudness(
      settledState(-20, { levelsBeforeRise: { ...REMEMBERED, elapsedSec: MEMORY_SEC, raisedSec: 9 } }),
      { inputDb: INPUT_DB, balanceLevelDb: -20, dtSec: TICK_SEC, autoBalanceGainDb: 0 },
    );
    expect(louder.levelsBeforeRise).toBeNull();
    expect(louder.louderReturnSec).toBe(0);
  });

  it('louderReturnSec は silenceDtSec だけ減らし、0 より大きい間は大きくなる向きの追従モードに入っても覚えず、入ったら 0 に戻す', () => {
    const measurement = { dtSec: 0.5, silenceDtSec: 1, autoBalanceGainDb: 6 };
    const waiting = stepTabLoudness(settledState(-30, { louderReturnSec: 5 }), {
      ...measurement,
      inputDb: INPUT_DB,
      balanceLevelDb: -30,
    });
    expect(waiting.louderReturnSec).toBeCloseTo(4);
    const rising = stepTabLoudness(settledState(-30, { louderReturnSec: 5 }), {
      inputDb: -20,
      balanceLevelDb: -20,
      dtSec: MIXER_CONFIG.fastLoudnessTimeConstantSec,
      autoBalanceGainDb: 6,
    });
    expect(rising.catchUpDirection).toBe('rising');
    expect(rising.levelsBeforeRise).toBeNull();
    expect(rising.louderReturnSec).toBe(0);
  });

  it('levelsBeforeRiseMemorySec を過ぎても、大きな音の途中で、覚えた値の近くで鳴っていた時間の方が長ければ捨てない', () => {
    const measurement = { inputDb: INPUT_DB, balanceLevelDb: -20, dtSec: 0.5, silenceDtSec: 1, autoBalanceGainDb: 0 };
    const kept = stepTabLoudness(
      settledState(-20, { levelsBeforeRise: { ...REMEMBERED, elapsedSec: MEMORY_SEC, raisedSec: 2 } }),
      measurement,
    );
    expect(kept.levelsBeforeRise).toEqual({ ...REMEMBERED, elapsedSec: MEMORY_SEC + 1, raisedSec: 3 });
    // 大きく鳴っていた時間 (6.5 秒) が経過秒 (11 秒) の半分を超えたら捨てる
    const dropped = stepTabLoudness(
      settledState(-20, { levelsBeforeRise: { ...REMEMBERED, elapsedSec: MEMORY_SEC, raisedSec: 5.5 } }),
      measurement,
    );
    expect(dropped.levelsBeforeRise).toBeNull();
  });

  it('無音が保持時間 (3 秒) を超えたら、覚えた自動補正の正の分を 0 dB に戻し、負の補正は据え置く', () => {
    const silent = { inputDb: -60, balanceLevelDb: null, dtSec: 0.1, autoBalanceGainDb: 0 };
    const positive = stepTabLoudness(
      settledState(-30, { silentSec: 2.95, levelsBeforeRise: REMEMBERED }),
      silent,
    );
    expect(positive.levelsBeforeRise?.autoBalanceGainDb).toBe(0);
    expect(positive.levelsBeforeRise?.loudnessDb).toBe(REMEMBERED.loudnessDb);
    const negative = stepTabLoudness(
      settledState(-30, { silentSec: 2.95, levelsBeforeRise: { ...REMEMBERED, autoBalanceGainDb: -4 } }),
      silent,
    );
    expect(negative.levelsBeforeRise?.autoBalanceGainDb).toBe(-4);
    // 保持時間以内の無音では変えない
    const short = stepTabLoudness(settledState(-30, { silentSec: 1, levelsBeforeRise: REMEMBERED }), silent);
    expect(short.levelsBeforeRise?.autoBalanceGainDb).toBe(REMEMBERED.autoBalanceGainDb);
  });

  it('短い大きな音 (20 dB 大きい 1 秒) の後に元の音量へ戻ったら、遅い平均を大きくなる前の値に戻して保留せず、戻した tick にだけ覚えた自動補正を返す', () => {
    let maxLoudnessDb = Number.NEGATIVE_INFINITY;
    const loud = feedWithGain(settledAt(-30), level(-10), 1, 6, (state) => {
      maxLoudnessDb = Math.max(maxLoudnessDb, state.loudnessDb ?? Number.NaN);
    });
    // 大きな音の間は、遅い平均が大きな音に付いていく (自動補正をすぐに下げる)
    expect(maxLoudnessDb).toBeGreaterThan(-20);
    const remembered = loud.levelsBeforeRise;
    expect(remembered?.autoBalanceGainDb).toBe(6);
    const revertedGains: number[] = [];
    const resumed = feedWithGain(loud, level(-30), 2, -10, (state) => {
      if (state.revertToGainDb !== null) revertedGains.push(state.revertToGainDb);
      expect(state.catchUpDirection).not.toBe('falling');
    });
    expect(revertedGains).toEqual([6]);
    expect(resumed.loudnessDb ?? Number.NaN).toBeCloseTo(-30, 0);
    expect(resumed.inputLoudnessDb ?? Number.NaN).toBeCloseTo(-30, 0);
    expect(resumed.dropPendingSec).toBe(0);
    // 戻した後も、覚えた値は捨てない。次に大きくなる向きの追従モードに入るまでは戻さない
    expect(resumed.levelsBeforeRise?.loudnessDb).toBe(remembered?.loudnessDb);
    expect(resumed.levelsBeforeRise?.awaitingRevert).toBe(false);
  });

  it('戻した後は、遅い平均が覚えた値より大きくなっても、次に大きくなる向きの追従モードに入るまで戻さない', () => {
    // 戻した後 (awaitingRevert が false) に、遅い平均が覚えた値より 3 dB 大きく、速い平均は覚えた値と同じ
    const state = settledState(-29, {
      inputLoudnessDb: -19,
      fastLoudnessDb: -32,
      fastInputLoudnessDb: -22,
      levelsBeforeRise: { ...REMEMBERED, awaitingRevert: false },
    });
    const next = stepTabLoudness(state, { inputDb: -22, balanceLevelDb: -32, dtSec: TICK_SEC, autoBalanceGainDb: 0 });
    expect(next.revertToGainDb).toBeNull();
    const armed = stepTabLoudness(
      {
        ...state,
        levelsBeforeRise: { ...REMEMBERED, returnHoldSec: MIXER_CONFIG.revertHoldSec },
      },
      { inputDb: -22, balanceLevelDb: -32, dtSec: TICK_SEC, autoBalanceGainDb: 0 },
    );
    expect(armed.revertToGainDb).toBe(REMEMBERED.autoBalanceGainDb);
    expect(armed.loudnessDb).toBeLessThan(-31.9);
  });

  it('8 dB 大きくなったまま ±2 dB で揺らいでいる間は戻さない', () => {
    let state = settledAt(-30);
    for (let tick = 0; tick < Math.round(8 / TICK_SEC); tick += 1) {
      const levelDb = -22 + (tick % 10 < 5 ? 2 : -2);
      state = stepTabLoudness(state, { inputDb: levelDb, balanceLevelDb: levelDb, dtSec: TICK_SEC, autoBalanceGainDb: 6 });
      expect(state.revertToGainDb).toBeNull();
    }
    expect(state.levelsBeforeRise).not.toBeNull();
    expect(state.loudnessDb ?? Number.NaN).toBeGreaterThan(-23);
  });

  it('大きな音の後に、大きくなる前より 5 dB を超えて大きい音量に落ち着いたら戻さず、これまでどおり保留する', () => {
    // 3 秒続く大きな音で、遅い平均が大きな音の近くまで上がる
    const loud = feedWithGain(settledAt(-30), level(-10), 3, 6);
    expect(loud.loudnessDb ?? Number.NaN).toBeGreaterThan(-12);
    const settled = feedWithGain(loud, level(-20), 3, -10, (state) => {
      expect(state.revertToGainDb).toBeNull();
    });
    expect(settled.dropPendingSec).toBeGreaterThan(0);
    expect(settled.loudnessDb ?? Number.NaN).toBeGreaterThan(-15);
  });

  it('入力とバランス基準の音量のどちらかが、大きくなる前の値 + 5 dB を超えたままなら戻さない', () => {
    const loud = feedWithGain(settledAt(-30), level(-10), 3, 6);
    for (const levels of [
      { inputDb: -30, balanceLevelDb: -20 },
      { inputDb: -20, balanceLevelDb: -30 },
    ]) {
      const settled = feedWithGain(loud, levels, 3, -10, (state) => {
        expect(state.revertToGainDb).toBeNull();
      });
      expect(settled.dropPendingSec).toBeGreaterThan(0);
    }
  });

  it('大きくなってから levelsBeforeRiseMemorySec を過ぎた後に元の音量へ戻ったときは戻さず、これまでどおり保留する', () => {
    const loud = feedWithGain(settledAt(-30), level(-10), MEMORY_SEC + 1, 6);
    expect(loud.levelsBeforeRise).toBeNull();
    const resumed = feedWithGain(loud, level(-30), 3, -12, (state) => {
      expect(state.revertToGainDb).toBeNull();
    });
    expect(resumed.dropPendingSec).toBeGreaterThan(0);
    expect(resumed.loudnessDb ?? Number.NaN).toBeGreaterThan(-12);
  });
});

describe('isTabSounding', () => {
  it('音量が未計測なら、無音の経過秒に関わらず false', () => {
    expect(isTabSounding(settledState(null))).toBe(false);
  });

  it('音が出た直後 (経過秒 0) は true', () => {
    expect(isTabSounding(settledState(-20))).toBe(true);
  });

  it('無音の経過秒が保持時間 (3 秒) ちょうどまでは true', () => {
    expect(isTabSounding(settledState(-20, { silentSec: 3 }))).toBe(true);
  });

  it('無音の経過秒が保持時間 (3 秒) を超えると false', () => {
    expect(isTabSounding(settledState(-20, { silentSec: 3.1 }))).toBe(false);
  });
});

describe('stepAutoBalanceGain', () => {
  // 音が出ていて、音量が -20 dB で計測済みのタブ。目標の音量は -24 dB (目標の補正は -4 dB)。
  const soundingInput = (overrides: Partial<AutoBalanceGainInput> = {}): AutoBalanceGainInput => ({
    gainDb: 0,
    loudnessDb: -20,
    sounding: true,
    targetLevelDb: -24,
    dtSec: TICK_SEC,
    ...overrides,
  });
  const riseDbPerTick = MIXER_CONFIG.autoGainRiseDbPerSec * TICK_SEC;

  it('上げる速さの上限は 1 秒あたり 1 dB', () => {
    expect(MIXER_CONFIG.autoGainRiseDbPerSec).toBe(1);
  });

  it('下げる速さの上限は 1 秒あたり 3 dB', () => {
    expect(MIXER_CONFIG.autoGainFallDbPerSec).toBe(3);
  });

  it('目標の補正 (目標の音量 - 音量) が今の補正より小さければ、1 秒あたり上限の速さまでしか下げない', () => {
    // 目標の補正は -24 - (-20) = -4 dB
    expect(stepAutoBalanceGain(soundingInput({ gainDb: 3 }))).toBeCloseTo(3 - 3 * TICK_SEC, 9);
    expect(stepAutoBalanceGain(soundingInput({ gainDb: 3, dtSec: 1 }))).toBeCloseTo(0, 9);
  });

  it('下げる途中で目標の補正に届いたら、目標の補正で止める (追い越さない)', () => {
    expect(stepAutoBalanceGain(soundingInput({ gainDb: -3, dtSec: 1 }))).toBe(-4);
    expect(stepAutoBalanceGain(soundingInput({ gainDb: -4 }))).toBe(-4);
  });

  it('鳴り始めの音量合わせの間は、すぐに目標の補正まで下げる。上げる速さは変えない', () => {
    expect(stepAutoBalanceGain(soundingInput({ gainDb: 3, aligning: true }))).toBe(-4);
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: -30, aligning: true }))).toBeCloseTo(
      riseDbPerTick,
      9,
    );
  });

  it('目標の補正が今の補正より大きければ、1 秒あたり上限の速さまでしか上げない', () => {
    // 目標の補正は -24 - (-30) = +6 dB
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: -30 }))).toBeCloseTo(riseDbPerTick, 9);
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: -30, gainDb: 2, dtSec: 1 }))).toBeCloseTo(3, 9);
  });

  it('上げる途中で目標の補正に届いたら、目標の補正で止める (追い越さない)', () => {
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: -30, gainDb: 5.9, dtSec: 1 }))).toBe(6);
  });

  it('目標の補正は上限 (+6 dB)・下限 (-24 dB) に収める', () => {
    // 目標の補正は -24 - (-50) = +26 dB → +6 dB (過剰な増幅を防ぐ)
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: -50, gainDb: 5.9, dtSec: 1 })))
      .toBe(MIXER_CONFIG.maxAutoGainDb);
    // 目標の補正は -24 - 10 = -34 dB → -24 dB
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: 10 }))).toBe(MIXER_CONFIG.minAutoGainDb);
  });

  it('riseHeld が true なら、目標の補正が今の補正より大きくても上げない', () => {
    // 目標の補正は -24 - (-30) = +6 dB
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: -30, gainDb: -3, riseHeld: true }))).toBe(-3);
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: -30, gainDb: 0, riseHeld: true }))).toBe(0);
  });

  it('riseHeld が true でも、下げる向きにはすぐに目標の補正にする', () => {
    expect(stepAutoBalanceGain(soundingInput({ gainDb: 3, riseHeld: true }))).toBe(-4);
  });

  it('revertToGainDb があれば、上げる速さの上限を超えて、目標の補正と revertToGainDb の小さい方まですぐに上げる', () => {
    // 目標の補正は -24 - (-30) = +6 dB
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: -30, gainDb: -2, revertToGainDb: 4 }))).toBe(4);
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: -30, gainDb: -2, revertToGainDb: 9 }))).toBe(6);
  });

  it('revertToGainDb が今の補正より小さければ、上限の速さで上げる', () => {
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: -30, gainDb: 2, revertToGainDb: 1 })))
      .toBeCloseTo(2 + riseDbPerTick, 9);
  });

  it('riseHeld が true なら、revertToGainDb があっても上げない', () => {
    expect(
      stepAutoBalanceGain(soundingInput({ loudnessDb: -30, gainDb: -2, riseHeld: true, revertToGainDb: 4 })),
    ).toBe(-2);
  });

  it('revertToGainDb があっても、下げる向きにはすぐに目標の補正にし、音が出ていなければ正の補正を 0 dB に戻す', () => {
    expect(stepAutoBalanceGain(soundingInput({ gainDb: 3, revertToGainDb: 5 }))).toBe(-4);
    expect(stepAutoBalanceGain(soundingInput({ sounding: false, gainDb: 6, revertToGainDb: 8 }))).toBe(0);
  });

  it('音が出ていなければ、正の補正は 0 dB に戻し、負の補正は据え置く', () => {
    expect(stepAutoBalanceGain(soundingInput({ sounding: false, gainDb: 6 }))).toBe(0);
    expect(stepAutoBalanceGain(soundingInput({ sounding: false, gainDb: -5 }))).toBe(-5);
  });

  it('音量が未計測 (null) なら、正の補正は 0 dB に戻し、負の補正は据え置く', () => {
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: null, sounding: false, gainDb: 6 })))
      .toBe(0);
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: null, sounding: false, gainDb: -5 })))
      .toBe(-5);
  });

  it('引数の input を変更しない', () => {
    const input = soundingInput({ loudnessDb: -30 });
    const before = { ...input };
    stepAutoBalanceGain(input);
    expect(input).toEqual(before);
  });
});

// 1 タブ分の音量の計測状態と自動補正。
type MixerTab = { state: TabLoudnessState; gainDb: number };

// 処理ループ (runMixerTick) と同じ順で、音量の計測 (stepTabLoudness) と自動補正 (stepAutoBalanceGain) を
// 1 tick 分進める。levelDb は入力とバランス基準の音量に同じ値を使う。null は無音 (一時停止) で、入力を
// ゲート未満、バランス基準の音量を計測不能として渡す。
const stepMixerTab = (tab: MixerTab, levelDb: number | null, targetLevelDb: number): MixerTab => {
  const state = stepTabLoudness(tab.state, {
    inputDb: levelDb ?? MIXER_CONFIG.gateDb - 40,
    balanceLevelDb: levelDb,
    dtSec: TICK_SEC,
    autoBalanceGainDb: tab.gainDb,
  });
  const gainDb = stepAutoBalanceGain({
    gainDb: tab.gainDb,
    loudnessDb: state.loudnessDb,
    sounding: isTabSounding(state),
    targetLevelDb,
    dtSec: TICK_SEC,
    revertToGainDb: state.revertToGainDb,
  });
  return { state, gainDb };
};

// stepMixerTab を tick 間隔で進め、tick ごとの経過秒と自動補正を返す。levelAt は経過秒ごとの音量。
const simulateAutoBalance = (
  initial: MixerTab,
  targetLevelDb: number,
  levelAt: (sec: number) => number | null,
  totalSec: number,
): { sec: number; gainDb: number }[] => {
  let tab = initial;
  const trace: { sec: number; gainDb: number }[] = [];
  for (let tick = 1; tick * TICK_SEC <= totalSec + 1e-9; tick += 1) {
    const sec = tick * TICK_SEC;
    tab = stepMixerTab(tab, levelAt(sec), targetLevelDb);
    trace.push({ sec, gainDb: tab.gainDb });
  }
  return trace;
};

describe('自動補正の追従 (音量の計測と組み合わせた試算)', () => {
  it('音量が 10 dB 大きくなったら、1.1 秒以内に補正が -9 dB 以下まで下がる', () => {
    const trace = simulateAutoBalance({ state: settledAt(-20), gainDb: 0 }, -20, () => -10, 2);
    const reached = trace.find((point) => point.gainDb <= -9);
    expect(reached?.sec ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(1.1);
  });

  it('音量が 10 dB 小さくなったまま続くと、補正は上限の速さを超えずに上がり、最大ブースト上限 (+6 dB) で止まる', () => {
    const trace = simulateAutoBalance(
      { state: settledAt(-20), gainDb: 0 },
      -20,
      () => -30,
      MIXER_CONFIG.catchUpDropHoldSec + 8,
    );
    let previousDb = 0;
    for (const point of trace) {
      expect(point.gainDb - previousDb).toBeLessThanOrEqual(
        MIXER_CONFIG.autoGainRiseDbPerSec * TICK_SEC + 1e-9,
      );
      expect(point.gainDb).toBeLessThanOrEqual(MIXER_CONFIG.maxAutoGainDb);
      previousDb = point.gainDb;
    }
    expect(trace[trace.length - 1].gainDb).toBe(MIXER_CONFIG.maxAutoGainDb);
  });

  it('5 秒の静かな区間 (15 dB 小さい) の後に元の音量へ戻っても、補正は 3 dB を超えない', () => {
    // v0.3.0 の 2 タブの中央値への補正では、戻った時点で約 +7 dB になっていた
    const trace = simulateAutoBalance(
      { state: settledAt(-20), gainDb: 0 },
      -20,
      (sec) => (sec < 5 ? -35 : -20),
      10,
    );
    for (const point of trace) {
      expect(point.gainDb).toBeLessThanOrEqual(3);
    }
  });

  it('正の補正のまま一時停止すると、音が出ていないとみなした時点で 0 dB に戻し、大きい音で再開しても補正は 1 dB を超えない', () => {
    // 音量 -26 dB・目標の音量 -20 dB で +6 dB の補正が掛かっているタブを、4 秒間一時停止してから
    // 11 dB 大きい音 (-15 dB) で再開する
    const trace = simulateAutoBalance(
      { state: settledAt(-26), gainDb: 6 },
      -20,
      (sec) => (sec < 4 ? null : -15),
      7,
    );
    const duringPause = trace.find((point) => point.sec >= 3.5);
    expect(duringPause?.gainDb).toBe(0);
    for (const point of trace.filter((p) => p.sec >= 4)) {
      expect(point.gainDb).toBeLessThanOrEqual(1);
    }
  });

  it('正の補正のまま一時停止して同じ音量で再開すると、補正は 0 dB から上限の速さで上げ直す', () => {
    // 音量 -26 dB・目標の音量 -20 dB で +6 dB の補正が掛かっているタブを、4 秒間一時停止してから
    // 同じ音量で再開する。補正は 0 dB から 1 秒あたり 1 dB で上がり、約 6 秒で +6 dB に戻る
    const trace = simulateAutoBalance(
      { state: settledAt(-26), gainDb: 6 },
      -20,
      (sec) => (sec < 4 ? null : -26),
      12,
    );
    const afterResume = trace.filter((point) => point.sec >= 4);
    expect(afterResume[0].gainDb).toBeLessThanOrEqual(MIXER_CONFIG.autoGainRiseDbPerSec * TICK_SEC + 1e-9);
    const fiveSecondsLater = afterResume.find((point) => point.sec >= 9);
    expect(fiveSecondsLater?.gainDb).toBeCloseTo(5 * MIXER_CONFIG.autoGainRiseDbPerSec, 1);
    expect(trace[trace.length - 1].gainDb).toBe(6);
  });

  it('未計測の状態から小さい音が来ても、補正は 0 dB から上限の速さで上がる (目標の補正へ飛ばない)', () => {
    const warmedUp = { ...INITIAL_TAB_LOUDNESS_STATE, elapsedSec: MIXER_CONFIG.warmupSec };
    const trace = simulateAutoBalance({ state: warmedUp, gainDb: 0 }, -20, () => -40, 1);
    expect(trace[trace.length - 1].gainDb).toBeCloseTo(MIXER_CONFIG.autoGainRiseDbPerSec, 6);
  });

  it('未計測の状態から大きい音が来たら、最初のブロックで補正を下げる', () => {
    const warmedUp = { ...INITIAL_TAB_LOUDNESS_STATE, elapsedSec: MIXER_CONFIG.warmupSec };
    const trace = simulateAutoBalance({ state: warmedUp, gainDb: 0 }, -20, () => 10, 0.1);
    expect(trace[0].gainDb).toBe(MIXER_CONFIG.minAutoGainDb);
  });
});

describe('measureBalanceLevelDb', () => {
  it('静的補正後の compressor 出力の平均二乗を dBFS に変える', () => {
    expect(measureBalanceLevelDb(0.01)).toBeCloseTo(-20);
  });

  it('compressor 出力の平均二乗が 0 なら、計測できないものとして null を返す', () => {
    expect(measureBalanceLevelDb(0)).toBeNull();
  });
});

describe('compensateLevelShift', () => {
  it('揃える音量が変わる分だけ、自動補正を反対向きに動かす', () => {
    expect(compensateLevelShift(-4, 3, -4)).toBe(-7);
    expect(compensateLevelShift(-4, -3, -4)).toBe(-1);
  });

  it('自動補正の範囲を超えない', () => {
    expect(compensateLevelShift(4, -10, 4)).toBe(MIXER_CONFIG.maxAutoGainDb);
    expect(compensateLevelShift(-20, 10, -20)).toBe(MIXER_CONFIG.minAutoGainDb);
  });

  it('補正が上限で切られているときは、切られる前の必要な補正から動かす', () => {
    // 必要な補正 +10 dB に対して、上限の +6 dB で止まっている
    expect(compensateLevelShift(6, 8, 10)).toBe(2);
    expect(compensateLevelShift(6, 3, 10)).toBe(6);
    // 必要な補正 +4 dB に対して、音が出ていないタブの上限の 0 dB で止まっている
    expect(compensateLevelShift(0, 8, 4, 0)).toBe(-4);
    expect(compensateLevelShift(-4, -8, -4, 0)).toBe(0);
  });

  it('上げている途中の補正は、揃える音量が揺れて元に戻れば、元の値に戻る', () => {
    expect(compensateLevelShift(compensateLevelShift(1, 3, 10), -3, 7)).toBe(1);
  });
});

describe('compensateSettingChange', () => {
  it('補正が必要な値と同じなら、変化の分だけ反対向きに動かす', () => {
    expect(compensateSettingChange(-4, 5, -4)).toBe(-9);
    expect(compensateSettingChange(-4, -5, -4)).toBe(1);
  });

  it('必要な補正へ上がる途中なら、変えた後に必要な補正より下げず、今の補正より上げもしない', () => {
    expect(compensateSettingChange(1, 10, 6)).toBe(-4);
    expect(compensateSettingChange(1, 3, 6)).toBe(1);
  });

  it('下限と上限を超えない', () => {
    expect(compensateSettingChange(0, -5, 5, 0)).toBe(0);
    expect(compensateSettingChange(-20, 10, -20)).toBe(MIXER_CONFIG.minAutoGainDb);
  });
});

describe('shiftLoudnessForCurveChange', () => {
  // 入力の音量が大きいほど大きく下がるカーブの変更 (0 dB で -10 dB、-20 dB で 0 dB)
  const levelShiftAt = (inputDb: number): number => Math.min(0, -(inputDb + 20) / 2);

  it('それぞれの平均を、対応する入力の音量での変化の分だけずらし、保留の状態は変えない', () => {
    const state = settledState(-20, {
      inputLoudnessDb: -10,
      fastInputLoudnessDb: -20,
      recentInputLoudnessDb: 0,
      dropPendingSec: 2,
    });
    const shifted = shiftLoudnessForCurveChange(state, levelShiftAt, -24);
    expect(shifted).toEqual({ ...state, loudnessDb: -25, recentLoudnessDb: -30 });
  });

  it('未計測なら何も変えない', () => {
    expect(shiftLoudnessForCurveChange(WARMED_UP_INITIAL_STATE, levelShiftAt, -24)).toEqual(
      WARMED_UP_INITIAL_STATE,
    );
  });

  it('覚えた自動補正では、カーブによる変化のうち自動 Makeup が補わなかった分だけを打ち消す', () => {
    const levelsBeforeRise: LevelsBeforeRise = {
      loudnessDb: -20,
      inputLoudnessDb: -10,
      autoBalanceGainDb: -4,
      elapsedSec: 1,
      raisedSec: 1,
      returnHoldSec: 0,
      sinceRevertSec: 0,
      awaitingRevert: true,
    };
    const state = settledState(-20, { levelsBeforeRise });
    const shifted = shiftLoudnessForCurveChange(state, levelShiftAt, -24, 3);
    expect(shifted.levelsBeforeRise).toEqual({
      ...levelsBeforeRise,
      loudnessDb: -25,
      autoBalanceGainDb: -2,
    });
  });
});

describe('静かな区間の後の自動補正 (stepTabLoudness と stepAutoBalanceGain)', () => {
  // -30 dB で落ち着いたタブ (目標 -24 dB、補正 +6 dB) に、quietDb の区間を quietSec 秒与えた後、
  // 元の音量に 3 秒戻す。元の音量に戻ってからの補正の最大 (dB) を返す。
  const maxGainAfterResume = (quietDb: number, quietSec: number): number => {
    let tab: MixerTab = { state: settledAt(-30), gainDb: 6 };
    const step = (levelDb: number): void => {
      tab = stepMixerTab(tab, levelDb, -24);
    };
    for (let tick = 0; tick < Math.round(quietSec / TICK_SEC); tick += 1) step(quietDb);
    let maxGainDb = Number.NEGATIVE_INFINITY;
    for (let tick = 0; tick < Math.round(3 / TICK_SEC); tick += 1) {
      step(-30);
      maxGainDb = Math.max(maxGainDb, tab.gainDb);
    }
    return maxGainDb;
  };

  it('BGM だけが鳴る 9 秒の静かな区間 (15 dB 小さい) の後も、補正の上がりは 1 dB 未満に収まる', () => {
    // 小さくなったと判定するまでの約 0.1 秒は、遅い平均が通常の時定数でわずかに下がる
    expect(maxGainAfterResume(-45, 9)).toBeLessThan(7);
  });

  it('保留の秒数を超える 20 秒の静かな区間の後は、元の音量に戻った 1.2 秒後には補正が元の値の 1 dB 以内に戻る', () => {
    let tab: MixerTab = { state: settledAt(-24), gainDb: 0 };
    const step = (levelDb: number): void => {
      tab = stepMixerTab(tab, levelDb, -24);
    };
    for (let tick = 0; tick < Math.round(20 / TICK_SEC); tick += 1) step(-39);
    // 静かな区間の間は補正が上がっている (保留の後に遅い平均が下がり、+6 dB の上限まで上がる)
    expect(tab.gainDb).toBeGreaterThan(5);
    // 大きくなる向きの追従モードで遅い平均が戻るまでは、補正は静かな区間の間に上げた値に近いまま
    for (let tick = 0; tick < Math.round(0.15 / TICK_SEC); tick += 1) step(-24);
    expect(tab.gainDb).toBeGreaterThan(5);
    for (let tick = 0; tick < Math.round(1.05 / TICK_SEC); tick += 1) step(-24);
    // 大きすぎる側にも小さすぎる側にもずれず、元の補正 (0 dB) の 1 dB 以内に戻る
    expect(Math.abs(tab.gainDb)).toBeLessThan(1);
  });
});

describe('短い大きな音の後の自動補正 (stepTabLoudness と stepAutoBalanceGain)', () => {
  // -30 dB で落ち着いたタブ (目標 -24 dB、補正 +6 dB) に、loudSec 秒の大きな音 (loudDb) を与えてから
  // 元の音量に afterSec 秒戻す。大きな音の間の補正の最小と、元の音量に戻ってからの補正を返す。
  const runLoudBurst = (loudDb: number, loudSec: number, afterSec: number) => {
    const trace = simulateAutoBalance(
      { state: settledAt(-30), gainDb: 6 },
      -24,
      (sec) => (sec <= loudSec ? loudDb : -30),
      loudSec + afterSec,
    );
    const during = trace.filter((point) => point.sec <= loudSec);
    const after = trace.filter((point) => point.sec > loudSec);
    return { minGainDuringDb: Math.min(...during.map((point) => point.gainDb)), after };
  };

  // 元の音量に戻ってから、補正が元の値 (+6 dB) の 1 dB 以内に入ったまま出なくなるまでの秒数。
  const secondsUntilRecovered = (after: { sec: number; gainDb: number }[], loudSec: number): number => {
    const outside = after.filter((point) => Math.abs(point.gainDb - 6) >= 1);
    return outside.length === 0 ? 0 : outside[outside.length - 1].sec - loudSec;
  };

  it('1 秒の悲鳴 (20 dB 大きい) の間は補正を下げ、元の音量に戻ってから 0.8 秒以内に元の補正の 1 dB 以内に戻る', () => {
    const { minGainDuringDb, after } = runLoudBurst(-10, 1, 10);
    expect(minGainDuringDb).toBeLessThan(-6);
    expect(secondsUntilRecovered(after, 1)).toBeLessThanOrEqual(0.8);
  });

  it('0.5 秒の短い大きな音 (20 dB 大きい) でも、元の音量に戻ってから 0.8 秒以内に元の補正の 1 dB 以内に戻る', () => {
    const { minGainDuringDb, after } = runLoudBurst(-10, 0.5, 10);
    expect(minGainDuringDb).toBeLessThan(-3);
    expect(secondsUntilRecovered(after, 0.5)).toBeLessThanOrEqual(0.8);
  });

  it('4 秒続く大きい音 (15 dB 大きい) の後も、元の音量に戻ってから 0.8 秒以内に元の補正の 1 dB 以内に戻る', () => {
    const { minGainDuringDb, after } = runLoudBurst(-15, 4, 10);
    expect(minGainDuringDb).toBeLessThan(-6);
    expect(secondsUntilRecovered(after, 4)).toBeLessThanOrEqual(0.8);
  });

  it('6・9・10 秒おきに 1.5 秒の悲鳴が続いても、悲鳴の合間の後半では補正が元の値の 1 dB 以内にある', () => {
    // 9・10 秒おきでは、2 回目の悲鳴の途中で覚えてから levelsBeforeRiseMemorySec を過ぎる
    for (const periodSec of [6, 9, 10]) {
      const trace = simulateAutoBalance(
        { state: settledAt(-30), gainDb: 6 },
        -24,
        (sec) => (sec % periodSec < 1.5 ? -10 : -30),
        periodSec * 6,
      );
      // 悲鳴が終わってから 1.5 秒より後 (戻るまでの約 1 秒を除いた合間)
      const quietTail = trace.filter((point) => point.sec % periodSec >= 3);
      expect(quietTail.length).toBeGreaterThan(0);
      for (const point of quietTail) {
        expect(Math.abs(point.gainDb - 6)).toBeLessThan(1);
      }
    }
  });
});

describe('大きい音源が短い間だけ元の音量に戻ることを繰り返すときの自動補正 (stepTabLoudness と stepAutoBalanceGain)', () => {
  it('10 dB 大きい音源が 4〜12 秒ごとに 1〜2 秒だけ元の音量に戻っても、補正を戻すのは大きくなってから 12 秒以内だけ', () => {
    for (const [periodSec, dipSec] of [[4, 1], [6, 1.5], [10, 2], [12, 2]]) {
      let tab: MixerTab = { state: settledAt(-30), gainDb: 6 };
      const revertedAtSec: number[] = [];
      for (let tick = 1; tick * TICK_SEC <= 60; tick += 1) {
        const sec = tick * TICK_SEC;
        tab = stepMixerTab(tab, sec % periodSec >= periodSec - dipSec ? -30 : -20, -24);
        if (tab.state.revertToGainDb !== null) revertedAtSec.push(sec);
      }
      expect(revertedAtSec.length).toBeGreaterThan(0);
      expect(revertedAtSec.every((sec) => sec <= 12)).toBe(true);
    }
  });

  it('静かな BGM (-45 dBFS) の上で短い語間 (0.2 秒) を挟んで大きな話し声 (-16 dBFS、0.35 秒) が続くとき、語間ごとに補正を戻して急激に上下動しない', () => {
    let tab: MixerTab = { state: settledAt(-30), gainDb: 6 };
    let revertCount = 0;
    let previousGainDb = tab.gainDb;
    const steadyGains: number[] = [];
    for (let tick = 1; tick * TICK_SEC <= 20; tick += 1) {
      const sec = tick * TICK_SEC;
      const inWord = sec % 0.55 < 0.35;
      tab = stepMixerTab(tab, inWord ? -16 : -45, -24);
      if (tab.state.revertToGainDb !== null) revertCount += 1;
      // どの tick でも上げる速さの上限 (1 dB/秒) を超えて跳ね戻らない
      expect(tab.gainDb - previousGainDb).toBeLessThanOrEqual(
        MIXER_CONFIG.autoGainRiseDbPerSec * TICK_SEC + 1e-9,
      );
      previousGainDb = tab.gainDb;
      if (sec >= 12) steadyGains.push(tab.gainDb);
    }
    expect(revertCount).toBe(0);
    const minGain = Math.min(...steadyGains);
    const maxGain = Math.max(...steadyGains);
    expect(maxGain - minGain).toBeLessThan(0.8);
  });

  it('通常の抑揚がある話し声 (-21 dBFS 0.35 秒と -28 dBFS 0.5 秒の 7 dB 変動) で追従モードや復帰が誤作動して音量が揺れない', () => {
    let tab: MixerTab = { state: settledAt(-25.1), gainDb: 1.1 };
    let revertCount = 0;
    const steadyGains: number[] = [];
    for (let tick = 1; tick * TICK_SEC <= 15; tick += 1) {
      const sec = tick * TICK_SEC;
      const stressed = sec % 0.85 < 0.35;
      tab = stepMixerTab(tab, stressed ? -21 : -28, -24);
      if (tab.state.revertToGainDb !== null) revertCount += 1;
      expect(tab.state.catchUpDirection).toBeNull();
      if (sec >= 5) steadyGains.push(tab.gainDb);
    }
    expect(revertCount).toBe(0);
    const minGain = Math.min(...steadyGains);
    const maxGain = Math.max(...steadyGains);
    expect(maxGain - minGain).toBeLessThan(0.8);
  });

  it('大きい発話区間 (1.5 秒、-20 dBFS) と深い落ち込み (1 秒、-45 dBFS) を繰り返すときも、最初の 1 回を除いて補正を戻し続けず安定する', () => {
    let tab: MixerTab = { state: settledAt(-30), gainDb: 6 };
    const revertedAtSec: number[] = [];
    const lateGains: number[] = [];
    for (let tick = 1; tick * TICK_SEC <= 40; tick += 1) {
      const sec = tick * TICK_SEC;
      const inSpeech = sec % 2.5 < 1.5;
      tab = stepMixerTab(tab, inSpeech ? -20 : -45, -24);
      if (tab.state.revertToGainDb !== null) revertedAtSec.push(sec);
      if (sec >= 5) lateGains.push(tab.gainDb);
    }
    expect(revertedAtSec.length).toBeLessThanOrEqual(1);
    const minGain = Math.min(...lateGains);
    const maxGain = Math.max(...lateGains);
    expect(maxGain - minGain).toBeLessThan(1);
  });
});

describe('1 回だけの長めの大きな区間の後の自動補正 (stepTabLoudness と stepAutoBalanceGain)', () => {
  it('6 秒続いた大きな区間を戻した後、元の音量が 20 秒続いてから来た悲鳴も戻す', () => {
    const loudEndSec = 6;
    const screamSec = loudEndSec + 20;
    const trace = simulateAutoBalance(
      { state: settledAt(-30), gainDb: 6 },
      -24,
      (sec) => (sec <= loudEndSec || (sec > screamSec && sec <= screamSec + 1) ? -15 : -30),
      screamSec + 5,
    );
    const gainAt = (sec: number): number =>
      trace.find((point) => point.sec >= sec - 1e-9)?.gainDb ?? Number.NaN;
    // 大きな区間の後も、悲鳴の後も、1 秒ほどで元の補正の 1 dB 以内に戻る
    expect(Math.abs(gainAt(loudEndSec + 2) - 6)).toBeLessThan(1);
    expect(Math.abs(gainAt(screamSec + 2) - 6)).toBeLessThan(1);
  });
});

describe('音源が静かになった後の大きな音と自動補正 (stepTabLoudness と stepAutoBalanceGain)', () => {
  // -20 dB で落ち着いたタブ (目標 -24 dB、補正 -4 dB) から始める
  const SPEECH_TAB: MixerTab = { state: settledAt(-20), gainDb: -4 };

  it('BGM だけの区間 (15 dB 小さい) が 40 秒続いた後に BGM の方が長い短い発言が続いても、2 回目以降の発言の出だしで補正を BGM の区間の値に戻さない', () => {
    const bgmSec = 40;
    const periodSec = 6;
    const trace = simulateAutoBalance(SPEECH_TAB, -24, (sec) => {
      if (sec < bgmSec) return -35;
      return (sec - bgmSec) % periodSec < 1.5 ? -20 : -35;
    }, bgmSec + periodSec * 6);
    // BGM の区間の間に、補正は話し声の値 (-4 dB) より上がっている
    const bgmEndGainDb = trace.find((point) => point.sec >= bgmSec - TICK_SEC)?.gainDb ?? Number.NaN;
    expect(bgmEndGainDb).toBeGreaterThan(2);
    // 最初の発言で補正を下げた後は、BGM の区間の値に戻さない
    for (const point of trace.filter((p) => p.sec >= bgmSec + periodSec)) {
      expect(point.gainDb).toBeLessThan(bgmEndGainDb - 3);
    }
  });

  it('静かな音源 (12 dB 小さい) に変わった後の最初の悲鳴は戻さず、20 秒を超えて静かだった後の 2 回目の悲鳴からは戻す', () => {
    const firstScreamSec = 60;
    const secondScreamSec = 90;
    const trace = simulateAutoBalance(SPEECH_TAB, -24, (sec) => {
      const inFirst = sec > firstScreamSec && sec <= firstScreamSec + 1;
      const inSecond = sec > secondScreamSec && sec <= secondScreamSec + 1;
      return inFirst || inSecond ? -15 : -32;
    }, secondScreamSec + 5);
    const gainAt = (sec: number): number =>
      trace.find((point) => point.sec >= sec - 1e-9)?.gainDb ?? Number.NaN;
    // 最初の悲鳴の後は戻さないので、悲鳴の前の補正より 3 dB 以上低いまま保留する
    const beforeFirstDb = gainAt(firstScreamSec);
    expect(gainAt(firstScreamSec + 10)).toBeLessThan(beforeFirstDb - 3);
    // 2 回目の悲鳴の後は、1 秒以内に悲鳴の前の補正の 1 dB 以内に戻る
    const beforeSecondDb = gainAt(secondScreamSec);
    expect(Math.abs(gainAt(secondScreamSec + 2) - beforeSecondDb)).toBeLessThan(1);
  });
});

describe('stepAllocationGainDb', () => {
  it('配分を下げる向きには、1 秒あたり 2 dB までしか下げず、目標は追い越さない', () => {
    expect(stepAllocationGainDb(0, -3, 0.5)).toBeCloseTo(-1, 9);
    expect(stepAllocationGainDb(-2.5, -3, 0.5)).toBe(-3);
  });

  it('配分を上げる向きには、そのまま目標にする', () => {
    expect(stepAllocationGainDb(-3, -1, TICK_SEC)).toBe(-1);
  });
});

describe('computeMultiTabAllocationTargetDb / stepEffectiveOtherWeightSquare / computeChannelLinearGain', () => {
  it('単一タブ再生では既定の中央 (50%) で上限 (1.0) になり、25% に下げれば 0.5 に減衰し、100% に上げても上限 (1.0) を超えない', () => {
    expect(computeMultiTabAllocationTargetDb(1, 0)).toBe(0);
    expect(computeMultiTabAllocationTargetDb(0.5, 0)).toBe(0);
    expect(computeMultiTabAllocationTargetDb(2, 0)).toBe(0);

    expect(
      computeChannelLinearGain({
        ratioPercent: 50,
        autoBalance: true,
        autoBalanceGainDb: 0,
        allocationGainDb: 0,
        makeupGainDb: 0,
      }),
    ).toBeCloseTo(1, 6);
    expect(
      computeChannelLinearGain({
        ratioPercent: 25,
        autoBalance: true,
        autoBalanceGainDb: 0,
        allocationGainDb: 0,
        makeupGainDb: 0,
      }),
    ).toBeCloseTo(0.5, 6);
    expect(
      computeChannelLinearGain({
        ratioPercent: 100,
        autoBalance: true,
        autoBalanceGainDb: 0,
        allocationGainDb: 0,
        makeupGainDb: 0,
      }),
    ).toBeCloseTo(1, 6);
  });

  it('2 タブが既定の中央 (50% 同士) で同時再生するときは各タブに -3.01 dB を配分し、合計パワーを 1.0 (上限) に収める', () => {
    const allocDb = computeMultiTabAllocationTargetDb(1, 1);
    expect(allocDb).toBeCloseTo(-10 * Math.log10(2), 6);
    const gain = computeChannelLinearGain({
      ratioPercent: 50,
      autoBalance: true,
      autoBalanceGainDb: 0,
      allocationGainDb: allocDb,
      makeupGainDb: 0,
    });
    expect(gain * gain + gain * gain).toBeCloseTo(1, 6);
  });

  it('他タブを既定 (50%) のまま特定のタブだけを 100% に上げると、そのタブが相対的に大きくなり 2:1 の振幅比で合計パワー 1.0 に正規化する', () => {
    // 100% (w = 2) と 50% (w = 1): otherSq はそれぞれ 1^2 = 1 と 2^2 = 4
    const allocRaised = computeMultiTabAllocationTargetDb(2, 1);
    const allocDefault = computeMultiTabAllocationTargetDb(1, 4);

    const gRaised = computeChannelLinearGain({
      ratioPercent: 100,
      autoBalance: true,
      autoBalanceGainDb: 0,
      allocationGainDb: allocRaised,
      makeupGainDb: 0,
    });
    const gDefault = computeChannelLinearGain({
      ratioPercent: 50,
      autoBalance: true,
      autoBalanceGainDb: 0,
      allocationGainDb: allocDefault,
      makeupGainDb: 0,
    });

    // 50% 同士のとき (1/sqrt(2) ≈ 0.707) より gRaised (2/sqrt(5) ≈ 0.894) が大きくなり、他タブを下げる操作が不要
    expect(gRaised).toBeGreaterThan(Math.SQRT1_2);
    expect(gDefault).toBeLessThan(Math.SQRT1_2);
    expect(gRaised / gDefault).toBeCloseTo(2, 6);
    expect(gRaised * gRaised + gDefault * gDefault).toBeCloseTo(1, 6);
  });

  it('比率 0% は自動追従の ON / OFF や補正値に関わらず完全ミュート (線形ゲイン 0) になる', () => {
    expect(
      computeChannelLinearGain({
        ratioPercent: 0,
        autoBalance: true,
        autoBalanceGainDb: 6,
        allocationGainDb: 0,
        makeupGainDb: 0,
      }),
    ).toBe(0);
    expect(
      computeChannelLinearGain({
        ratioPercent: 0,
        autoBalance: false,
        autoBalanceGainDb: 6,
        allocationGainDb: 0,
        makeupGainDb: 0,
      }),
    ).toBe(0);
  });

  it('自動追従 OFF のときも他タブとの比率配分は働き、単体自動補正 (autoBalanceGainDb) だけを無効にする', () => {
    const allocRaised = computeMultiTabAllocationTargetDb(2, 1);
    const allocDefault = computeMultiTabAllocationTargetDb(1, 4);
    const g1 = computeChannelLinearGain({
      ratioPercent: 100,
      autoBalance: false,
      autoBalanceGainDb: -8,
      allocationGainDb: allocRaised,
      makeupGainDb: 0,
    });
    const g2 = computeChannelLinearGain({
      ratioPercent: 50,
      autoBalance: false,
      autoBalanceGainDb: 5,
      allocationGainDb: allocDefault,
      makeupGainDb: 0,
    });
    expect(g1 / g2).toBeCloseTo(2, 6);
    expect(g1 * g1 + g2 * g2).toBeCloseTo(1, 6);
  });

  it('stepEffectiveOtherWeightSquare は他タブ発音・比率上昇に即座に追従し、他タブ停止・比率低下は時定数で滑らかに戻す', () => {
    expect(stepEffectiveOtherWeightSquare(0, 1, TICK_SEC)).toBe(1);
    expect(stepEffectiveOtherWeightSquare(1, 4, TICK_SEC)).toBe(4);
    const decayed = stepEffectiveOtherWeightSquare(1, 0, 0.6, 0.6);
    expect(decayed).toBeCloseTo(1 / Math.E, 5);
  });
});
