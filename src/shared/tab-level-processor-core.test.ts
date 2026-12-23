import { describe, expect, it } from 'vitest';
import { computeOutputDb, type CurveShapeParams } from './compressor-curve';
import { createKWeightedMeter } from './k-weighting';
import { dbToLinear, linearToDb, meanSquareToDb } from './level-math';
import {
  measureMultiChannelStats,
  MixerChannelGroup,
  TabChannelCore,
  type TabChannelProcessorOptions,
  type TabChannelWorkletSnapshot,
} from './tab-level-processor-core';

const SAMPLE_RATE = 48_000;
const QUANTUM = 128;

// 音量を変えない圧縮カーブ。圧縮カーブを使わないテストで使う
const NO_COMPRESSION: CurveShapeParams = { threshold: 0, knee: 0, ratio: 1 };

const createChannelOptions = (
  overrides: Partial<TabChannelProcessorOptions> = {},
): TabChannelProcessorOptions => ({
  tabId: 1,
  ratioPercent: 50,
  autoBalance: true,
  targetLevelDb: -24,
  autoMakeup: false,
  manualMakeupGainDb: 0,
  curveShape: NO_COMPRESSION,
  attackMs: 5,
  ...overrides,
});

// 指定した振幅の一定値 (DC) で 2ch ステレオの 1 クォンタムを作る。DC の RMS は振幅の絶対値に一致する。
const makeConstantStereo = (leftAmp: number, rightAmp = leftAmp): Float32Array[] => {
  const left = new Float32Array(QUANTUM).fill(leftAmp);
  const right = new Float32Array(QUANTUM).fill(rightAmp);
  return [left, right];
};

const makeOutputStereo = (): Float32Array[] => [
  new Float32Array(QUANTUM),
  new Float32Array(QUANTUM),
];

const levelToAmp = (levelDb: number): number => (levelDb <= -100 ? 0 : dbToLinear(levelDb));

const outputLevelDb = (channels: readonly Float32Array[]): number =>
  meanSquareToDb(measureMultiChannelStats(channels).meanSquare);

type ChannelFeedResult = {
  snapshots: TabChannelWorkletSnapshot[];
  lastSnapshot: TabChannelWorkletSnapshot | undefined;
  lastOutput: Float32Array[];
};

// DynamicsCompressorNode の先読み遅延 (6 ms) をクォンタム単位に切り下げた数。
const PRE_DELAY_QUANTA = Math.floor((0.006 * SAMPLE_RATE) / QUANTUM);

// seconds 秒分の一定レベルの音をチャンネルに流し込み、届いたスナップショットと最後の出力ブロックを返す。
// sourceDb は圧縮前の音量、compressedDb は圧縮後の音量 (省略時は圧縮が掛かっていないものとして sourceDb)。
// startsFromSilence=true なら、圧縮後の音を実際のコンプレッサーと同じだけ遅らせ、その間は無音にする。
const feedChannelSeconds = (
  core: TabChannelCore,
  seconds: number,
  sourceDb: number,
  { compressedDb = sourceDb, startsFromSilence = false } = {},
): ChannelFeedResult => {
  const quanta = Math.round((seconds * SAMPLE_RATE) / QUANTUM);
  const snapshots: TabChannelWorkletSnapshot[] = [];
  let lastOutput = makeOutputStereo();

  for (let q = 0; q < quanta; q += 1) {
    const out = makeOutputStereo();
    const compressedAmp =
      startsFromSilence && q < PRE_DELAY_QUANTA ? 0 : levelToAmp(compressedDb);
    const snap = core.processQuantum(
      makeConstantStereo(compressedAmp),
      makeConstantStereo(levelToAmp(sourceDb)),
      out,
    );
    if (snap !== null) snapshots.push(snap);
    lastOutput = out;
  }
  return { snapshots, lastSnapshot: snapshots[snapshots.length - 1], lastOutput };
};

describe('measureMultiChannelStats', () => {
  it('空のチャンネル配列は meanSquare = 0, peak = 0 を返す', () => {
    expect(measureMultiChannelStats([])).toEqual({ meanSquare: 0, peak: 0 });
    expect(measureMultiChannelStats([new Float32Array(0)])).toEqual({ meanSquare: 0, peak: 0 });
  });

  it('左右が同相のステレオ信号では、各チャンネルと同じパワーとピークを返す', () => {
    const amp = dbToLinear(-20);
    const stats = measureMultiChannelStats(makeConstantStereo(amp, amp));
    expect(meanSquareToDb(stats.meanSquare)).toBeCloseTo(-20, 4);
    expect(linearToDb(stats.peak)).toBeCloseTo(-20, 4);
  });

  it('左右が完全に逆相 (L = -R) のステレオ信号でも、打ち消し合わずに正しいパワーを計測する', () => {
    const amp = dbToLinear(-20);
    const stats = measureMultiChannelStats(makeConstantStereo(amp, -amp));
    expect(meanSquareToDb(stats.meanSquare)).toBeCloseTo(-20, 4);
    expect(linearToDb(stats.peak)).toBeCloseTo(-20, 4);
  });
});

