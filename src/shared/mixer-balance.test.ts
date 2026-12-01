import { describe, expect, it } from 'vitest';
import {
  computeMixerGainDb,
  estimateBalanceLevelDb,
  INITIAL_TAB_LOUDNESS_STATE,
  isTabSounding,
  MIXER_CONFIG,
  stepAutoBalanceGain,
  stepTabLoudness,
  type AutoBalanceGainInput,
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
  levelsBeforeDrop: null,
  dropPendingSec: 0,
  silentSec: 0,
  elapsedSec: 10,
  ...overrides,
});

// 小さくなる向きの追従モードを始めるまでの保留の秒数。
const HOLD_SEC = MIXER_CONFIG.catchUpDropHoldSec;

// 音量 levelDb (入力とバランス基準の音量が同じ) のブロックを tick 間隔で seconds 秒与えた後の状態を返す。
const feedLevel = (
  initial: TabLoudnessState,
  levelDb: number,
  seconds: number,
): TabLoudnessState => {
  let state = initial;
  for (let tick = 0; tick < Math.round(seconds / TICK_SEC); tick += 1) {
    state = stepTabLoudness(state, { inputDb: levelDb, balanceLevelDb: levelDb, dtSec: TICK_SEC });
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
    state = stepTabLoudness(state, { inputDb: INPUT_DB, balanceLevelDb, dtSec: TICK_SEC });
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

  it('初期化から warm-up (0.2 秒) 未満のブロックは、ゲート以上でも平均に使わない', () => {
    const next = stepTabLoudness(INITIAL_TAB_LOUDNESS_STATE, {
      inputDb: -20,
      balanceLevelDb: -90,
      dtSec: 0.1,
    });
    expect(next.loudnessDb).toBeNull();
    expect(next.fastLoudnessDb).toBeNull();
    expect(next.silentSec).toBe(Number.POSITIVE_INFINITY);
    expect(next.elapsedSec).toBeCloseTo(0.1);
  });

  it('warm-up を過ぎた最初のブロックから平均に使う', () => {
    const afterWarmup = stepTabLoudness(
      { ...INITIAL_TAB_LOUDNESS_STATE, elapsedSec: 0.15 },
      { inputDb: -20, balanceLevelDb: -24, dtSec: 0.1 },
    );
    expect(afterWarmup.loudnessDb).toBe(-24);
  });

  it('入力がゲート未満なら、無音が保持時間 (3 秒) 以内の間は 2 つの平均と追従モードを据え置き、無音の経過秒が dtSec だけ増える', () => {
    const state = settledState(-24, { fastLoudnessDb: -18, catchUpDirection: 'rising', silentSec: 1 });
    const next = stepTabLoudness(state, { inputDb: -60, balanceLevelDb: -70, dtSec: 0.1 });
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
    const afterRising = stepTabLoudness(rising, { inputDb: -60, balanceLevelDb: -70, dtSec: 0.1 });
    expect(afterRising.catchUpDirection).toBeNull();
    expect(afterRising.loudnessDb).toBe(-24);
    expect(afterRising.inputLoudnessDb).toBe(INPUT_DB);
    expect(afterRising.fastLoudnessDb).toBe(-24);
    expect(afterRising.fastInputLoudnessDb).toBe(INPUT_DB);
    expect(afterRising.recentLoudnessDb).toBe(-24);
    expect(afterRising.recentInputLoudnessDb).toBe(INPUT_DB);

    const holding = settledState(-20, { fastLoudnessDb: -27, dropPendingSec: 2, silentSec: 2.95 });
    const afterHolding = stepTabLoudness(holding, { inputDb: -60, balanceLevelDb: -70, dtSec: 0.1 });
    expect(afterHolding.dropPendingSec).toBe(0);
    expect(afterHolding.loudnessDb).toBe(-20);
    expect(afterHolding.fastLoudnessDb).toBe(-20);
  });

  it('大きい場面で一時停止してから元の音量で再開しても、追従モードに入らず、遅い平均は元の音量のまま', () => {
    let state = settledState(-20);
    // 0.3 秒間 20 dB 大きくなる (大きくなる向きの追従モードに入り、速い平均が遅い平均より 5 dB を超えて上にある)
    for (let tick = 0; tick < 9; tick += 1) {
      state = stepTabLoudness(state, { inputDb: 0, balanceLevelDb: 0, dtSec: TICK_SEC });
    }
    expect(state.catchUpDirection).toBe('rising');
    const loudnessAtPause = state.loudnessDb ?? Number.NaN;
    expect((state.fastLoudnessDb ?? Number.NaN) - loudnessAtPause).toBeGreaterThan(5);
    // 4 秒間一時停止する (入力がゲート未満)
    for (let tick = 0; tick < 120; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -80, balanceLevelDb: -90, dtSec: TICK_SEC });
    }
    // 一時停止の前の遅い平均と同じ音量で再開する
    for (let tick = 0; tick < 60; tick += 1) {
      state = stepTabLoudness(state, {
        inputDb: loudnessAtPause,
        balanceLevelDb: loudnessAtPause,
        dtSec: TICK_SEC,
      });
      expect(state.catchUpDirection).toBeNull();
      expect(state.loudnessDb ?? Number.NaN).toBeLessThan(loudnessAtPause + 0.5);
    }
  });

  it('バランス基準の音量が計測できない (null) ブロックでは、2 つの平均・追従モード・無音の経過秒を据え置く', () => {
    const state = settledState(-24, { fastLoudnessDb: -18, catchUpDirection: 'rising', silentSec: 1 });
    const next = stepTabLoudness(state, { inputDb: -20, balanceLevelDb: null, dtSec: 0.1 });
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
    });
    // 速い平均: -24 + 3 × (1 - e^-10) ≈ -21.00 → 遅い平均 (-24) との差は約 3 dB
    expect(next.fastLoudnessDb).toBeCloseTo(-21, 3);
    expect(next.catchUpDirection).toBeNull();
    // 遅い平均: -24 + 3 × (1 - e^-1) ≈ -22.10
    expect(next.loudnessDb).toBeCloseTo(-22.1, 2);
    expect(next.silentSec).toBe(0);
  });

  it('速い平均と遅い平均の差が追従開始の閾値 (5 dB) を超えたら追従モードになり、遅い平均は速い平均に向けて速い時定数で進む', () => {
    const next = stepTabLoudness(settledState(-30), {
      inputDb: -20,
      balanceLevelDb: -20,
      dtSec: MIXER_CONFIG.fastLoudnessTimeConstantSec,
    });
    // 速い平均: -30 + 10 × (1 - e^-1) ≈ -23.68 → 遅い平均 (-30) との差は約 6.3 dB
    expect(next.fastLoudnessDb).toBeCloseTo(-23.68, 2);
    expect(next.catchUpDirection).toBe('rising');
    // 遅い平均: -30 + (-23.68 + 30) × (1 - e^-1) ≈ -26.00
    expect(next.loudnessDb).toBeCloseTo(-26.0, 2);
  });

  it('追従モード中は、遅い平均をブロックの音量ではなく速い平均に向けて更新する', () => {
    const state = settledState(-24, { fastLoudnessDb: -20, catchUpDirection: 'rising' });
    const next = stepTabLoudness(state, { inputDb: INPUT_DB, balanceLevelDb: -26, dtSec: TICK_SEC });
    const fastWeight = 1 - Math.exp(-TICK_SEC / MIXER_CONFIG.fastLoudnessTimeConstantSec);
    // 速い平均 (-20 → 約 -20.39) はまだ遅い平均より大きいので、rising の追従モードは続く
    const expectedFast = -20 + (-26 + 20) * fastWeight;
    expect(next.fastLoudnessDb).toBeCloseTo(expectedFast, 6);
    expect(next.catchUpDirection).toBe('rising');
    // 遅い平均は、ブロックの音量 (-26) ではなく速い平均に向けて進む (下がらない)
    expect(next.loudnessDb).toBeCloseTo(-24 + (expectedFast + 24) * fastWeight, 6);
  });

  it('追従モード中は、差が終了の閾値 (0.5 dB) 以上の間は追従モードを続ける', () => {
    const state = settledState(-22, { fastLoudnessDb: -20, catchUpDirection: 'rising' });
    const next = stepTabLoudness(state, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC });
    expect(next.catchUpDirection).toBe('rising');
    // -22 + 2 × (1 - e^(-(1/30) / 0.5)) ≈ -21.87
    expect(next.loudnessDb).toBeCloseTo(-21.87, 2);
  });

  it('追従モード中に差が終了の閾値 (0.5 dB) 未満に戻ったら、追従モードを終えて遅い時定数に戻る', () => {
    const state = settledState(-20.3, { fastLoudnessDb: -20, catchUpDirection: 'rising' });
    const next = stepTabLoudness(state, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC });
    expect(next.catchUpDirection).toBeNull();
    // 遅い時定数 (5 秒) で 1 tick 分進む
    const expected =
      -20.3 + 0.3 * (1 - Math.exp(-TICK_SEC / MIXER_CONFIG.loudnessTimeConstantSec));
    expect(next.loudnessDb).toBeCloseTo(expected, 6);
  });

  it('音量が 10 dB 大きくなったら、2 秒以内に遅い平均が 1 dB 以内まで追いつく', () => {
    expect(secondsUntilSettled(settledState(-30), -20, 1, 2)).toBeLessThanOrEqual(2);
  });

  it('音量が 10 dB 小さくなったときは、保留 (20 秒) の後に追従モードに入り、その 2 秒以内に遅い平均が 1 dB 以内まで追いつく', () => {
    expect(HOLD_SEC).toBe(20);
    expect(secondsUntilSettled(settledState(-20), -30, 1, HOLD_SEC)).toBe(Number.POSITIVE_INFINITY);
    expect(secondsUntilSettled(settledState(-20), -30, 1, HOLD_SEC + 2)).toBeLessThanOrEqual(
      HOLD_SEC + 2,
    );
  });

  it('BGM だけが鳴る 18 秒の静かな区間 (15 dB 小さい) では、遅い平均を下げない', () => {
    const quiet = feedLevel(settledState(-20), -35, 18);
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
      state = stepTabLoudness(state, { inputDb: -30, balanceLevelDb: -30, dtSec: TICK_SEC });
    }
    expect(state.dropPendingSec).toBeGreaterThan(0);
    const heldLoudnessDb = state.loudnessDb;
    // 保留中 (合計 2.5 秒まで) は追従モードに入らず、遅い平均も変わらない
    for (let tick = 15; tick < 75; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -30, balanceLevelDb: -30, dtSec: TICK_SEC });
      expect(state.catchUpDirection).toBeNull();
      expect(state.loudnessDb).toBe(heldLoudnessDb);
    }
    expect(heldLoudnessDb).toBeGreaterThan(-21);
  });

  it('保留中に元の音量へ戻ったら保留をやめ、遅い平均はほとんど下がらない (静かな区間の後に持ち上げすぎない)', () => {
    let state = settledState(-20);
    // 2 秒間 20 dB 静かになる
    for (let tick = 0; tick < 60; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -40, balanceLevelDb: -40, dtSec: TICK_SEC });
      expect(state.loudnessDb ?? Number.NaN).toBeGreaterThan(-22);
    }
    // 元の音量に戻る
    for (let tick = 0; tick < 60; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC });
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
      state = stepTabLoudness(state, { inputDb: -40, balanceLevelDb: -40, dtSec: TICK_SEC });
    }
    expect(state.dropPendingSec).toBeGreaterThan(0);
    expect(state.dropPendingSec).toBeLessThan(MIXER_CONFIG.catchUpDropHoldSec);
    // 元の音量に戻る。速い平均が戻りきるまでの間に保留の秒数は上限に届くが、ブロックの音量は戻っている
    for (let tick = 0; tick < 60; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC });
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
    const recovered = stepTabLoudness(recoveredState, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC });
    expect(recovered.catchUpDirection).toBeNull();
    expect(recovered.dropPendingSec).toBeGreaterThan(0);
    expect(recovered.loudnessDb).toBe(-20);
    const quietState = settledState(-20, { ...pendingOverrides, recentLoudnessDb: -30, recentInputLoudnessDb: -30 });
    const quiet = stepTabLoudness(quietState, { inputDb: -30, balanceLevelDb: -30, dtSec: TICK_SEC });
    expect(quiet.catchUpDirection).toBe('falling');
    expect(quiet.dropPendingSec).toBe(0);
  });

  it('保留の秒数が上限に届く直前に戻った音量がブロックごとに揺らいでいても、小さいブロック 1 つでは追従モードに入らない', () => {
    let state = settledState(-20);
    // 上限より 0.1 秒短い間 20 dB 静かになる
    for (let tick = 0; tick < Math.round((HOLD_SEC - 0.1) / TICK_SEC); tick += 1) {
      state = stepTabLoudness(state, { inputDb: -40, balanceLevelDb: -40, dtSec: TICK_SEC });
    }
    // 元の音量に戻るが、ブロックの音量は 1 tick おきに +6 dB と -8 dB に揺らぐ (-8 dB のブロックは、
    // 遅い平均より開始の閾値 (5 dB) を超えて小さい)
    for (let tick = 0; tick < 60; tick += 1) {
      const levelDb = tick % 2 === 0 ? -14 : -28;
      state = stepTabLoudness(state, { inputDb: levelDb, balanceLevelDb: levelDb, dtSec: TICK_SEC });
      expect(state.catchUpDirection).not.toBe('falling');
      expect(state.loudnessDb ?? Number.NaN).toBeGreaterThan(-22);
    }
    expect(state.dropPendingSec).toBe(0);
  });

  it('追従モード中に差の符号が追従の向きと逆になったら、追従モードを終える', () => {
    // rising の追従で、遅い平均が速い平均を追い越した状態
    const state = settledState(-19.8, { fastLoudnessDb: -20, catchUpDirection: 'rising' });
    const next = stepTabLoudness(state, { inputDb: INPUT_DB, balanceLevelDb: -20, dtSec: TICK_SEC });
    expect(next.catchUpDirection).toBeNull();
    expect(next.dropPendingSec).toBe(0);
  });

  it('大きくなる向きの追従モード中に静かな区間が来ても、遅い平均を速くは下げず、保留する', () => {
    let state = settledState(-30);
    // 10 dB 大きくなって追従モード (rising) に入る
    for (let tick = 0; tick < 15; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC });
    }
    expect(state.catchUpDirection).toBe('rising');
    const loudnessAtQuietStart = state.loudnessDb ?? Number.NaN;
    // 追従モードの途中で 2 秒間 20 dB 静かになる
    for (let tick = 0; tick < 60; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -40, balanceLevelDb: -40, dtSec: TICK_SEC });
      expect(state.catchUpDirection).not.toBe('falling');
      expect(state.loudnessDb ?? Number.NaN).toBeGreaterThan(loudnessAtQuietStart - 2);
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
    });
    // 入力の速い平均: -30 + 10 × (1 - e^-1) ≈ -23.68 → 入力の遅い平均 (-30) との差は約 6.3 dB
    expect(next.fastInputLoudnessDb).toBeCloseTo(-23.68, 2);
    expect(next.catchUpDirection).toBe('rising');
    // バランス基準の遅い平均は、速い平均 (-24 + 4 × (1 - e^-1) ≈ -21.47) に向けて速い時定数で進む:
    // -24 + (-21.47 + 24) × (1 - e^-1) ≈ -22.40
    expect(next.fastLoudnessDb).toBeCloseTo(-21.47, 2);
    expect(next.loudnessDb).toBeCloseTo(-22.4, 2);
    // 入力の遅い平均も、速い平均 (-23.68) に向けて進む: -30 + 6.32 × (1 - e^-1) ≈ -26.00
    expect(next.inputLoudnessDb).toBeCloseTo(-26.0, 2);
  });

  it('音量が 20 dB 変わったときも、2.5 秒以内に遅い平均が 1 dB 以内まで追いつく (追いつく前に追従モードを抜けない)', () => {
    expect(secondsUntilSettled(settledState(-40), -20, 1, 2.5)).toBeLessThanOrEqual(2.5);
  });

  it('追従開始の閾値以下の変化 (4 dB) では追従モードにならず、遅い時定数のまま進む', () => {
    let state = settledState(-24);
    for (let tick = 0; tick < 60; tick += 1) {
      state = stepTabLoudness(state, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC });
      expect(state.catchUpDirection).toBeNull();
    }
    // 2 秒後の遅い平均: -24 + 4 × (1 - e^(-2 / 5)) ≈ -22.68
    expect(state.loudnessDb).toBeCloseTo(-22.68, 1);
  });

  describe('小さくなる向きの追従の前の音量 (levelsBeforeDrop)', () => {
    // -20 dB で落ち着いた状態から 20 dB 静かになり、保留の後に小さくなる向きの追従モードで遅い平均が
    // 静かな音量まで下がった状態 (静かになってから保留の秒数 + 5 秒後)
    const droppedState = (): TabLoudnessState => feedLevel(settledState(-20), -40, HOLD_SEC + 5);

    // 元の音量 (-20 dB) に戻し、大きくなる向きの追従モードに入った tick の状態を返す
    const resumeUntilRising = (state: TabLoudnessState): TabLoudnessState => {
      let next = state;
      for (let tick = 0; tick < 60; tick += 1) {
        next = stepTabLoudness(next, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC });
        if (next.catchUpDirection === 'rising') return next;
      }
      throw new Error('大きくなる向きの追従モードに入らなかった');
    };

    it('小さくなる向きの追従モードを始めたときに、直前の 2 つの遅い平均を覚える', () => {
      const dropped = droppedState();
      expect(dropped.loudnessDb ?? Number.NaN).toBeLessThan(-38);
      expect(dropped.levelsBeforeDrop?.loudnessDb ?? Number.NaN).toBeGreaterThan(-21);
      expect(dropped.levelsBeforeDrop?.inputLoudnessDb ?? Number.NaN).toBeGreaterThan(-21);
      expect(dropped.levelsBeforeDrop?.ageSec ?? Number.NaN).toBeGreaterThan(4);
      expect(dropped.levelsBeforeDrop?.ageSec ?? Number.NaN).toBeLessThan(5);
    });

    // 元の音量 (-20 dB) に戻し、遅い平均が覚えた値まで戻った tick の経過秒と状態を返す。maxSec までに
    // 戻らなければ restoredAtSec は Infinity
    const resumeUntilRestored = (
      state: TabLoudnessState,
      maxSec: number,
    ): { restoredAtSec: number; restored: TabLoudnessState } => {
      const target = state.levelsBeforeDrop?.loudnessDb ?? Number.NaN;
      let next = state;
      for (let tick = 1; tick * TICK_SEC <= maxSec; tick += 1) {
        next = stepTabLoudness(next, { inputDb: -20, balanceLevelDb: -20, dtSec: TICK_SEC });
        if ((next.loudnessDb ?? Number.NaN) >= target) return { restoredAtSec: tick * TICK_SEC, restored: next };
      }
      return { restoredAtSec: Number.POSITIVE_INFINITY, restored: next };
    };

    it('大きくなる向きの追従モード中に速い平均が覚えた値の 5 dB 以内まで戻ったら、2 つの遅い平均を覚えた値まで戻す', () => {
      const dropped = droppedState();
      const before = dropped.levelsBeforeDrop;
      const { restoredAtSec, restored } = resumeUntilRestored(dropped, 2);
      // 20 dB 大きくなったとき、速い平均 (時定数 0.5 秒) が 5 dB 以内に入るのは約 0.7 秒後
      expect(restoredAtSec).toBeGreaterThan(0.5);
      expect(restoredAtSec).toBeLessThanOrEqual(0.8);
      expect(restored.catchUpDirection).toBe('rising');
      expect(restored.loudnessDb).toBe(before?.loudnessDb);
      expect(restored.inputLoudnessDb).toBe(before?.inputLoudnessDb);
      // 覚えた値は捨てずに残し、経過秒も数え続ける
      expect(restored.levelsBeforeDrop?.loudnessDb).toBe(before?.loudnessDb);
      expect(restored.levelsBeforeDrop?.ageSec ?? Number.NaN).toBeGreaterThan(before?.ageSec ?? Number.NaN);
    });

    it('0.2 秒だけの大きな音では、遅い平均を覚えた値まで戻さない', () => {
      const dropped = droppedState();
      const afterBurst = feedLevel(feedLevel(dropped, -20, 0.2), -40, 2);
      expect(afterBurst.loudnessDb ?? Number.NaN).toBeLessThan(-35);
    });

    it('戻した後も覚えた値を残し、覚えてから 60 秒以内なら、次の長い静かな区間の後にも戻す', () => {
      const { restored } = resumeUntilRestored(droppedState(), 2);
      const before = restored.levelsBeforeDrop;
      // 2 回目の長い静かな区間 (保留の後に遅い平均が静かな音量まで下がる)。覚えた値は上書きしない
      const droppedAgain = feedLevel(feedLevel(restored, -20, 2), -40, HOLD_SEC + 5);
      expect(droppedAgain.loudnessDb ?? Number.NaN).toBeLessThan(-38);
      expect(droppedAgain.levelsBeforeDrop?.loudnessDb).toBe(before?.loudnessDb);
      const { restoredAtSec } = resumeUntilRestored(droppedAgain, 2);
      expect(restoredAtSec).toBeLessThanOrEqual(0.8);
    });

    it('覚えた値より 10 dB 小さい音量までしか大きくならなければ、遅い平均を覚えた値まで戻さず、覚えた値も残す', () => {
      const partial = feedLevel(droppedState(), -30, 3);
      expect(partial.loudnessDb ?? Number.NaN).toBeLessThan(-29);
      expect(partial.loudnessDb ?? Number.NaN).toBeGreaterThan(-31);
      expect(partial.dropPendingSec).toBe(0);
      expect(partial.levelsBeforeDrop).not.toBeNull();
    });

    it('入力の音量が覚えた値より大きくても、バランス基準の音量が覚えた値より 5 dB を超えて小さければ、戻さない', () => {
      // 入力は覚えた値 (-20 dB) より 10 dB 大きいが、バランス基準の音量は覚えた値より 7 dB 小さい (-27 dB)。
      // 2 つの差のうち絶対値の大きい方 (入力の +10 dB) だけで判定すると戻してしまい、バランス基準の遅い平均が
      // 実際より 7 dB 大きくなる
      let state = droppedState();
      for (let tick = 0; tick < Math.round(2 / TICK_SEC); tick += 1) {
        state = stepTabLoudness(state, { inputDb: -10, balanceLevelDb: -27, dtSec: TICK_SEC });
      }
      expect(state.loudnessDb ?? Number.NaN).toBeLessThan(-25);
      expect(state.levelsBeforeDrop).not.toBeNull();
    });

    it('覚えた値より今の遅い平均が大きければ、遅い平均を下げない', () => {
      const state = settledState(-25, {
        inputLoudnessDb: -25,
        fastInputLoudnessDb: -25,
        recentInputLoudnessDb: -25,
        levelsBeforeDrop: { loudnessDb: -30, inputLoudnessDb: -30, ageSec: 1 },
      });
      const next = stepTabLoudness(state, { inputDb: -10, balanceLevelDb: -10, dtSec: 0.5 });
      expect(next.catchUpDirection).toBe('rising');
      expect(next.loudnessDb ?? Number.NaN).toBeGreaterThan(-25);
      expect(next.inputLoudnessDb ?? Number.NaN).toBeGreaterThan(-25);
    });

    it('覚えてから levelsBeforeDropMemorySec (60 秒) を超えたら捨て、大きくなる向きの追従モードで戻さない', () => {
      expect(MIXER_CONFIG.levelsBeforeDropMemorySec).toBe(60);
      const expired = feedLevel(droppedState(), -40, MIXER_CONFIG.levelsBeforeDropMemorySec);
      expect(expired.levelsBeforeDrop).toBeNull();
      const rising = resumeUntilRising(expired);
      expect(rising.loudnessDb ?? Number.NaN).toBeLessThan(-30);
    });

    it('無音が続いても経過秒を数え、覚えてから 60 秒を超えたら捨てる', () => {
      const dropped = droppedState();
      let state = dropped;
      for (let tick = 0; tick < Math.round(MIXER_CONFIG.levelsBeforeDropMemorySec / TICK_SEC); tick += 1) {
        state = stepTabLoudness(state, { inputDb: -90, balanceLevelDb: null, dtSec: TICK_SEC });
      }
      expect(state.levelsBeforeDrop).toBeNull();
    });

    it('音が出ている間も、silenceDtSec で経過秒を数える (タイマーが間引かれても実際の時間で捨てる)', () => {
      // 静かな音量のまま tick が 1.5 秒おきに間引かれ、平均の更新に使う dtSec は 0.5 秒で打ち切られている
      let state = droppedState();
      for (let tick = 0; tick < 40; tick += 1) {
        state = stepTabLoudness(state, { inputDb: -40, balanceLevelDb: -40, dtSec: 0.5, silenceDtSec: 1.5 });
      }
      expect(state.levelsBeforeDrop).toBeNull();
    });

    it('無音の間は、無音の経過秒と同じ silenceDtSec で経過秒を数える (タイマーが間引かれても実際の時間で捨てる)', () => {
      // tick が 1.5 秒おきに間引かれ、平均の更新に使う dtSec は 0.5 秒で打ち切られている
      let state = droppedState();
      for (let tick = 0; tick < 40; tick += 1) {
        state = stepTabLoudness(state, { inputDb: -90, balanceLevelDb: null, dtSec: 0.5, silenceDtSec: 1.5 });
      }
      expect(state.levelsBeforeDrop).toBeNull();
    });

    it('覚えている間に小さくなる向きの追従モードにもう一度入っても、最初に覚えた値を残す', () => {
      const dropped = droppedState();
      const before = dropped.levelsBeforeDrop;
      // さらに 10 dB 静かになり、もう一度保留の後に小さくなる向きの追従モードに入る
      const droppedAgain = feedLevel(dropped, -50, HOLD_SEC + 5);
      expect(droppedAgain.loudnessDb ?? Number.NaN).toBeLessThan(-48);
      expect(droppedAgain.levelsBeforeDrop?.loudnessDb).toBe(before?.loudnessDb);
      expect(droppedAgain.levelsBeforeDrop?.inputLoudnessDb).toBe(before?.inputLoudnessDb);
    });
  });

  it('引数の state と measurement を変更せず、ゲートの有無に関わらず新しい state を返す', () => {
    const state = settledState(-24, { silentSec: 1 });
    const sounding: TabLoudnessMeasurement = { inputDb: -20, balanceLevelDb: -14, dtSec: 0.1 };
    const silent: TabLoudnessMeasurement = { inputDb: -60, balanceLevelDb: -70, dtSec: 0.1 };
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

  it('上げる速さの上限は 1 秒あたり 0.5 dB', () => {
    expect(MIXER_CONFIG.autoGainRiseDbPerSec).toBe(0.5);
  });

  it('目標の補正 (目標の音量 - 音量) が今の補正以下なら、すぐに目標の補正にする', () => {
    expect(stepAutoBalanceGain(soundingInput({ gainDb: 3 }))).toBe(-4);
    expect(stepAutoBalanceGain(soundingInput({ gainDb: -4 }))).toBe(-4);
  });

  it('目標の補正が今の補正より大きければ、1 秒あたり上限の速さまでしか上げない', () => {
    // 目標の補正は -24 - (-30) = +6 dB
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: -30 }))).toBeCloseTo(riseDbPerTick, 9);
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: -30, gainDb: 2, dtSec: 1 }))).toBeCloseTo(2.5, 9);
  });

  it('上げる途中で目標の補正に届いたら、目標の補正で止める (追い越さない)', () => {
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: -30, gainDb: 5.9, dtSec: 1 }))).toBe(6);
  });

  it('目標の補正は上限・下限 (±12 dB) に収める', () => {
    // 目標の補正は -24 - (-50) = +26 dB → +12 dB
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: -50, gainDb: 11.9, dtSec: 1 })))
      .toBe(MIXER_CONFIG.maxAutoGainDb);
    // 目標の補正は -24 - 0 = -24 dB → -12 dB
    expect(stepAutoBalanceGain(soundingInput({ loudnessDb: 0 }))).toBe(MIXER_CONFIG.minAutoGainDb);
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

