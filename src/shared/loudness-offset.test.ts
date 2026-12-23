import { describe, expect, it } from 'vitest';
import {
  LOUDNESS_OFFSET_CONFIG,
  loudnessOffsetBeforeRiseDb,
  loudnessOffsetDb,
  type LoudnessOffsetState,
  shiftLoudnessOffset,
  stepLoudnessOffset,
} from './loudness-offset';
import {
  INITIAL_TAB_LOUDNESS_STATE,
  type LevelsBeforeRise,
  type TabLoudnessState,
} from './mixer-balance';

const BLOCK_SEC = 0.01;

// 遅い平均が loudnessDb で、音が出ているタブの状態
const playingAt = (
  loudnessDb: number,
  overrides: Partial<TabLoudnessState> = {},
): TabLoudnessState => ({ ...INITIAL_TAB_LOUDNESS_STATE, loudnessDb, silentSec: 0, ...overrides });

// 遅い平均が -30 dB のまま、levelAt (経過秒ごとの、重み付けした音量) を seconds 秒流した後の状態を返す。
const measureFor = (
  seconds: number,
  levelAt: (sec: number) => number,
  initial: LoudnessOffsetState = null,
): LoudnessOffsetState => {
  let state = initial;
  for (let block = 0; block < Math.round(seconds / BLOCK_SEC); block += 1) {
    state = stepLoudnessOffset(state, levelAt(block * BLOCK_SEC), playingAt(-30), BLOCK_SEC);
  }
  return state;
};

const levelsBeforeRise: LevelsBeforeRise = {
  loudnessDb: -30,
  inputLoudnessDb: -30,
  elapsedSec: 1,
  raisedSec: 1,
  returnHoldSec: 0,
  sinceRevertSec: 0,
  awaitingRevert: true,
};