describe('TabChannelCore & MixerChannelGroup', () => {
  it('約 30 Hz ごとにスナップショットを返し、フェーダー後の出力レベルを計測する', () => {
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ autoBalance: false, ratioPercent: 25 }),
    );
    const { snapshots } = feedChannelSeconds(core, 1, -20);

    expect(snapshots.length).toBe(30);
    const latest = snapshots[snapshots.length - 1];
    // 25% は中央 (50%) の半分の重み (0.5 = -6.02 dB) → -20 dBFS - 6.02 dB ≈ -26.02 dBFS
    expect(latest?.outRmsDb).toBeCloseTo(-20 + linearToDb(0.5), 1);
    expect(latest?.mixerAutoDb).toBeNull();
  });

  it('音量が 10 dB 大きくなったとき、サンプル出力のレベルが 4 秒以内に目標の 1 dB 以内まで抑えられる', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ targetLevelDb: -24 }));
    feedChannelSeconds(core, 1, -24);
    const { lastOutput } = feedChannelSeconds(core, 4, -14);
    const outStats = measureMultiChannelStats(lastOutput);
    const outDb = meanSquareToDb(outStats.meanSquare);
    expect(outDb).toBeLessThanOrEqual(-23);
    expect(outDb).toBeGreaterThanOrEqual(-25);
  });

  it('静かすぎる入力 (-45 dBFS) でも上方向の増幅は最大 +6 dB までに抑えられ、過剰に増幅されない', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ targetLevelDb: -24 }));
    const { snapshots, lastOutput } = feedChannelSeconds(core, 10, -45);
    const latest = snapshots[snapshots.length - 1];
    expect(latest?.mixerAutoDb).toBeCloseTo(6, 2);
    const outDb = meanSquareToDb(measureMultiChannelStats(lastOutput).meanSquare);
    // -45 dBFS + 6 dB = -39 dBFS
    expect(outDb).toBeCloseTo(-39, 1);
  });

  it('約 27 ms 鳴って約 13 ms 無音になる断続的な音でも、初期音量を確定して自動補正を掛ける', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ targetLevelDb: -24 }));
    const loudAmp = dbToLinear(-14);
    // 10 クォンタム (約 27 ms) 鳴らして 5 クォンタム (約 13 ms) 無音にするのを 2 秒分繰り返す。
    // 鳴っている区間は窓 (40 ms = 15 クォンタム) より短い
    const cycles = Math.round((2 * SAMPLE_RATE) / QUANTUM / 15);
    let latest: TabChannelWorkletSnapshot | undefined;
    for (let cycle = 0; cycle < cycles; cycle += 1) {
      for (let q = 0; q < 15; q += 1) {
        const amp = q < 10 ? loudAmp : 0;
        const snap = core.processQuantum(
          makeConstantStereo(amp),
          makeConstantStereo(amp),
          makeOutputStereo(),
        );
        if (snap !== null) latest = snap;
      }
    }
    // 窓の平均は約 -15.8 dBFS で、目標 (-24 dBFS) より大きいので補正は下がる向きに掛かる
    expect(latest?.mixerAutoDb).toBeLessThan(-4);
  });

  it('補正を +6 dB まで上げた静かなタブで 1 秒の悲鳴 (+20 dB) が鳴っても、終わった 4 秒後には目標の 1 dB 以内に戻る', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ targetLevelDb: -24 }));
    // -30 dBFS の静かなタブを安定させる (+6 dB の補正まで到達させる: 1 dB/秒なので 7 秒流す)
    feedChannelSeconds(core, 7, -30);
    feedChannelSeconds(core, 1, -10);
    const { lastOutput } = feedChannelSeconds(core, 4, -30);
    expect(Math.abs(outputLevelDb(lastOutput) - (-24))).toBeLessThan(1);
  });

  it('微弱なノイズ床 (-80 dBFS) の後に発話 (-18 dBFS) と BGM の谷 (-45 dBFS) が繰り返しても、発振せず安定する', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ targetLevelDb: -24 }));
    feedChannelSeconds(core, 0.2, -80);

    const snapshots: TabChannelWorkletSnapshot[] = [];
    const totalQuanta = Math.round((6 * SAMPLE_RATE) / QUANTUM);
    for (let q = 0; q < totalQuanta; q += 1) {
      const sec = (q * QUANTUM) / SAMPLE_RATE;
      const inDb = sec % 0.55 < 0.35 ? -18 : -45;
      const input = makeConstantStereo(dbToLinear(inDb));
      const snap = core.processQuantum(input, input, makeOutputStereo());
      if (snap !== null) snapshots.push(snap);
    }

    const tail = snapshots.slice(60);
    expect(tail.length).toBeGreaterThan(0);
    const gains = tail.map((snap) => snap.mixerAutoDb ?? Number.NaN);
    for (const gain of gains) {
      expect(gain).toBeLessThan(-3);
      expect(gain).toBeGreaterThan(-7);
    }
    const steadyTail = gains.slice(60);
    expect(Math.max(...steadyTail) - Math.min(...steadyTail)).toBeLessThan(0.6);
  });

  it('他タブを既定の中央 (50%) のまま特定のタブだけを 100% に上げたとき、比率 (2:1) を保ったまま合計パワーを目標音量に収める', () => {
    const group = new MixerChannelGroup();
    const tabA = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ tabId: 1, ratioPercent: 100, targetLevelDb: -24 }),
      group,
    );
    const tabB = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ tabId: 2, ratioPercent: 50, targetLevelDb: -24 }),
      group,
    );

    // それぞれ異なる元の音量 (-20 dBFS と -28 dBFS) を 6 秒間同時に流して安定させる
    const quanta = Math.round((6 * SAMPLE_RATE) / QUANTUM);
    let lastOutA = makeOutputStereo();
    let lastOutB = makeOutputStereo();
    const ampA = dbToLinear(-20);
    const ampB = dbToLinear(-28);

    for (let q = 0; q < quanta; q += 1) {
      const outA = makeOutputStereo();
      const outB = makeOutputStereo();
      tabA.processQuantum(makeConstantStereo(ampA), makeConstantStereo(ampA), outA);
      tabB.processQuantum(makeConstantStereo(ampB), makeConstantStereo(ampB), outB);
      lastOutA = outA;
      lastOutB = outB;
    }

    const msA = measureMultiChannelStats(lastOutA).meanSquare;
    const msB = measureMultiChannelStats(lastOutB).meanSquare;
    // 100% (重み 2.0) と既定の中央 50% (重み 1.0) の振幅比 2:1 (パワー比 4:1 = 約 6.02 dB 差) が保たれる
    expect(meanSquareToDb(msA) - meanSquareToDb(msB)).toBeCloseTo(linearToDb(2), 1);
    // 無相関な 2 タブの合計パワー (msA + msB) が合算の目標音量 (-24 dBFS) に一致する
    expect(meanSquareToDb(msA + msB)).toBeCloseTo(-24, 1);

    // tabB を破棄すると、残った tabA は単一タブとして目標の音量 (-24 dBFS) まで滑らかに戻る
    tabB.handleCommand({ type: 'dispose' });
    const { lastOutput: soloOutA } = feedChannelSeconds(tabA, 3, -20);
    expect(meanSquareToDb(measureMultiChannelStats(soloOutA).meanSquare)).toBeCloseTo(-24, 1);

    // 単一タブのまま 100% → 50% (中央) に戻しても音量が落ち込まず -24 dBFS を維持する
    tabA.handleCommand({ type: 'set-ratio', ratioPercent: 50 });
    const { lastOutput: backToCenterOutA } = feedChannelSeconds(tabA, 0.2, -20);
    expect(meanSquareToDb(measureMultiChannelStats(backToCenterOutA).meanSquare)).toBeCloseTo(-24, 1);
  });

  it('2 タブが既定の中央 (50% 同士) で鳴っている状態から片方だけ 80% に上げると、他方を触らずにそのタブが大きくなり合計パワーは目標音量を保つ', () => {
    const group = new MixerChannelGroup();
    const tabA = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ tabId: 1, ratioPercent: 50, targetLevelDb: -24 }),
      group,
    );
    const tabB = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ tabId: 2, ratioPercent: 50, targetLevelDb: -24 }),
      group,
    );
    const amp = dbToLinear(-24);

    // まず 50% : 50% で 2 秒流す → 各タブ約 -27.01 dBFS、合計 -24 dBFS
    let outA = makeOutputStereo();
    let outB = makeOutputStereo();
    for (let q = 0; q < Math.round((2 * SAMPLE_RATE) / QUANTUM); q += 1) {
      outA = makeOutputStereo();
      outB = makeOutputStereo();
      tabA.processQuantum(makeConstantStereo(amp), makeConstantStereo(amp), outA);
      tabB.processQuantum(makeConstantStereo(amp), makeConstantStereo(amp), outB);
    }
    const initialDbA = meanSquareToDb(measureMultiChannelStats(outA).meanSquare);
    const initialDbB = meanSquareToDb(measureMultiChannelStats(outB).meanSquare);
    expect(initialDbA).toBeCloseTo(-24 - 10 * Math.log10(2), 1);
    expect(initialDbB).toBeCloseTo(-24 - 10 * Math.log10(2), 1);

    // tabB は 50% のまま触らず、tabA だけ 80% に引き上げる
    tabA.handleCommand({ type: 'set-ratio', ratioPercent: 80 });
    for (let q = 0; q < Math.round((2 * SAMPLE_RATE) / QUANTUM); q += 1) {
      outA = makeOutputStereo();
      outB = makeOutputStereo();
      tabA.processQuantum(makeConstantStereo(amp), makeConstantStereo(amp), outA);
      tabB.processQuantum(makeConstantStereo(amp), makeConstantStereo(amp), outB);
    }
    const msA = measureMultiChannelStats(outA).meanSquare;
    const msB = measureMultiChannelStats(outB).meanSquare;
    const raisedDbA = meanSquareToDb(msA);
    const loweredDbB = meanSquareToDb(msB);

    expect(raisedDbA).toBeGreaterThan(initialDbA + 1);
    expect(loweredDbB).toBeLessThan(initialDbB - 1);
    expect(raisedDbA - loweredDbB).toBeCloseTo(linearToDb(80 / 50), 1);
    expect(meanSquareToDb(msA + msB)).toBeCloseTo(-24, 1);
  });

  it('比率 0% では出力サンプルが 0 (完全ミュート) になり、モノラル (1ch) 入力でもステレオ (2ch) に複製する', () => {
    const muted = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ ratioPercent: 0, autoBalance: true }),
    );
    const { lastOutput: mutedOut } = feedChannelSeconds(muted, 0.5, -20);
    expect(mutedOut[0]?.[QUANTUM - 1]).toBe(0);
    expect(mutedOut[1]?.[QUANTUM - 1]).toBe(0);

    const monoCore = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ autoBalance: false, ratioPercent: 25 }),
    );
    const monoIn = [new Float32Array(QUANTUM).fill(0.4)];
    let out = makeOutputStereo();
    for (let q = 0; q < 80; q += 1) {
      out = makeOutputStereo();
      monoCore.processQuantum(monoIn, monoIn, out);
    }
    expect(out[0]?.[QUANTUM - 1]).toBeCloseTo(0.2, 3);
    expect(out[1]?.[QUANTUM - 1]).toBeCloseTo(0.2, 3);
  });

  it('reset-mixer と dispose コマンドを正しく処理する', () => {
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ ratioPercent: 80, targetLevelDb: -24 }),
    );
    feedChannelSeconds(core, 1, -14);

    core.handleCommand({ type: 'reset-mixer' });
    const { snapshots } = feedChannelSeconds(core, 0.04, -85);
    const latest = snapshots[snapshots.length - 1];
    expect(latest?.mixerAutoDb).toBe(0);

    expect(core.isDisposed()).toBe(false);
    core.handleCommand({ type: 'dispose' });
    expect(core.isDisposed()).toBe(true);
    const input = makeConstantStereo(0.1);
    expect(core.processQuantum(input, input, makeOutputStereo())).toBeNull();
  });
});