// 計測済みで落ち着いている状態。入力の音量とバランス基準の音量はどちらも levelDb とする。
const settledAt = (levelDb: number): TabLoudnessState =>
  settledState(levelDb, {
    inputLoudnessDb: levelDb,
    fastInputLoudnessDb: levelDb,
    recentInputLoudnessDb: levelDb,
  });

// 1 タブ分の音量の計測 (stepTabLoudness) と自動補正 (stepAutoBalanceGain) を tick 間隔で進め、
// tick ごとの経過秒と自動補正を返す。levelAt は経過秒ごとの音量 (入力とバランス基準の音量に同じ値を使う)。
// null は無音 (一時停止) で、入力をゲート未満、バランス基準の音量を計測不能として渡す。
const simulateAutoBalance = (
  initial: { state: TabLoudnessState; gainDb: number },
  targetLevelDb: number,
  levelAt: (sec: number) => number | null,
  totalSec: number,
): { sec: number; gainDb: number }[] => {
  let { state, gainDb } = initial;
  const trace: { sec: number; gainDb: number }[] = [];
  for (let tick = 1; tick * TICK_SEC <= totalSec + 1e-9; tick += 1) {
    const sec = tick * TICK_SEC;
    const levelDb = levelAt(sec);
    state = stepTabLoudness(state, {
      inputDb: levelDb ?? MIXER_CONFIG.gateDb - 40,
      balanceLevelDb: levelDb,
      dtSec: TICK_SEC,
    });
    gainDb = stepAutoBalanceGain({
      gainDb,
      loudnessDb: state.loudnessDb,
      sounding: isTabSounding(state),
      targetLevelDb,
      dtSec: TICK_SEC,
    });
    trace.push({ sec, gainDb });
  }
  return trace;
};