describe('stepLoudnessOffset と loudnessOffsetDb', () => {
  it('未計測なら差は 0 dB', () => {
    expect(loudnessOffsetDb(null)).toBe(0);
  });

  it('重み付けした音量が一定なら、最初のブロックから、遅い平均との差を返す', () => {
    expect(loudnessOffsetDb(measureFor(BLOCK_SEC, () => -26))).toBeCloseTo(4, 9);
    expect(loudnessOffsetDb(measureFor(5, () => -33))).toBeCloseTo(-3, 9);
  });

  it('最初のブロックの差は 4 dB までに抑える', () => {
    expect(loudnessOffsetDb(measureFor(BLOCK_SEC, () => -10))).toBeCloseTo(4, 9);
  });

  it('強弱のある音では、dB の平均ではなくパワーの平均との差を返す', () => {
    // -24 dB と -36 dB が半分ずつ。dB の平均は -30 dB で、パワーの平均は -26.7 dB
    const state = measureFor(20, (sec) => (Math.floor(sec / 0.1) % 2 === 0 ? -24 : -36));
    expect(Math.abs(loudnessOffsetDb(state) - 3.3)).toBeLessThan(0.2);
  });

  it('遅い平均が後からゆっくり変わっても、遅い平均と差の合計はパワーの平均のまま変わらない', () => {
    let state = measureFor(5, () => -27);
    for (let block = 1; block <= 500; block += 1) {
      state = stepLoudnessOffset(state, -27, playingAt(-30 + block * 0.02), BLOCK_SEC);
    }
    expect(-20 + loudnessOffsetDb(state)).toBeCloseTo(-27, 6);
  });

  it('遅い平均より 40 dB 大きい音が 0.05 秒鳴っても、差は 1.5 dB までしか上がらない', () => {
    const settled = measureFor(20, () => -30);
    expect(loudnessOffsetDb(measureFor(0.05, () => 10, settled))).toBeLessThan(1.5);
  });

  it('遅い平均より 30 dB 大きい音が 10 回に 1 回繰り返すときは、差がパワーの平均まで上がる', () => {
    // 10% が 0 dB、残りが -60 dB。パワーの平均は -10 dB で、遅い平均 (-30 dB) との差は 20 dB
    const state = measureFor(30, (sec) => (Math.round(sec / BLOCK_SEC) % 10 === 0 ? 0 : -60));
    expect(Math.abs(loudnessOffsetDb(state) - 20)).toBeLessThan(1);
  });

  it('大きくなり始めてから追従モードに入るまでの間に設定を変えても、大きくなる前の差に戻す', () => {
    const raised = measureFor(0.4, () => -15, measureFor(20, () => -30));
    const changed = shiftLoudnessOffset(raised, -30, { currentDb: 0, beforeRiseDb: 0 });
    const rising = playingAt(-29, { catchUpDirection: 'rising', levelsBeforeRise });
    expect(loudnessOffsetDb(stepLoudnessOffset(changed, -15, rising, BLOCK_SEC))).toBeCloseTo(0, 6);
  });

  it('大きくなる向きの追従モードに入ったら、0.5 秒以上前の差に戻し、追従モードの間は保つ', () => {
    const raised = measureFor(0.4, () => -15, measureFor(20, () => -30));
    expect(loudnessOffsetDb(raised)).toBeGreaterThan(1);
    const rising = { catchUpDirection: 'rising', levelsBeforeRise } as const;
    const entered = stepLoudnessOffset(raised, -15, playingAt(-29, rising), BLOCK_SEC);
    expect(loudnessOffsetDb(entered)).toBeCloseTo(0, 6);
    const following = stepLoudnessOffset(entered, -15, playingAt(-20, rising), BLOCK_SEC);
    expect(loudnessOffsetDb(following)).toBeCloseTo(0, 6);
  });

  it('大きな音が終わって遅い平均が元の値に戻ったら、差も大きくなる前の値に戻す', () => {
    const before = measureFor(20, () => -28);
    const rising = playingAt(-15, { catchUpDirection: 'rising', levelsBeforeRise });
    let state = stepLoudnessOffset(before, -10, rising, BLOCK_SEC);
    for (let block = 0; block < 300; block += 1) {
      state = stepLoudnessOffset(state, -10, playingAt(-15, { levelsBeforeRise }), BLOCK_SEC);
    }
    expect(loudnessOffsetDb(state)).toBeGreaterThan(3);
    const reverted = playingAt(-30, {
      levelsBeforeRise: { ...levelsBeforeRise, awaitingRevert: false },
    });
    expect(loudnessOffsetDb(stepLoudnessOffset(state, -28, reverted, BLOCK_SEC))).toBeCloseTo(2, 6);
  });

  it('元の値に戻るのと同時に小さくなる向きの保留が始まっても、差を大きくなる前の値に戻す', () => {
    const before = measureFor(20, () => -28);
    const rising = playingAt(-15, { catchUpDirection: 'rising', levelsBeforeRise });
    let state = stepLoudnessOffset(before, -10, rising, BLOCK_SEC);
    for (let block = 0; block < 300; block += 1) {
      state = stepLoudnessOffset(state, -10, playingAt(-15, { levelsBeforeRise }), BLOCK_SEC);
    }
    const reverted = playingAt(-30, {
      dropPendingSec: BLOCK_SEC,
      levelsBeforeRise: { ...levelsBeforeRise, awaitingRevert: false },
    });
    expect(loudnessOffsetDb(stepLoudnessOffset(state, -45, reverted, BLOCK_SEC))).toBeCloseTo(2, 6);
  });

  it('大きな音の途中でさらに大きくなっても、最初に大きくなる前の差に戻す', () => {
    const rising = { catchUpDirection: 'rising', levelsBeforeRise } as const;
    let state = stepLoudnessOffset(measureFor(20, () => -28), -10, playingAt(-15, rising), BLOCK_SEC);
    for (let block = 0; block < 300; block += 1) {
      state = stepLoudnessOffset(state, -10, playingAt(-15, { levelsBeforeRise }), BLOCK_SEC);
    }
    state = stepLoudnessOffset(state, 0, playingAt(-8, rising), BLOCK_SEC);
    const reverted = playingAt(-30, {
      levelsBeforeRise: { ...levelsBeforeRise, awaitingRevert: false },
    });
    expect(loudnessOffsetDb(stepLoudnessOffset(state, -28, reverted, BLOCK_SEC))).toBeCloseTo(2, 6);
  });

  it.each([1, 200])('コンプレッサーの設定を変えて遅い平均を 8 dB 下げるとき、%i 回に分けても差を保つ', (stepCount) => {
    let state = measureFor(5, () => -26);
    for (let step = 1; step <= stepCount; step += 1) {
      const loudnessDb = -30 - (8 * step) / stepCount;
      state = shiftLoudnessOffset(state, loudnessDb, { currentDb: 0, beforeRiseDb: 0 });
      state = stepLoudnessOffset(state, loudnessDb + 4, playingAt(loudnessDb), BLOCK_SEC);
    }
    expect(loudnessOffsetDb(state)).toBeCloseTo(4, 6);
  });

  describe('コンプレッサーの設定を変えたときの予測', () => {
    const change = (state: LoudnessOffsetState, shiftDb: number): LoudnessOffsetState =>
      shiftLoudnessOffset(state, -30, { currentDb: shiftDb, beforeRiseDb: shiftDb });

    it('圧縮を強めたとき (負) だけ差に反映し、続きの計測にも引き継ぐ', () => {
      const measured = measureFor(5, () => -26);
      expect(change(null, -2)).toBeNull();
      expect(loudnessOffsetDb(change(measured, 3))).toBeCloseTo(4, 6);
      const strengthened = shiftLoudnessOffset(measured, -38, { currentDb: -2, beforeRiseDb: -2 });
      expect(loudnessOffsetDb(strengthened)).toBeCloseTo(2, 6);
      const continued = stepLoudnessOffset(strengthened, -36, playingAt(-38), BLOCK_SEC);
      expect(loudnessOffsetDb(continued)).toBeCloseTo(2, 6);
    });

    it.each([
      [[-3, 3]],
      [[3, -3]],
      [[-3, 1, 2]],
      [[2, -5, 3]],
      [[-3, 3, -3, 3, -3, 3]],
    ])('変更の合計が 0 になれば (%o)、差は元の値に戻る', (shifts) => {
      const measured = measureFor(5, () => -26);
      expect(loudnessOffsetDb(shifts.reduce(change, measured))).toBeCloseTo(4, 6);
    });

    it('大きな音の途中で設定を変えたときは、今の差と大きくなる前の差に、それぞれの予測を反映する', () => {
      const rising = playingAt(-15, { catchUpDirection: 'rising', levelsBeforeRise });
      const loud = stepLoudnessOffset(measureFor(20, () => -28), -10, rising, BLOCK_SEC);
      const shifted = shiftLoudnessOffset(loud, -20, { currentDb: -3, beforeRiseDb: -0.5 });
      expect(loudnessOffsetDb(shifted)).toBeCloseTo(-1, 6);
      expect(loudnessOffsetBeforeRiseDb(shifted)).toBeCloseTo(1.5, 6);
    });

    it('大きな音の途中で設定を変えて数秒後に元へ戻しても、大きな音が終わったら元の差に戻る', () => {
      const rising = playingAt(-15, { catchUpDirection: 'rising', levelsBeforeRise });
      const loud = playingAt(-15, { levelsBeforeRise });
      let state = stepLoudnessOffset(measureFor(20, () => -28), -10, rising, BLOCK_SEC);
      state = change(state, -3);
      for (let block = 0; block < 300; block += 1) {
        state = stepLoudnessOffset(state, -10, loud, BLOCK_SEC);
      }
      state = change(state, 3);
      const reverted = playingAt(-30, {
        levelsBeforeRise: { ...levelsBeforeRise, awaitingRevert: false },
      });
      expect(loudnessOffsetDb(stepLoudnessOffset(state, -28, reverted, BLOCK_SEC))).toBeCloseTo(2, 6);
    });

    it('計測した値に置き換わった分の予測は、元に戻しても取り消さない', () => {
      const strengthened = change(measureFor(20, () => -26), -3);
      const remeasured = measureFor(5, () => -29, strengthened);
      expect(loudnessOffsetDb(remeasured)).toBeCloseTo(1, 2);
      // 時定数 (5 秒) だけ計測したので、取り消すのは 3 dB の約 37% だけ
      expect(loudnessOffsetDb(change(remeasured, 3))).toBeCloseTo(1 + 3 * Math.exp(-1), 1);
    });
  });

  it('差は下限より小さくならない', () => {
    expect(loudnessOffsetDb(measureFor(1, () => -80))).toBe(LOUDNESS_OFFSET_CONFIG.minOffsetDb);
  });

  it('計測できないブロック・無音・小さくなる向きの保留中は、状態を変えない', () => {
    const state = measureFor(1, () => -26);
    expect(stepLoudnessOffset(state, null, playingAt(-30), BLOCK_SEC)).toBe(state);
    expect(stepLoudnessOffset(state, -40, playingAt(-30, { silentSec: 0.1 }), BLOCK_SEC)).toBe(state);
    expect(stepLoudnessOffset(state, -40, playingAt(-30, { dropPendingSec: 0.1 }), BLOCK_SEC)).toBe(state);
    expect(stepLoudnessOffset(state, -40, INITIAL_TAB_LOUDNESS_STATE, BLOCK_SEC)).toBe(state);
  });
});