describe('TabChannelCore: タブごとのコンプレッサーを通した後の音を揃える', () => {
  it('自動補正は、圧縮前ではなく圧縮後の音量を目標の音量に揃える', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ targetLevelDb: -24 }));
    const { lastSnapshot, lastOutput } = feedChannelSeconds(core, 2, -10, { compressedDb: -20 });

    expect(lastSnapshot?.mixerAutoDb).toBeCloseTo(-4, 1);
    expect(outputLevelDb(lastOutput)).toBeCloseTo(-24, 1);
  });

  it('圧縮の掛かり方が違うタブ同士でも、出力の音量が揃う', () => {
    const loud = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ tabId: 1 }));
    const quiet = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ tabId: 2 }));
    const loudResult = feedChannelSeconds(loud, 8, -5, { compressedDb: -14 });
    const quietResult = feedChannelSeconds(quiet, 8, -28, { compressedDb: -28 });

    expect(outputLevelDb(loudResult.lastOutput)).toBeCloseTo(
      outputLevelDb(quietResult.lastOutput),
      1,
    );
  });

  it('手動 Makeup は揃える音量に含めず、揃えた後の音量に加算する', () => {
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ targetLevelDb: -24, manualMakeupGainDb: -4 }),
    );
    const { lastSnapshot, lastOutput } = feedChannelSeconds(core, 2, -20);

    expect(lastSnapshot?.mixerAutoDb).toBeCloseTo(-4, 1);
    expect(outputLevelDb(lastOutput)).toBeCloseTo(-28, 1);
  });

  it('自動追従が OFF でも、手動 Makeup は圧縮後の音に掛かる', () => {
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ autoBalance: false, manualMakeupGainDb: 3 }),
    );
    const { lastSnapshot, lastOutput } = feedChannelSeconds(core, 2, -20, { compressedDb: -26 });

    expect(lastSnapshot?.mixerAutoDb).toBeNull();
    expect(outputLevelDb(lastOutput)).toBeCloseTo(-23, 1);
  });

  it('自動 Makeup は、先読み遅延があっても圧縮で下がった分を補い、ミキサーは補った後の音量を揃える', () => {
    const makeupOnly = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ autoBalance: false, autoMakeup: true }),
    );
    const makeupResult = feedChannelSeconds(makeupOnly, 14, -18, {
      compressedDb: -24,
      startsFromSilence: true,
    });
    expect(makeupResult.lastSnapshot?.autoMakeupDb).toBeCloseTo(6, 1);
    expect(outputLevelDb(makeupResult.lastOutput)).toBeCloseTo(-18, 1);

    const withMixer = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ autoBalance: true, autoMakeup: true, targetLevelDb: -24 }),
    );
    const mixerResult = feedChannelSeconds(withMixer, 40, -18, {
      compressedDb: -24,
      startsFromSilence: true,
    });
    expect(mixerResult.lastSnapshot?.autoMakeupDb).toBeCloseTo(6, 1);
    expect(mixerResult.lastSnapshot?.mixerAutoDb).toBeCloseTo(-6, 1);
    expect(outputLevelDb(mixerResult.lastOutput)).toBeCloseTo(-24, 1);
  });

  it('音が出ているかの判定には圧縮前の音量を使い、圧縮後だけがゲートを超えても補正しない', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ targetLevelDb: -24 }));
    const { lastSnapshot } = feedChannelSeconds(core, 3, -85, { compressedDb: -40 });

    expect(lastSnapshot?.mixerAutoDb).toBe(0);
    expect(lastSnapshot?.fullSilenceSec).toBeGreaterThan(2.9);
  });

  it('鳴り始めに圧縮後の音が 6 ms 遅れて届いても、初期音量を低く見積もらない', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ targetLevelDb: -24 }));
    const { lastSnapshot } = feedChannelSeconds(core, 0.2, -14, { startsFromSilence: true });

    expect(Math.abs((lastSnapshot?.mixerAutoDb ?? Number.NaN) - (-10))).toBeLessThan(0.1);
  });

  it.each([0.1, 0.5, 1])('Attack が遅く、圧縮が掛かりきるまで %f 秒かかっても、12 秒後には目標の 1 dB 以内で鳴る', (attackSec) => {
    const curveShape: CurveShapeParams = { threshold: -40, knee: 10, ratio: 12 };
    const targetLevelDb = -34;
    const core = new TabChannelCore(
      SAMPLE_RATE,
      // 圧縮が掛かりきるまでの時間は、Attack の 4 倍とみなしている
      createChannelOptions({ targetLevelDb, curveShape, attackMs: (attackSec * 1000) / 4 }),
    );
    feedChannelSeconds(core, 1, -100);
    const sourceDb = -14;
    const settledDb = computeOutputDb(sourceDb, curveShape);
    expect(sourceDb - settledDb).toBeGreaterThan(15);
    const stepCount = 20;
    for (let step = 0; step < stepCount; step += 1) {
      const compressedDb = sourceDb + ((settledDb - sourceDb) * step) / stepCount;
      feedChannelSeconds(core, attackSec / stepCount, sourceDb, { compressedDb });
    }
    const { lastOutput } = feedChannelSeconds(core, 12 - attackSec, sourceDb, {
      compressedDb: settledDb,
    });
    const reachableDb = Math.min(targetLevelDb, settledDb + 6);
    expect(Math.abs(outputLevelDb(lastOutput) - reachableDb)).toBeLessThan(1);
  });

  // 音量が変わらない音 (-14 dB) を、圧縮が attackSec 秒かけて fromDb から toDb まで掛かっていくように流し、
  // 続けて restSec 秒流す
  const feedWhileCompressing = (
    core: TabChannelCore,
    fromDb: number,
    toDb: number,
    attackSec: number,
    restSec: number,
  ): TabChannelWorkletSnapshot[] => {
    const stepCount = 20;
    const snapshots: TabChannelWorkletSnapshot[] = [];
    for (let step = 0; step < stepCount; step += 1) {
      const compressedDb = fromDb + ((toDb - fromDb) * step) / stepCount;
      snapshots.push(...feedChannelSeconds(core, attackSec / stepCount, -14, { compressedDb }).snapshots);
    }
    snapshots.push(...feedChannelSeconds(core, restSec, -14, { compressedDb: toDb }).snapshots);
    return snapshots;
  };

  it.each([2, 61])('Attack が遅いタブを %i 秒止めて再開しても、3 秒後には目標の 1 dB 以内で鳴る', (silentSec) => {
    const curveShape: CurveShapeParams = { threshold: -40, knee: 10, ratio: 12 };
    const settledDb = computeOutputDb(-14, curveShape);
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ targetLevelDb: -40, curveShape, attackMs: 1000 }),
    );
    feedWhileCompressing(core, -14, settledDb, 1, 10);
    feedChannelSeconds(core, silentSec, -100);
    const snapshots = feedWhileCompressing(core, -14, settledDb, 1, 2);
    expect(Math.abs((snapshots.at(-1)?.outRmsDb ?? Number.NaN) - -40)).toBeLessThan(1);
  });

  it.each([
    { autoBalance: true, autoMakeup: false },
    { autoBalance: true, autoMakeup: true },
    { autoBalance: false, autoMakeup: true },
  ])('Attack が遅いタブで再生中に圧縮を強めても、掛かりきるまでの間に音量が 1 dB を超えて上がらない (%o)', (overrides) => {
    const curveShape: CurveShapeParams = { threshold: -34, knee: 0, ratio: 6 };
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ ...overrides, attackMs: 1000 }),
    );
    const before = outputLevelDb(feedChannelSeconds(core, 8, -14).lastOutput);
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 1000,
      autoMakeup: overrides.autoMakeup,
      manualMakeupGainDb: 0,
      curveShape,
    });
    const snapshots = feedWhileCompressing(core, -14, computeOutputDb(-14, curveShape), 1, 4);
    expect(Math.max(...snapshots.map((snapshot) => snapshot.outRmsDb))).toBeLessThan(before + 1);
    // 自動追従が OFF のときは、自動 Makeup の上限 (+12 dB) までしか補わない
    const reachableDb = overrides.autoBalance
      ? before
      : Math.min(before, computeOutputDb(-14, curveShape) + 12);
    expect(snapshots.at(-1)?.outRmsDb).toBeGreaterThan(reachableDb - 1);
  });

  it('Attack が遅く、圧縮がカーブどおりには掛からない音を止めて再開しても、目標を 1 dB 以上は上回らない', () => {
    const curveShape: CurveShapeParams = { threshold: -40, knee: 10, ratio: 12 };
    // 強弱のある音では、静的カーブの出力より圧縮後の音量が大きいまま落ち着く
    const compressedDb = -24;
    expect(computeOutputDb(-14, curveShape)).toBeLessThan(compressedDb - 5);
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ curveShape, attackMs: 1000 }),
    );
    feedChannelSeconds(core, 2.5, -14, { compressedDb });
    feedChannelSeconds(core, 1.5, -100);
    const { snapshots } = feedChannelSeconds(core, 6, -14, { compressedDb });
    expect(Math.max(...snapshots.map((snapshot) => snapshot.outRmsDb))).toBeLessThan(-24 + 1);
  });

  it.each([
    { compressedDb: -20, silentSec: 0 },
    { compressedDb: -20, silentSec: 2 },
    { compressedDb: -40, silentSec: 0 },
  ])('実際の圧縮量がカーブと違う音でも、圧縮をやめた 1 秒後には目標の 1 dB 以内に戻る (%o)', ({ compressedDb, silentSec }) => {
    const curveShape: CurveShapeParams = { threshold: -34, knee: 0, ratio: 4 };
    const targetLevelDb = -34;
    expect(Math.abs(computeOutputDb(-14, curveShape) - compressedDb)).toBeGreaterThan(5);
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ curveShape, targetLevelDb, attackMs: 200 }),
    );
    feedChannelSeconds(core, 25, -14, { compressedDb });
    feedChannelSeconds(core, silentSec, -100);
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 200,
      autoMakeup: false,
      manualMakeupGainDb: 0,
      curveShape: NO_COMPRESSION,
    });
    const { lastOutput } = feedChannelSeconds(core, 1, -14);
    expect(Math.abs(outputLevelDb(lastOutput) - targetLevelDb)).toBeLessThan(1);
  });

  it('カーブより 3 dB 大きく圧縮される音で圧縮を強めても、目標を 1 dB 以上は上回らない', () => {
    const light: CurveShapeParams = { threshold: -18, knee: 0, ratio: 4 };
    const strong: CurveShapeParams = { threshold: -30, knee: 0, ratio: 10 };
    // 目標の音量を下げ、補正が上限 (+6 dB) に当たらないようにする
    const targetLevelDb = -38;
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ curveShape: light, targetLevelDb }));
    feedChannelSeconds(core, 25, -14, { compressedDb: computeOutputDb(-14, light) - 3 });
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 5,
      autoMakeup: false,
      manualMakeupGainDb: 0,
      curveShape: strong,
    });
    const { snapshots } = feedChannelSeconds(core, 3, -14, {
      compressedDb: computeOutputDb(-14, strong) - 3,
    });
    expect(Math.max(...snapshots.map((snapshot) => snapshot.outRmsDb))).toBeLessThan(targetLevelDb + 1);
  });

  it('小さくなる向きの保留中に圧縮をやめても、元の音量に戻ると 1 秒後には目標の 1 dB 以内で鳴る', () => {
    const curveShape: CurveShapeParams = { threshold: -34, knee: 0, ratio: 4 };
    const targetLevelDb = -34;
    // Attack が遅く、カーブほどには圧縮されない音
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ curveShape, targetLevelDb, attackMs: 200 }),
    );
    feedChannelSeconds(core, 25, -14, { compressedDb: -20 });
    feedChannelSeconds(core, 1, -36, { compressedDb: -36 });
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 200,
      autoMakeup: false,
      manualMakeupGainDb: 0,
      curveShape: NO_COMPRESSION,
    });
    const { lastOutput } = feedChannelSeconds(core, 1, -14);
    expect(Math.abs(outputLevelDb(lastOutput) - targetLevelDb)).toBeLessThan(1);
  });

  it('Attack が遅いタブで、長い無音の間に圧縮を強めても、再開した 3 秒後には目標の 1 dB 以内で鳴る', () => {
    const curveShape: CurveShapeParams = { threshold: -40, knee: 10, ratio: 12 };
    const settledDb = computeOutputDb(-14, curveShape);
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ targetLevelDb: -40, attackMs: 1000 }),
    );
    feedChannelSeconds(core, 5, -14);
    feedChannelSeconds(core, 61, -100);
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 1000,
      autoMakeup: false,
      manualMakeupGainDb: 0,
      curveShape,
    });
    feedChannelSeconds(core, 0.1, -100);
    const snapshots = feedWhileCompressing(core, -14, settledDb, 1, 2);
    expect(Math.abs((snapshots.at(-1)?.outRmsDb ?? Number.NaN) - -40)).toBeLessThan(1);
  });

  it('Attack が遅いタブで、止まっている間に圧縮を強めても、再開した後に目標を 1 dB 以上は上回り続けない', () => {
    const curveShape: CurveShapeParams = { threshold: -40, knee: 10, ratio: 12 };
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ attackMs: 1000 }));
    feedChannelSeconds(core, 10, -14);
    feedChannelSeconds(core, 2, -100);
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 1000,
      autoMakeup: false,
      manualMakeupGainDb: 0,
      curveShape,
    });
    // 大きすぎる分は、下げる向きの速さの上限 (1 秒に 3 dB) で下がる
    feedChannelSeconds(core, 5, -14, { compressedDb: -20 });
    const { snapshots } = feedChannelSeconds(core, 4, -14, { compressedDb: -20 });
    expect(Math.max(...snapshots.map((snapshot) => snapshot.outRmsDb))).toBeLessThan(-24 + 1);
  });

  it('set-compressor コマンドで、手動 Makeup と自動 Makeup を切り替える', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ autoBalance: false }));
    expect(feedChannelSeconds(core, 1, -20).lastSnapshot?.autoMakeupDb).toBeNull();

    core.handleCommand({ type: 'set-compressor', attackMs: 5, autoMakeup: false, manualMakeupGainDb: 6, curveShape: NO_COMPRESSION });
    expect(outputLevelDb(feedChannelSeconds(core, 3, -20).lastOutput)).toBeCloseTo(-14, 1);

    core.handleCommand({ type: 'set-compressor', attackMs: 5, autoMakeup: true, manualMakeupGainDb: 0, curveShape: NO_COMPRESSION });
    const { lastSnapshot, lastOutput } = feedChannelSeconds(core, 14, -20, { compressedDb: -25 });
    expect(lastSnapshot?.autoMakeupDb).toBeCloseTo(5, 1);
    expect(outputLevelDb(lastOutput)).toBeCloseTo(-20, 1);

    core.handleCommand({ type: 'set-compressor', attackMs: 5, autoMakeup: false, manualMakeupGainDb: 0, curveShape: NO_COMPRESSION });
    expect(feedChannelSeconds(core, 1, -20).lastSnapshot?.autoMakeupDb).toBeNull();
  });

  it('スナップショットに圧縮前と出力の音量を入れ、1 サンプルだけのピークも取りこぼさない', () => {
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ autoBalance: false, manualMakeupGainDb: 0 }),
    );
    const snapshots: TabChannelWorkletSnapshot[] = [];
    for (let q = 0; q < Math.round(SAMPLE_RATE / QUANTUM); q += 1) {
      const source = makeConstantStereo(dbToLinear(-30));
      const compressed = makeConstantStereo(dbToLinear(-36));
      if (q === 2) {
        source[0]?.fill(-dbToLinear(-6), 10, 11);
        compressed[0]?.fill(-dbToLinear(-12), 10, 11);
      }
      const snap = core.processQuantum(compressed, source, makeOutputStereo());
      if (snap !== null) snapshots.push(snap);
    }

    expect(snapshots[0]?.inPeakDb).toBeCloseTo(-6, 3);
    expect(snapshots[0]?.outPeakDb).toBeCloseTo(-12, 1);
    const latest = snapshots[snapshots.length - 1];
    expect(latest?.inRmsDb).toBeCloseTo(-30, 1);
    expect(latest?.inPeakDb).toBeCloseTo(-30, 1);
    expect(latest?.outRmsDb).toBeCloseTo(-36, 1);
    expect(latest?.outPeakDb).toBeCloseTo(-36, 1);
  });
});