describe('自動補正の追従 (音量の計測と組み合わせた試算)', () => {
  it('音量が 10 dB 大きくなったら、2.5 秒以内に補正が -9 dB 以下まで下がる', () => {
    const trace = simulateAutoBalance({ state: settledAt(-20), gainDb: 0 }, -20, () => -10, 5);
    const reached = trace.find((point) => point.gainDb <= -9);
    expect(reached?.sec ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(2.5);
  });

  it('音量が 10 dB 小さくなったまま続くと、補正は上限の速さを超えずに上がり、保留の秒数 + 25 秒後には +10 dB に届く', () => {
    const trace = simulateAutoBalance(
      { state: settledAt(-20), gainDb: 0 },
      -20,
      () => -30,
      MIXER_CONFIG.catchUpDropHoldSec + 25,
    );
    let previousDb = 0;
    for (const point of trace) {
      expect(point.gainDb - previousDb).toBeLessThanOrEqual(
        MIXER_CONFIG.autoGainRiseDbPerSec * TICK_SEC + 1e-9,
      );
      previousDb = point.gainDb;
    }
    expect(trace[trace.length - 1].gainDb).toBeGreaterThan(9.9);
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
    // 音量 -30 dB・目標の音量 -20 dB で +10 dB の補正が掛かっているタブを、4 秒間一時停止してから
    // 15 dB 大きい音 (-15 dB) で再開する
    const trace = simulateAutoBalance(
      { state: settledAt(-30), gainDb: 10 },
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
    // 音量 -30 dB・目標の音量 -20 dB で +10 dB の補正が掛かっているタブを、4 秒間一時停止してから
    // 同じ音量で再開する。補正は 0 dB から 1 秒あたり 0.5 dB で上がり、約 20 秒で +10 dB に戻る
    const trace = simulateAutoBalance(
      { state: settledAt(-30), gainDb: 10 },
      -20,
      (sec) => (sec < 4 ? null : -30),
      30,
    );
    const afterResume = trace.filter((point) => point.sec >= 4);
    expect(afterResume[0].gainDb).toBeLessThanOrEqual(MIXER_CONFIG.autoGainRiseDbPerSec * TICK_SEC + 1e-9);
    const fiveSecondsLater = afterResume.find((point) => point.sec >= 9);
    expect(fiveSecondsLater?.gainDb).toBeCloseTo(5 * MIXER_CONFIG.autoGainRiseDbPerSec, 1);
    expect(trace[trace.length - 1].gainDb).toBe(10);
  });

  it('未計測の状態から小さい音が来ても、補正は 0 dB から上限の速さで上がる (目標の補正へ飛ばない)', () => {
    const warmedUp = { ...INITIAL_TAB_LOUDNESS_STATE, elapsedSec: MIXER_CONFIG.warmupSec };
    const trace = simulateAutoBalance({ state: warmedUp, gainDb: 0 }, -20, () => -40, 1);
    expect(trace[trace.length - 1].gainDb).toBeCloseTo(MIXER_CONFIG.autoGainRiseDbPerSec, 6);
  });

  it('未計測の状態から大きい音が来たら、最初のブロックで補正を下げる', () => {
    const warmedUp = { ...INITIAL_TAB_LOUDNESS_STATE, elapsedSec: MIXER_CONFIG.warmupSec };
    const trace = simulateAutoBalance({ state: warmedUp, gainDb: 0 }, -20, () => -5, 0.1);
    expect(trace[0].gainDb).toBe(MIXER_CONFIG.minAutoGainDb);
  });
});

describe('estimateBalanceLevelDb', () => {
  it('compressor 出力の音量に、静的補正と自動 Makeup を足す (手動 Makeup は含めない)', () => {
    // -20 + (-3) + 2 = -21
    expect(
      estimateBalanceLevelDb({
        compressedMeanSquare: 0.01,
        staticCompensationDb: -3,
        autoMakeupDb: 2,
      }),
    ).toBeCloseTo(-21);
  });

  it('自動 Makeup が動作していない (null) なら 0 dB として扱う', () => {
    // -20 + (-3) = -23
    expect(
      estimateBalanceLevelDb({
        compressedMeanSquare: 0.01,
        staticCompensationDb: -3,
        autoMakeupDb: null,
      }),
    ).toBeCloseTo(-23);
  });

  it('compressor 出力の平均二乗が 0 なら、計測できないものとして null を返す', () => {
    expect(
      estimateBalanceLevelDb({
        compressedMeanSquare: 0,
        staticCompensationDb: -3,
        autoMakeupDb: null,
      }),
    ).toBeNull();
  });
});

describe('静かな区間の後の自動補正 (stepTabLoudness と stepAutoBalanceGain)', () => {
  // -30 dB で落ち着いたタブ (目標 -24 dB、補正 +6 dB) に、quietDb の区間を quietSec 秒与えた後、
  // 元の音量に 3 秒戻す。元の音量に戻ってからの補正の最大 (dB) を返す。
  const maxGainAfterResume = (quietDb: number, quietSec: number): number => {
    let state = settledAt(-30);
    let gainDb = 6;
    const step = (levelDb: number): void => {
      state = stepTabLoudness(state, { inputDb: levelDb, balanceLevelDb: levelDb, dtSec: TICK_SEC });
      gainDb = stepAutoBalanceGain({
        gainDb,
        loudnessDb: state.loudnessDb,
        sounding: isTabSounding(state),
        targetLevelDb: -24,
        dtSec: TICK_SEC,
      });
    };
    for (let tick = 0; tick < Math.round(quietSec / TICK_SEC); tick += 1) step(quietDb);
    let maxGainDb = Number.NEGATIVE_INFINITY;
    for (let tick = 0; tick < Math.round(3 / TICK_SEC); tick += 1) {
      step(-30);
      maxGainDb = Math.max(maxGainDb, gainDb);
    }
    return maxGainDb;
  };

  it('BGM だけが鳴る 18 秒の静かな区間 (15 dB 小さい) の後も、補正の上がりは 1 dB 未満に収まる', () => {
    // 小さくなったと判定するまでの約 0.2 秒は、遅い平均が通常の時定数で約 0.6 dB 下がる
    expect(maxGainAfterResume(-45, 18)).toBeLessThan(7);
  });

  it('保留の秒数を超える 30 秒の静かな区間の後は、元の音量に戻った 0.8 秒後には補正が元の値の 1 dB 以内に戻る', () => {
    let state = settledAt(-30);
    let gainDb = 6;
    const step = (levelDb: number): void => {
      state = stepTabLoudness(state, { inputDb: levelDb, balanceLevelDb: levelDb, dtSec: TICK_SEC });
      gainDb = stepAutoBalanceGain({
        gainDb,
        loudnessDb: state.loudnessDb,
        sounding: isTabSounding(state),
        targetLevelDb: -24,
        dtSec: TICK_SEC,
      });
    };
    for (let tick = 0; tick < Math.round(30 / TICK_SEC); tick += 1) step(-45);
    // 静かな区間の間は補正が上がっている (保留の後に遅い平均が下がるため)
    expect(gainDb).toBeGreaterThan(8);
    for (let tick = 0; tick < Math.round(0.8 / TICK_SEC); tick += 1) step(-30);
    // 覚えた値まで戻さなければ、遅い平均が戻りきっていないため補正は上限 (+12 dB) に近いまま
    expect(gainDb).toBeLessThan(7);
  });
});

describe('computeMixerGainDb', () => {
  it('自動追従 ON なら、自動補正と手動オフセットを足す', () => {
    expect(computeMixerGainDb(5, -2, true)).toBe(3);
  });

  it('自動追従 OFF なら、手動オフセットだけを返す', () => {
    expect(computeMixerGainDb(5, -2, false)).toBe(-2);
  });
});