describe('TabChannelCore: 再生中にコンプレッサーの設定を変えたとき', () => {
  const WEAK_CURVE: CurveShapeParams = { threshold: -10, knee: 10, ratio: 2 };
  const STRONG_CURVE: CurveShapeParams = { threshold: -32, knee: 10, ratio: 12 };
  const TARGET_LEVEL_DB = -24;

  // sourceDb の音を、カーブ curveShape のコンプレッサーに通したときの音量で seconds 秒流す
  const feedCompressed = (
    core: TabChannelCore,
    seconds: number,
    sourceDb: number,
    curveShape: CurveShapeParams,
  ): ChannelFeedResult =>
    feedChannelSeconds(core, seconds, sourceDb, {
      compressedDb: computeOutputDb(sourceDb, curveShape),
    });

  const setCurve = (core: TabChannelCore, curveShape: CurveShapeParams): void => {
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 5,
      autoMakeup: false,
      manualMakeupGainDb: 0,
      curveShape,
    });
  };

  const maxOutputDb = (snapshots: readonly TabChannelWorkletSnapshot[]): number =>
    Math.max(...snapshots.map((snapshot) => snapshot.outRmsDb));

  it('圧縮を強めて圧縮後の音量が 5 dB を超えて下がっても、1.5 秒後には目標の 1 dB 以内に戻る', () => {
    const sourceDb = -14;
    expect(
      computeOutputDb(sourceDb, WEAK_CURVE) - computeOutputDb(sourceDb, STRONG_CURVE),
    ).toBeGreaterThan(6);
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ curveShape: WEAK_CURVE }));
    feedCompressed(core, 5, sourceDb, WEAK_CURVE);

    setCurve(core, STRONG_CURVE);
    const { lastOutput } = feedCompressed(core, 1.5, sourceDb, STRONG_CURVE);
    expect(Math.abs(outputLevelDb(lastOutput) - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  it('圧縮を弱めて圧縮後の音量が 5 dB を超えて上がっても、0.3 秒後から目標を 1 dB 以上は上回らない', () => {
    const sourceDb = -14;
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ curveShape: STRONG_CURVE }));
    feedCompressed(core, 12, sourceDb, STRONG_CURVE);

    setCurve(core, WEAK_CURVE);
    feedCompressed(core, 0.3, sourceDb, WEAK_CURVE);
    const { snapshots, lastOutput } = feedCompressed(core, 15, sourceDb, WEAK_CURVE);
    expect(maxOutputDb(snapshots)).toBeLessThan(TARGET_LEVEL_DB + 1);
    expect(Math.abs(outputLevelDb(lastOutput) - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  it('悲鳴の途中で圧縮を強めても、悲鳴の後 3 秒以内に目標の 1 dB 以内に戻る', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ curveShape: WEAK_CURVE }));
    feedCompressed(core, 8, -22, WEAK_CURVE);
    feedCompressed(core, 1, -2, WEAK_CURVE);

    setCurve(core, STRONG_CURVE);
    feedCompressed(core, 1, -2, STRONG_CURVE);
    const { lastOutput } = feedCompressed(core, 3, -22, STRONG_CURVE);
    const reachableDb = Math.min(TARGET_LEVEL_DB, computeOutputDb(-22, STRONG_CURVE) + 6);
    expect(Math.abs(outputLevelDb(lastOutput) - reachableDb)).toBeLessThan(1);
  });

  it('短い大きな音の途中で圧縮を強めても、元の音量に戻った後に目標を 1 dB 以上は上回らない', () => {
    // -16 dB の音は圧縮せず、大きな音だけを圧縮するカーブから変える
    const before: CurveShapeParams = { threshold: -8, knee: 0, ratio: 9 };
    const after: CurveShapeParams = { threshold: -26, knee: 11, ratio: 11 };
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ curveShape: before }));
    feedCompressed(core, 5, -16, before);
    feedCompressed(core, 0.6, -1, before);
    setCurve(core, after);
    const { lastOutput } = feedCompressed(core, 2.5, -16, after);
    expect(outputLevelDb(lastOutput)).toBeLessThan(TARGET_LEVEL_DB + 1);
  });

  it('補正が上限で止まるほど圧縮を強めてから元に戻しても、1 秒後には目標の 1 dB 以内に戻る', () => {
    const sourceDb = -20;
    const veryStrong: CurveShapeParams = { threshold: -50, knee: 10, ratio: 20 };
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ curveShape: WEAK_CURVE }));
    feedCompressed(core, 5, sourceDb, WEAK_CURVE);

    setCurve(core, veryStrong);
    const strengthened = feedCompressed(core, 2, sourceDb, veryStrong);
    expect(strengthened.lastSnapshot?.mixerAutoDb).toBeCloseTo(6, 1);

    setCurve(core, WEAK_CURVE);
    const { lastOutput } = feedCompressed(core, 1, sourceDb, WEAK_CURVE);
    expect(Math.abs(outputLevelDb(lastOutput) - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  // sourceDb の音を鳴らした後の無音 silentSec 秒の間に、圧縮のカーブを curveShapes の順に変え、
  // 最後のカーブで再開した 1 秒後の出力の音量を返す
  const outputDbAfterResume = (
    silentSec: number,
    sourceDb: number,
    curveShapes: readonly [CurveShapeParams, ...CurveShapeParams[]],
  ): number => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ curveShape: WEAK_CURVE }));
    feedCompressed(core, 5, sourceDb, WEAK_CURVE);
    feedChannelSeconds(core, silentSec, -100);
    let current = WEAK_CURVE;
    for (const curveShape of curveShapes) {
      current = curveShape;
      setCurve(core, current);
      feedChannelSeconds(core, 0.1, -100);
    }
    return outputLevelDb(feedCompressed(core, 1, sourceDb, current).lastOutput);
  };

  it('1 分以上無音の間に圧縮を強めても、再開した 1 秒後には目標の 1 dB 以内で鳴る', () => {
    const slightlyStronger: CurveShapeParams = { threshold: -20, knee: 10, ratio: 6 };
    expect(computeOutputDb(-8, WEAK_CURVE) - computeOutputDb(-8, slightlyStronger)).toBeGreaterThan(4);
    const outputDb = outputDbAfterResume(61, -8, [slightlyStronger]);
    expect(Math.abs(outputDb - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  it.each([5, 61])('%i 秒の無音の間に圧縮を強めてから元に戻しても、再開した 1 秒後には目標の 1 dB 以内で鳴る', (silentSec) => {
    const outputDb = outputDbAfterResume(silentSec, -20, [STRONG_CURVE, WEAK_CURVE]);
    expect(Math.abs(outputDb - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  // -24 dB の音を 8 dB ほど下げる圧縮カーブ。下がる分は自動 Makeup の範囲 (±12 dB) に収まる
  const MAKEUP_CURVE: CurveShapeParams = { threshold: -34, knee: 0, ratio: 6 };

  // 自動 Makeup を ON にして sourceDb の音を鳴らし、無音 silentSec 秒の間に圧縮のカーブを before から after に
  // 変え、再開した 1 秒後のスナップショットを返す
  const resumeWithAutoMakeup = (
    silentSec: number,
    sourceDb: number,
    before: CurveShapeParams,
    after: CurveShapeParams,
    overrides: Partial<TabChannelProcessorOptions> = {},
  ): TabChannelWorkletSnapshot | undefined => {
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ autoMakeup: true, curveShape: before, ...overrides }),
    );
    feedCompressed(core, 20, sourceDb, before);
    feedChannelSeconds(core, silentSec, -100);
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 5,
      autoMakeup: true,
      manualMakeupGainDb: 0,
      curveShape: after,
    });
    return feedCompressed(core, 1, sourceDb, after).lastSnapshot;
  };

  it.each([0, 5, 61])('自動 Makeup が ON なら、%i 秒の無音の後に圧縮を強めて再開しても、1 秒後には目標の 1 dB 以内で鳴る', (silentSec) => {
    expect(-24 - computeOutputDb(-24, MAKEUP_CURVE)).toBeGreaterThan(5);
    const snapshot = resumeWithAutoMakeup(silentSec, -24, NO_COMPRESSION, MAKEUP_CURVE);
    expect(Math.abs((snapshot?.outRmsDb ?? Number.NaN) - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  it.each([0, 5, 61])('自動 Makeup が ON なら、%i 秒の無音の後に圧縮を弱めて再開しても、1 秒後には目標の 1 dB 以内で鳴る', (silentSec) => {
    const snapshot = resumeWithAutoMakeup(silentSec, -24, MAKEUP_CURVE, NO_COMPRESSION);
    expect(Math.abs((snapshot?.outRmsDb ?? Number.NaN) - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  it.each([0, 5, 61])('自動 Makeup が上限で止まるほど強い圧縮を、%i 秒の無音の後に弱めて再開しても、1 秒後には目標の 1 dB 以内で鳴る', (silentSec) => {
    const veryStrong: CurveShapeParams = { threshold: -45, knee: 0, ratio: 15 };
    expect(-14 - computeOutputDb(-14, veryStrong)).toBeGreaterThan(20);
    const snapshot = resumeWithAutoMakeup(silentSec, -14, veryStrong, NO_COMPRESSION);
    expect(Math.abs((snapshot?.outRmsDb ?? Number.NaN) - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  it.each([5, 61])('%i 秒の無音の間に、自動 Makeup を ON にして圧縮も強めても、再開した 1 秒後には目標の 1 dB 以内で鳴る', (silentSec) => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    feedCompressed(core, 5, -24, NO_COMPRESSION);
    feedChannelSeconds(core, silentSec, -100);
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 5,
      autoMakeup: true,
      manualMakeupGainDb: 0,
      curveShape: MAKEUP_CURVE,
    });
    const { lastOutput } = feedCompressed(core, 1, -24, MAKEUP_CURVE);
    expect(Math.abs(outputLevelDb(lastOutput) - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  it('長い無音の間に圧縮を変え、前より大きい音で再開しても、1 秒後には目標の 1 dB 以内で鳴る', () => {
    const slightlyWeaker: CurveShapeParams = { threshold: -34, knee: 0, ratio: 2 };
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ autoMakeup: true, curveShape: slightlyWeaker }),
    );
    // -36 dB の音は圧縮されないので、自動 Makeup は 0 dB で落ち着く
    feedCompressed(core, 14, -36, slightlyWeaker);
    feedChannelSeconds(core, 61, -100);
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 5,
      autoMakeup: true,
      manualMakeupGainDb: 0,
      curveShape: MAKEUP_CURVE,
    });
    const { lastOutput } = feedCompressed(core, 1, -23, MAKEUP_CURVE);
    expect(Math.abs(outputLevelDb(lastOutput) - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  it('長い無音の間に圧縮を弱め、前より小さい音で再開しても、設定を変えなかったときより 1 dB 以上は小さくならない', () => {
    // 目標の音量を下げ、再開した直後の補正が上限 (0 dB) に当たらないようにする
    const outputDbAfterQuietResume = (after: CurveShapeParams): number => {
      const core = new TabChannelCore(
        SAMPLE_RATE,
        createChannelOptions({ autoMakeup: true, curveShape: MAKEUP_CURVE, targetLevelDb: -34 }),
      );
      feedCompressed(core, 14, -20, MAKEUP_CURVE);
      feedChannelSeconds(core, 61, -100);
      core.handleCommand({
        type: 'set-compressor',
        attackMs: 5,
        autoMakeup: true,
        manualMakeupGainDb: 0,
        curveShape: after,
      });
      return outputLevelDb(feedCompressed(core, 2, -36, after).lastOutput);
    };
    expect(outputDbAfterQuietResume(NO_COMPRESSION)).toBeGreaterThan(
      outputDbAfterQuietResume(MAKEUP_CURVE) - 1,
    );
  });

  it.each([5, 61])('%i 秒の無音の間に、圧縮を強めてから自動 Makeup を ON にしても、再開した 1 秒後には目標の 1 dB 以内で鳴る', (silentSec) => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    feedCompressed(core, 5, -24, NO_COMPRESSION);
    feedChannelSeconds(core, silentSec, -100);
    setCurve(core, MAKEUP_CURVE);
    feedChannelSeconds(core, 0.1, -100);
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 5,
      autoMakeup: true,
      manualMakeupGainDb: 0,
      curveShape: MAKEUP_CURVE,
    });
    const { lastOutput } = feedCompressed(core, 1, -24, MAKEUP_CURVE);
    expect(Math.abs(outputLevelDb(lastOutput) - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  it('無音の間に圧縮を強めて再開し、補正が上がる途中で元に戻しても、1 秒後には目標の 1 dB 以内に戻る', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    feedCompressed(core, 5, -24, NO_COMPRESSION);
    feedChannelSeconds(core, 5, -100);
    setCurve(core, MAKEUP_CURVE);
    feedCompressed(core, 2, -24, MAKEUP_CURVE);
    setCurve(core, NO_COMPRESSION);
    const { lastOutput } = feedCompressed(core, 1, -24, NO_COMPRESSION);
    expect(Math.abs(outputLevelDb(lastOutput) - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  it('音が止まった直後に自動 Makeup を ON にしても、値を平均の音量から求める', () => {
    const veryStrong: CurveShapeParams = { threshold: -45, knee: 0, ratio: 15 };
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ curveShape: veryStrong }));
    feedCompressed(core, 14, -24, veryStrong);
    feedChannelSeconds(core, 1, -100);
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 5,
      autoMakeup: true,
      manualMakeupGainDb: 0,
      curveShape: veryStrong,
    });
    const { lastOutput } = feedCompressed(core, 1, -24, veryStrong);
    const reachableDb = computeOutputDb(-24, veryStrong) + 12 + 6;
    expect(Math.abs(outputLevelDb(lastOutput) - Math.min(TARGET_LEVEL_DB, reachableDb))).toBeLessThan(1);
  });

  it('補正が上がる途中で短い大きな音が鳴り、その間に圧縮を弱めても、必要な補正より下げた値に戻さない', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    feedCompressed(core, 5, -24, NO_COMPRESSION);
    feedChannelSeconds(core, 5, -100);
    setCurve(core, MAKEUP_CURVE);
    feedCompressed(core, 2, -24, MAKEUP_CURVE);
    feedCompressed(core, 1, -2, MAKEUP_CURVE);
    setCurve(core, NO_COMPRESSION);
    feedCompressed(core, 0.5, -2, NO_COMPRESSION);
    const { lastOutput } = feedCompressed(core, 3, -24, NO_COMPRESSION);
    expect(Math.abs(outputLevelDb(lastOutput) - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  it('自動 Makeup が収束する前に、再生しながら圧縮を弱めても、1 秒後には目標の 1 dB 以内に戻る', () => {
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ autoMakeup: true, curveShape: MAKEUP_CURVE }),
    );
    feedCompressed(core, 0.5, -14, MAKEUP_CURVE);
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 5,
      autoMakeup: true,
      manualMakeupGainDb: 0,
      curveShape: NO_COMPRESSION,
    });
    const { lastSnapshot, lastOutput } = feedCompressed(core, 1, -14, NO_COMPRESSION);
    expect(lastSnapshot?.autoMakeupDb).toBeGreaterThan(-0.1);
    expect(Math.abs(outputLevelDb(lastOutput) - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  it('再生しながら自動 Makeup を ON にして圧縮も強めたときは、圧縮で下がる分だけをすぐに補う', () => {
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ autoBalance: false, curveShape: WEAK_CURVE }),
    );
    const before = outputLevelDb(feedCompressed(core, 5, -2, WEAK_CURVE).lastOutput);
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 5,
      autoMakeup: true,
      manualMakeupGainDb: 0,
      curveShape: { threshold: -14, knee: 10, ratio: 3 },
    });
    const { lastSnapshot } = feedCompressed(core, 0.1, -2, { threshold: -14, knee: 10, ratio: 3 });
    const shiftDb =
      computeOutputDb(-2, WEAK_CURVE) - computeOutputDb(-2, { threshold: -14, knee: 10, ratio: 3 });
    expect(before).toBeCloseTo(computeOutputDb(-2, WEAK_CURVE), 1);
    expect(lastSnapshot?.autoMakeupDb).toBeGreaterThan(shiftDb - 0.1);
    expect(lastSnapshot?.autoMakeupDb).toBeLessThan(shiftDb + 0.5);
  });

  it('再生中に自動 Makeup を ON にしたときは、0 dB から徐々に動かす', () => {
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ autoBalance: false, curveShape: MAKEUP_CURVE }),
    );
    feedCompressed(core, 5, -24, MAKEUP_CURVE);
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 5,
      autoMakeup: true,
      manualMakeupGainDb: 0,
      curveShape: MAKEUP_CURVE,
    });
    const { lastSnapshot } = feedCompressed(core, 0.2, -24, MAKEUP_CURVE);
    expect(lastSnapshot?.autoMakeupDb).toBeLessThan(2);
  });

  it.each([1, 5])('自動 Makeup が収束する前に止め、%i 秒後に圧縮を弱めても、再開した 1 秒後には目標の 1 dB 以内で鳴る', (silentSec) => {
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ autoMakeup: true, curveShape: MAKEUP_CURVE }),
    );
    feedCompressed(core, 0.3, -24, MAKEUP_CURVE);
    feedChannelSeconds(core, silentSec, -100);
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 5,
      autoMakeup: true,
      manualMakeupGainDb: 0,
      curveShape: NO_COMPRESSION,
    });
    const { lastSnapshot, lastOutput } = feedCompressed(core, 1, -24, NO_COMPRESSION);
    expect(lastSnapshot?.autoMakeupDb).toBeCloseTo(0, 1);
    expect(Math.abs(outputLevelDb(lastOutput) - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  it.each([0, 2])('長い無音の間に圧縮を弱め、%i 秒後に再開した直後も、元の音より大きくは鳴らさない', (waitSec) => {
    const veryStrong: CurveShapeParams = { threshold: -45, knee: 0, ratio: 15 };
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ autoMakeup: true, curveShape: veryStrong }),
    );
    feedCompressed(core, 14, -14, veryStrong);
    feedChannelSeconds(core, 61, -100);
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 5,
      autoMakeup: true,
      manualMakeupGainDb: 0,
      curveShape: NO_COMPRESSION,
    });
    feedChannelSeconds(core, waitSec, -100);
    const { snapshots } = feedCompressed(core, 0.3, -14, NO_COMPRESSION);
    expect(maxOutputDb(snapshots)).toBeLessThan(-14 + 0.5);
  });

  it('自動追従が OFF でも、カーブを変えた分は自動 Makeup がすぐに補い、出力は入力の音量から 1 dB 以上は離れない', () => {
    const snapshot = resumeWithAutoMakeup(0, -24, NO_COMPRESSION, MAKEUP_CURVE, { autoBalance: false });
    expect(Math.abs((snapshot?.outRmsDb ?? Number.NaN) - (-24))).toBeLessThan(1);
  });

  it.each([1, 61])('自動 Makeup がまだ計測していない %i 秒の無音の間に圧縮を弱めても、再開した後に自動 Makeup を下げない', (silentSec) => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ curveShape: MAKEUP_CURVE }));
    feedCompressed(core, 3, -14, MAKEUP_CURVE);
    feedChannelSeconds(core, silentSec, -100);
    // 無音の間に自動 Makeup を ON にし、少し置いてからカーブを変える
    for (const curveShape of [MAKEUP_CURVE, NO_COMPRESSION]) {
      core.handleCommand({
        type: 'set-compressor',
        attackMs: 5,
        autoMakeup: true,
        manualMakeupGainDb: 0,
        curveShape,
      });
      feedChannelSeconds(core, 0.1, -100);
    }
    const { lastSnapshot } = feedCompressed(core, 0.5, -14, NO_COMPRESSION);
    expect(lastSnapshot?.autoMakeupDb).toBeCloseTo(0, 1);
  });

  it('長い無音の間に圧縮を強めてからミキサーをリセットしても、再開した 1 秒後には目標の 1 dB 以内で鳴る', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ autoMakeup: true }));
    feedCompressed(core, 5, -24, NO_COMPRESSION);
    feedChannelSeconds(core, 61, -100);
    core.handleCommand({
      type: 'set-compressor',
      attackMs: 5,
      autoMakeup: true,
      manualMakeupGainDb: 0,
      curveShape: MAKEUP_CURVE,
    });
    core.handleCommand({ type: 'reset-mixer' });
    const { lastOutput } = feedCompressed(core, 1, -24, MAKEUP_CURVE);
    expect(Math.abs(outputLevelDb(lastOutput) - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  it('自動 Makeup を ON から OFF にしても、1.5 秒後には目標の 1 dB 以内に戻る', () => {
    const options = { autoMakeup: true, manualMakeupGainDb: 0, curveShape: NO_COMPRESSION };
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions(options));
    const settled = feedChannelSeconds(core, 14, -14, { compressedDb: -24 });
    expect(settled.lastSnapshot?.autoMakeupDb).toBeCloseTo(10, 1);
    expect(outputLevelDb(settled.lastOutput)).toBeCloseTo(TARGET_LEVEL_DB, 1);

    core.handleCommand({ type: 'set-compressor', attackMs: 5, ...options, autoMakeup: false });
    const { lastOutput } = feedChannelSeconds(core, 1.5, -14, { compressedDb: -24 });
    expect(Math.abs(outputLevelDb(lastOutput) - TARGET_LEVEL_DB)).toBeLessThan(1);
  });

  it('自動 Makeup が収束するまでの間も、出力は目標を 1 dB 以上は上回らない', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ autoMakeup: true }));
    feedChannelSeconds(core, 0.3, -14, { compressedDb: -24 });
    const { snapshots } = feedChannelSeconds(core, 14, -14, { compressedDb: -24 });
    expect(maxOutputDb(snapshots)).toBeLessThan(TARGET_LEVEL_DB + 1);
  });

  it('長い無音から再開した後の 10 秒の間は、自動 Makeup が揺れても音量を上げない', () => {
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ autoMakeup: true, curveShape: STRONG_CURVE }),
    );
    feedCompressed(core, 8, -8, STRONG_CURVE);
    feedChannelSeconds(core, 61, -100);
    // 自動 Makeup とミキサーの補正の合計 (圧縮後の音に掛かるゲイン)
    const totalGainDb = ({ lastSnapshot }: ChannelFeedResult): number =>
      (lastSnapshot?.autoMakeupDb ?? Number.NaN) + (lastSnapshot?.mixerAutoDb ?? Number.NaN);

    const first = totalGainDb(feedCompressed(core, 0.5, -36, STRONG_CURVE));
    let last = first;
    for (let count = 0; count < 9; count += 1) {
      feedCompressed(core, 0.5, -20, STRONG_CURVE);
      last = totalGainDb(feedCompressed(core, 0.5, -36, STRONG_CURVE));
    }
    expect(last - first).toBeLessThan(0.5);
  });

  it('カーブが同じ通知を 30 ms ごとに送り続けても、出力は変わらない', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    const before = outputLevelDb(feedChannelSeconds(core, 8, -30).lastOutput);
    expect(before).toBeCloseTo(TARGET_LEVEL_DB, 1);

    for (let count = 0; count < 33; count += 1) {
      setCurve(core, NO_COMPRESSION);
      const { lastOutput } = feedChannelSeconds(core, 0.03, -30);
      expect(outputLevelDb(lastOutput)).toBeCloseTo(before, 2);
    }
  });

  it('設定を変えずに音源が静かになったときは、これまでどおり補正を上げるまで保留する', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    feedChannelSeconds(core, 5, -20);
    const { lastSnapshot } = feedChannelSeconds(core, 9, -32);
    expect(lastSnapshot?.mixerAutoDb).toBeLessThan(-3);
  });
});

describe('TabChannelCore: ミキサーのゲインを滑らかに変える', () => {
  // スナップショット (約 30 Hz) のミキサーのゲインが、0.1 秒の間に変わる量の最大 (dB)
  const maxChangePer100Ms = (snapshots: readonly TabChannelWorkletSnapshot[]): number => {
    const gains = snapshots.map((snapshot) => snapshot.mixerAutoDb ?? Number.NaN);
    return Math.max(...gains.slice(3).map((gainDb, index) => Math.abs(gainDb - (gains[index] ?? Number.NaN))));
  };
  const lastGainDb = (snapshots: readonly TabChannelWorkletSnapshot[]): number =>
    snapshots.at(-1)?.mixerAutoDb ?? Number.NaN;

  it('1 秒の悲鳴 (+20 dB) では、下げる向きも戻す向きも 0.1 秒に 0.35 dB までで、合計 4 dB までしか動かない', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    const before = lastGainDb(feedChannelSeconds(core, 8, -24).snapshots);
    const { snapshots: during } = feedChannelSeconds(core, 1, -4);
    const { snapshots: after } = feedChannelSeconds(core, 6, -24);
    const all = [...during, ...after];
    expect(maxChangePer100Ms(all)).toBeLessThan(0.35);
    expect(Math.min(...all.map((snapshot) => snapshot.mixerAutoDb ?? Number.NaN))).toBeGreaterThan(before - 4);
    expect(Math.abs(lastGainDb(after) - before)).toBeLessThan(0.5);
  });

  it('1 秒の悲鳴の直後に 2.5 秒の無音が続いても、補正は合計 4 dB までしか下がらない', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    const before = lastGainDb(feedChannelSeconds(core, 10, -24).snapshots);
    feedChannelSeconds(core, 1, -4);
    feedChannelSeconds(core, 2.5, -100);
    const { snapshots } = feedChannelSeconds(core, 0.2, -24);
    expect(before - lastGainDb(snapshots)).toBeLessThan(4);
  });

  it('大きな音の後に、元より 10 dB 大きい音量で落ち着いたときも、5 秒後には目標の 1 dB 以内になる', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    feedChannelSeconds(core, 10, -30);
    feedChannelSeconds(core, 1, 0);
    const { lastOutput } = feedChannelSeconds(core, 5, -20);
    expect(Math.abs(outputLevelDb(lastOutput) - -24)).toBeLessThan(1);
  });

  it('静かな区間の保留中に目標の音量を下げたときも、3 秒後には 6 dB 下がる', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    feedChannelSeconds(core, 10, -24);
    const before = lastGainDb(feedChannelSeconds(core, 2, -34).snapshots);
    core.handleCommand({ type: 'set-mixer-settings', autoBalance: true, targetLevelDb: -44 });
    const { snapshots } = feedChannelSeconds(core, 3, -34);
    expect(before - lastGainDb(snapshots)).toBeGreaterThan(6);
  });

  it('音源が 15 dB 大きくなったまま続くと、0.1 秒に 0.35 dB までの速さで下げ、6.5 秒後には目標の 1 dB 以内になる', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    feedChannelSeconds(core, 8, -24);
    const { snapshots, lastOutput } = feedChannelSeconds(core, 6.5, -9);
    expect(maxChangePer100Ms(snapshots)).toBeLessThan(0.35);
    expect(Math.abs(outputLevelDb(lastOutput) - -24)).toBeLessThan(1);
  });

  it('鳴り始めは、0.2 秒後に目標の 1 dB 以内に合わせる', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    feedChannelSeconds(core, 1, -100);
    const { lastOutput } = feedChannelSeconds(core, 0.2, -10);
    expect(Math.abs(outputLevelDb(lastOutput) - -24)).toBeLessThan(1);
  });

  it('1 分以上の無音の後に大きい音で再開したときも、0.2 秒後に目標の 1 dB 以内に合わせる', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    feedChannelSeconds(core, 5, -24);
    feedChannelSeconds(core, 61, -100);
    const { lastOutput } = feedChannelSeconds(core, 0.2, -10);
    expect(Math.abs(outputLevelDb(lastOutput) - -24)).toBeLessThan(1);
  });

  it('ほかのタブが鳴り始めたら、0.1 秒に 0.25 dB までの速さで配分を下げ、2 秒後には 3 dB 下がる', () => {
    const group = new MixerChannelGroup();
    const playing = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ tabId: 1 }), group);
    const starting = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ tabId: 2 }), group);
    const before = lastGainDb(feedChannelSeconds(playing, 5, -24).snapshots);
    const snapshots: TabChannelWorkletSnapshot[] = [];
    for (let q = 0; q < Math.round((2 * SAMPLE_RATE) / QUANTUM); q += 1) {
      const input = makeConstantStereo(dbToLinear(-24));
      starting.processQuantum(input, input, makeOutputStereo());
      const snapshot = playing.processQuantum(input, input, makeOutputStereo());
      if (snapshot !== null) snapshots.push(snapshot);
    }
    expect(maxChangePer100Ms(snapshots)).toBeLessThan(0.25);
    expect(lastGainDb(snapshots)).toBeCloseTo(before - 10 * Math.log10(2), 1);
  });

  it('自分の比率を変えたときは、配分をすぐに変える', () => {
    const group = new MixerChannelGroup();
    const own = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ tabId: 1, ratioPercent: 100 }), group);
    const other = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ tabId: 2 }), group);
    const feedBoth = (seconds: number): TabChannelWorkletSnapshot[] => {
      const snapshots: TabChannelWorkletSnapshot[] = [];
      for (let q = 0; q < Math.round((seconds * SAMPLE_RATE) / QUANTUM); q += 1) {
        const input = makeConstantStereo(dbToLinear(-24));
        other.processQuantum(input, input, makeOutputStereo());
        const snapshot = own.processQuantum(input, input, makeOutputStereo());
        if (snapshot !== null) snapshots.push(snapshot);
      }
      return snapshots;
    };
    // 100% (重み 2) と 50% (重み 1) では、自分の配分は 10 log10(4 / 5) = -0.97 dB
    expect(lastGainDb(feedBoth(5))).toBeCloseTo(10 * Math.log10(4 / 5), 1);
    own.handleCommand({ type: 'set-ratio', ratioPercent: 50 });
    expect(lastGainDb(feedBoth(0.05))).toBeCloseTo(-10 * Math.log10(2), 1);
  });
});

describe('TabChannelCore: 音圧で揃える', () => {
  const createKWeightedCore = (overrides: Partial<TabChannelProcessorOptions> = {}): TabChannelCore =>
    new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions(overrides),
      new MixerChannelGroup(),
      createKWeightedMeter(SAMPLE_RATE),
    );

  // RMS が levelDb の正弦波を seconds 秒流し、最後の 1 秒の出力の音圧 (K 特性を掛けたパワーの平均) を返す。
  // levelAt を渡すと、経過秒ごとに RMS を変える。
  const feedSine = (
    core: TabChannelCore,
    seconds: number,
    frequencyHz: number,
    levelAt: (sec: number) => number,
  ): number => {
    const measure = createKWeightedMeter(SAMPLE_RATE);
    const quanta = Math.round((seconds * SAMPLE_RATE) / QUANTUM);
    const lastSecondQuanta = Math.round(SAMPLE_RATE / QUANTUM);
    let sum = 0;
    for (let q = 0; q < quanta; q += 1) {
      const amp = Math.SQRT2 * dbToLinear(levelAt((q * QUANTUM) / SAMPLE_RATE));
      const samples = Float32Array.from(
        { length: QUANTUM },
        (_, i) => amp * Math.sin((2 * Math.PI * frequencyHz * (q * QUANTUM + i)) / SAMPLE_RATE),
      );
      const out = makeOutputStereo();
      core.processQuantum([samples, samples], [samples, samples], out);
      const power = measure(out);
      if (q >= quanta - lastSecondQuanta) sum += power;
    }
    return meanSquareToDb(sum / lastSecondQuanta);
  };

  it.each([60, 1000, 4000])('RMS が同じ %i Hz の正弦波を、同じ音圧に揃える', (frequencyHz) => {
    expect(feedSine(createKWeightedCore(), 8, frequencyHz, () => -20)).toBeCloseTo(-24, 0);
  });

  it('短い音が約 43 ms ごとに繰り返す音の鳴り始めでも、1 秒後に目標の 1 dB 以内で鳴る', () => {
    // 16 クォンタムのうち最初の 2 つだけが大きい音。40 ms の窓の音量はほぼ一定だが、クォンタムごとのパワーは
    // 50 dB 変わり、計測を始めるブロック (鳴り始めから 17 個後) は大きい音に当たる
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    feedChannelSeconds(core, 0.5, -100);
    const powers: number[] = [];
    for (let q = 0; q < Math.round(SAMPLE_RATE / QUANTUM); q += 1) {
      const input = makeConstantStereo(dbToLinear(q % 16 < 2 ? -10 : -60));
      const out = makeOutputStereo();
      core.processQuantum(input, input, out);
      powers.push(measureMultiChannelStats(out).meanSquare);
    }
    const tail = powers.slice(-48);
    const levelDb = meanSquareToDb(tail.reduce((sum, power) => sum + power, 0) / tail.length);
    expect(Math.abs(levelDb - -24)).toBeLessThan(1);
  });

  it('強弱のある音 (-14 dB と -26 dB が 0.1 秒ごと) も、同じ音圧に揃える', () => {
    const loudness = feedSine(createKWeightedCore(), 12, 1000, (sec) =>
      Math.floor(sec / 0.1) % 2 === 0 ? -14 : -26);
    expect(Math.abs(loudness - -24)).toBeLessThan(1);
  });

  it('強弱のある音の再生中に圧縮を強めても、0.5 秒後から目標の 2 dB 以内で鳴る', () => {
    const strong: CurveShapeParams = { threshold: -40, knee: 10, ratio: 12 };
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ targetLevelDb: -34 }));
    // -10 dB と -30 dB が 0.1 秒ごとに入れ替わる音を流し、0.2 秒ごとの出力の音量を返す
    const feedAlternating = (seconds: number, curveShape: CurveShapeParams): number[] => {
      const levels: number[] = [];
      for (let period = 0; period < Math.round(seconds / 0.2); period += 1) {
        const powers = [-10, -30].map((sourceDb) => {
          const compressedDb = computeOutputDb(sourceDb, curveShape);
          const { lastOutput } = feedChannelSeconds(core, 0.1, sourceDb, { compressedDb });
          return measureMultiChannelStats(lastOutput).meanSquare;
        });
        levels.push(meanSquareToDb((powers[0] + powers[1]) / 2));
      }
      return levels;
    };
    feedAlternating(20, NO_COMPRESSION);
    core.handleCommand({
      type: 'set-compressor',
      autoMakeup: false,
      manualMakeupGainDb: 0,
      curveShape: strong,
      attackMs: 5,
    });
    for (const levelDb of feedAlternating(5, strong).slice(3)) {
      expect(Math.abs(levelDb - -34)).toBeLessThan(2);
    }
  });

  it.each([
    { name: '強める', from: -10, to: -40 },
    { name: '弱める', from: -40, to: -10 },
  ])('再生中にスライダーを 2 秒かけて動かして圧縮を $name ときも、目標の 1 dB 以内で鳴り続ける', ({ from, to }) => {
    const curveAt = (threshold: number): CurveShapeParams => ({ threshold, knee: 10, ratio: 4 });
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ targetLevelDb: -30, curveShape: curveAt(from) }),
    );
    const feed = (seconds: number, curveShape: CurveShapeParams): number =>
      outputLevelDb(
        feedChannelSeconds(core, seconds, -8, { compressedDb: computeOutputDb(-8, curveShape) }).lastOutput,
      );
    feed(10, curveAt(from));
    const stepCount = 120;
    for (let step = 1; step <= stepCount; step += 1) {
      const curveShape = curveAt(from + ((to - from) * step) / stepCount);
      core.handleCommand({
        type: 'set-compressor',
        autoMakeup: false,
        manualMakeupGainDb: 0,
        curveShape,
        attackMs: 5,
      });
      feed(2 / stepCount, curveShape);
    }
    for (let sec = 0; sec < 5; sec += 1) {
      expect(Math.abs(feed(1, curveAt(to)) - -30)).toBeLessThan(1);
    }
  });

  const strong: CurveShapeParams = { threshold: -40, knee: 10, ratio: 12 };
  const strongFast = { curveShape: strong, attackMs: 5 };
  const strongSlow = { curveShape: strong, attackMs: 300 };
  const originalFast = { curveShape: NO_COMPRESSION, attackMs: 5 };
  const originalSlow = { curveShape: NO_COMPRESSION, attackMs: 300 };
  it.each([
    { name: '圧縮を強めて戻す', changes: [strongFast, originalFast] },
    { name: '圧縮を強め、Attack も遅くして戻す', changes: [strongFast, originalSlow] },
    { name: '圧縮を強め、Attack だけ遅くしてから戻す', changes: [strongFast, strongSlow, originalFast] },
    { name: '圧縮を強めて戻してから、Attack だけ速くして戻す', changes: [strongFast, originalFast, originalSlow, originalFast] },
  ])('強弱のある音を止めている間に、$name 操作を繰り返しても、再開した後の補正は変わらない', ({ changes }) => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ targetLevelDb: -30 }));
    const feedAlternating = (seconds: number): number => {
      let gainDb = Number.NaN;
      for (let period = 0; period < Math.round(seconds / 0.2); period += 1) {
        feedChannelSeconds(core, 0.1, -10);
        gainDb = feedChannelSeconds(core, 0.1, -30).lastSnapshot?.mixerAutoDb ?? Number.NaN;
      }
      return gainDb;
    };
    const before = feedAlternating(20);
    feedChannelSeconds(core, 4, -100);
    for (let trip = 0; trip < 5; trip += 1) {
      for (const change of changes) {
        core.handleCommand({
          type: 'set-compressor',
          autoMakeup: false,
          manualMakeupGainDb: 0,
          ...change,
        });
      }
    }
    expect(Math.abs(feedAlternating(0.4) - before)).toBeLessThan(1);
  });

  it.each([0.1, 0.4, 0.8])('鳴り始めの %f 秒後に 50 ms の大きな破裂音 (+25 dB) が鳴っても、補正は 3 dB までしか下がらない', (popSec) => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    feedChannelSeconds(core, 0.5, -100);
    feedChannelSeconds(core, popSec, -20);
    feedChannelSeconds(core, 0.05, 5);
    const { snapshots } = feedChannelSeconds(core, 4, -20);
    const lowestDb = Math.min(...snapshots.map((snapshot) => snapshot.mixerAutoDb ?? Number.NaN));
    expect(-4 - lowestDb).toBeLessThan(3);
  });

  it('Attack も変えながら圧縮を強めて戻した後の補正は、Attack を変えずに同じ操作をしたときと同じになる', () => {
    const compressed: CurveShapeParams = { threshold: -30, knee: 10, ratio: 4 };
    const compressedMore: CurveShapeParams = { threshold: -45, knee: 10, ratio: 12 };
    const feedAlternating = (core: TabChannelCore, seconds: number): number => {
      let gainDb = Number.NaN;
      for (let period = 0; period < Math.round(seconds / 0.2); period += 1) {
        for (const sourceDb of [-10, -30]) {
          const compressedDb = computeOutputDb(sourceDb, compressed);
          gainDb =
            feedChannelSeconds(core, 0.1, sourceDb, { compressedDb }).lastSnapshot?.mixerAutoDb
            ?? Number.NaN;
        }
      }
      return gainDb;
    };
    // 遅い Attack で鳴らしてから止め、changes の順に設定を変えて再開した直後の補正を返す
    const gainAfter = (
      changes: readonly { curveShape: CurveShapeParams; attackMs: number }[],
    ): number => {
      const core = new TabChannelCore(
        SAMPLE_RATE,
        createChannelOptions({ targetLevelDb: -30, curveShape: compressed, attackMs: 300 }),
      );
      feedAlternating(core, 20);
      feedChannelSeconds(core, 4, -100);
      for (const change of changes) {
        core.handleCommand({
          type: 'set-compressor',
          autoMakeup: false,
          manualMakeupGainDb: 0,
          ...change,
        });
      }
      return feedAlternating(core, 0.4);
    };
    const withAttackChange = gainAfter([
      { curveShape: compressed, attackMs: 5 },
      { curveShape: compressedMore, attackMs: 5 },
      { curveShape: compressed, attackMs: 5 },
      { curveShape: compressed, attackMs: 300 },
    ]);
    const withoutAttackChange = gainAfter([
      { curveShape: compressedMore, attackMs: 300 },
      { curveShape: compressed, attackMs: 300 },
    ]);
    expect(Math.abs(withAttackChange - withoutAttackChange)).toBeLessThan(0.5);
  });

  it('大きな音の途中で、元の音には掛からない圧縮に変えたときは、大きな音の後の補正を元の値に戻す', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ targetLevelDb: -30 }));
    const loudOnly: CurveShapeParams = { threshold: -20, knee: 0, ratio: 12 };
    // loudDb と quietDb が 0.1 秒ごとに入れ替わる音を流し、最後の補正を返す
    const feedAlternating = (
      seconds: number,
      [loudDb, quietDb]: readonly [number, number],
      curveShape: CurveShapeParams,
    ): number => {
      let gainDb = Number.NaN;
      for (let period = 0; period < Math.round(seconds / 0.2); period += 1) {
        for (const sourceDb of [loudDb, quietDb]) {
          const compressedDb = computeOutputDb(sourceDb, curveShape);
          gainDb =
            feedChannelSeconds(core, 0.1, sourceDb, { compressedDb }).lastSnapshot?.mixerAutoDb
            ?? Number.NaN;
        }
      }
      return gainDb;
    };
    const before = feedAlternating(20, [-25, -37], NO_COMPRESSION);
    feedAlternating(1, [-3, -17], NO_COMPRESSION);
    core.handleCommand({
      type: 'set-compressor',
      autoMakeup: false,
      manualMakeupGainDb: 0,
      curveShape: loudOnly,
      attackMs: 5,
    });
    feedAlternating(1, [-3, -17], loudOnly);
    // 大きな音の間に約 6 dB 下がった補正は、1 秒に 1 dB で戻る
    const after = [8, 1, 1].map((seconds) => feedAlternating(seconds, [-25, -37], loudOnly));
    for (const gainDb of after) {
      expect(Math.abs(gainDb - before)).toBeLessThan(0.5);
    }
  });

  // loudDb と quietDb が 0.1 秒ごとに入れ替わる音を流し、最後の補正を返す
  const feedAlternatingLevels = (
    core: TabChannelCore,
    seconds: number,
    [loudDb, quietDb]: readonly [number, number],
    curveShape: CurveShapeParams,
  ): number => {
    let gainDb = Number.NaN;
    for (let period = 0; period < Math.round(seconds / 0.2); period += 1) {
      for (const sourceDb of [loudDb, quietDb]) {
        const compressedDb = computeOutputDb(sourceDb, curveShape);
        gainDb =
          feedChannelSeconds(core, 0.1, sourceDb, { compressedDb }).lastSnapshot?.mixerAutoDb
          ?? Number.NaN;
      }
    }
    return gainDb;
  };

  it('強弱のある音から、大きくて強弱の無い音に切り替わったときも、7 秒後には目標の 1 dB 以内で鳴る', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions());
    feedAlternatingLevels(core, 20, [-20, -40], NO_COMPRESSION);
    const { lastOutput } = feedChannelSeconds(core, 7, -8);
    expect(Math.abs(outputLevelDb(lastOutput) - -24)).toBeLessThan(1);
  });

  it('強弱のある音の再生中に、圧縮を強めて戻す操作を 20 回繰り返しても、補正のずれは 2 dB までに収まる', () => {
    // 強めている間の計測で予測が置き換わるので少しずれるが、繰り返しても大きくなり続けない
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ targetLevelDb: -30 }));
    const before = feedAlternatingLevels(core, 20, [-10, -30], NO_COMPRESSION);
    for (let trip = 0; trip < 20; trip += 1) {
      for (const curveShape of [strong, NO_COMPRESSION]) {
        core.handleCommand({
          type: 'set-compressor',
          autoMakeup: false,
          manualMakeupGainDb: 0,
          curveShape,
          attackMs: 5,
        });
        feedAlternatingLevels(core, 0.2, [-10, -30], curveShape);
      }
    }
    const after = feedAlternatingLevels(core, 0.2, [-10, -30], NO_COMPRESSION);
    expect(Math.abs(after - before)).toBeLessThan(2);
  });

  it('大きな音の途中で Attack だけを速くしても、補正はすぐには上がらない', () => {
    const curveShape: CurveShapeParams = { threshold: -20, knee: 0, ratio: 12 };
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ targetLevelDb: -30, curveShape, attackMs: 300 }),
    );
    // loudDb と quietDb が 0.1 秒ごとに入れ替わる音を流し、最後の補正を返す
    const feedAlternating = (seconds: number, loudDb: number, quietDb: number): number => {
      let gainDb = Number.NaN;
      for (let period = 0; period < Math.round(seconds / 0.2); period += 1) {
        for (const sourceDb of [loudDb, quietDb]) {
          const compressedDb = computeOutputDb(sourceDb, curveShape);
          gainDb =
            feedChannelSeconds(core, 0.1, sourceDb, { compressedDb }).lastSnapshot?.mixerAutoDb
            ?? Number.NaN;
        }
      }
      return gainDb;
    };
    feedAlternating(20, -25, -37);
    const before = feedAlternating(1, -8, -28);
    core.handleCommand({
      type: 'set-compressor',
      autoMakeup: false,
      manualMakeupGainDb: 0,
      curveShape,
      attackMs: 5,
    });
    expect(feedAlternating(0.2, -8, -28)).toBeLessThan(before + 0.3);
  });

  it('Attack が遅く、鳴り始めに圧縮が掛かりきっていない音でも、音圧を大きく見積もらない', () => {
    // 圧縮後は -30 dB になるカーブで、鳴り始めの 0.5 秒だけ圧縮が掛からず -10 dB のまま出てくる
    const curveShape: CurveShapeParams = { threshold: -30, knee: 0, ratio: 1000 };
    const core = new TabChannelCore(
      SAMPLE_RATE,
      createChannelOptions({ curveShape, attackMs: 500 }),
    );
    feedChannelSeconds(core, 0.5, -10, { compressedDb: -10 });
    const { lastOutput } = feedChannelSeconds(core, 12, -10, { compressedDb: -30 });
    expect(Math.abs(outputLevelDb(lastOutput) - -24)).toBeLessThan(1);
  });
});
