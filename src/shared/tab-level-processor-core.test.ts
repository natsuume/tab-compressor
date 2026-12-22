import { describe, expect, it } from 'vitest';
import { dbToLinear, linearToDb, meanSquareToDb } from './level-math';
import {
  MasterLevelCore,
  measureMultiChannelStats,
  MixerChannelGroup,
  TabChannelCore,
  type MasterLevelProcessorOptions,
  type MasterLevelWorkletSnapshot,
  type TabChannelProcessorOptions,
  type TabChannelWorkletSnapshot,
} from './tab-level-processor-core';

const SAMPLE_RATE = 48_000;
const QUANTUM = 128;

const createChannelOptions = (
  overrides: Partial<TabChannelProcessorOptions> = {},
): TabChannelProcessorOptions => ({
  tabId: 1,
  ratioPercent: 50,
  autoBalance: true,
  targetLevelDb: -24,
  ...overrides,
});

const createMasterOptions = (
  overrides: Partial<MasterLevelProcessorOptions> = {},
): MasterLevelProcessorOptions => ({
  autoMakeup: false,
  staticCompensationDb: 0,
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

// seconds 秒分の一定レベル音声をチャンネルに流し込み、届いたスナップショット一覧と最後の出力ブロックを返す。
const feedChannelSeconds = (
  core: TabChannelCore,
  seconds: number,
  inputDb: number,
): { snapshots: TabChannelWorkletSnapshot[]; lastOutput: Float32Array[] } => {
  const inputAmp = inputDb <= -100 ? 0 : dbToLinear(inputDb);
  const quanta = Math.round((seconds * SAMPLE_RATE) / QUANTUM);
  const snapshots: TabChannelWorkletSnapshot[] = [];
  let lastOutput = makeOutputStereo();

  for (let q = 0; q < quanta; q += 1) {
    const out = makeOutputStereo();
    const snap = core.processQuantum(makeConstantStereo(inputAmp), out);
    if (snap !== null) snapshots.push(snap);
    lastOutput = out;
  }
  return { snapshots, lastOutput };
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

  it('音量が 10 dB 大きくなったとき、サンプル出力のレベルが 1.2 秒以内に目標の 1 dB 以内まで抑えられる', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ targetLevelDb: -24 }));
    feedChannelSeconds(core, 1, -24);
    const { lastOutput } = feedChannelSeconds(core, 1.2, -14);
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
        const snap = core.processQuantum(makeConstantStereo(amp), makeOutputStereo());
        if (snap !== null) latest = snap;
      }
    }
    // 窓の平均は約 -15.8 dBFS で、目標 (-24 dBFS) より大きいので補正は下がる向きに掛かる
    expect(latest?.mixerAutoDb).toBeLessThan(-4);
  });

  it('1 秒の悲鳴 (+20 dB) の間はしっかり抑え、1.5 秒以内に元の目標の 1 dB 以内に滑らかに復帰する', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ targetLevelDb: -24 }));
    // -30 dBFS の静かなタブを安定させる (+6 dB の補正まで到達させる: 1 dB/秒なので 7 秒流す)
    feedChannelSeconds(core, 7, -30);
    // 1 秒間の悲鳴 (-10 dBFS)
    const { lastOutput: duringScream } = feedChannelSeconds(core, 1, -10);
    expect(meanSquareToDb(measureMultiChannelStats(duringScream).meanSquare)).toBeLessThan(-21.5);

    // 元の -30 dBFS に戻ってから 1.5 秒後には、+6 dB の補正 (出力 -24 dBFS) の 1 dB 以内に戻っている
    const { lastOutput: recovered } = feedChannelSeconds(core, 1.5, -30);
    const recoveredDb = meanSquareToDb(measureMultiChannelStats(recovered).meanSquare);
    expect(Math.abs(recoveredDb - (-24))).toBeLessThan(1);
  });

  it('微弱なノイズ床 (-80 dBFS) の後に発話 (-18 dBFS) と BGM の谷 (-45 dBFS) が繰り返しても、発振せず安定する', () => {
    const core = new TabChannelCore(SAMPLE_RATE, createChannelOptions({ targetLevelDb: -24 }));
    feedChannelSeconds(core, 0.2, -80);

    const snapshots: TabChannelWorkletSnapshot[] = [];
    const totalQuanta = Math.round((6 * SAMPLE_RATE) / QUANTUM);
    for (let q = 0; q < totalQuanta; q += 1) {
      const sec = (q * QUANTUM) / SAMPLE_RATE;
      const inDb = sec % 0.55 < 0.35 ? -18 : -45;
      const snap = core.processQuantum(makeConstantStereo(dbToLinear(inDb)), makeOutputStereo());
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
      tabA.processQuantum(makeConstantStereo(ampA), outA);
      tabB.processQuantum(makeConstantStereo(ampB), outB);
      lastOutA = outA;
      lastOutB = outB;
    }

    const msA = measureMultiChannelStats(lastOutA).meanSquare;
    const msB = measureMultiChannelStats(lastOutB).meanSquare;
    // 100% (重み 2.0) と既定の中央 50% (重み 1.0) の振幅比 2:1 (パワー比 4:1 = 約 6.02 dB 差) が保たれる
    expect(meanSquareToDb(msA) - meanSquareToDb(msB)).toBeCloseTo(linearToDb(2), 1);
    // 無相関な 2 タブの合計パワー (msA + msB) がマスター手前の目標音量 (-24 dBFS) に一致する
    expect(meanSquareToDb(msA + msB)).toBeCloseTo(-24, 1);

    // tabB を破棄すると、残った tabA は単一タブとしてマスター天井 (-24 dBFS) まで滑らかに戻る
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
      tabA.processQuantum(makeConstantStereo(amp), outA);
      tabB.processQuantum(makeConstantStereo(amp), outB);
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
      tabA.processQuantum(makeConstantStereo(amp), outA);
      tabB.processQuantum(makeConstantStereo(amp), outB);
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
      monoCore.processQuantum(monoIn, out);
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
    expect(core.processQuantum(makeConstantStereo(0.1), makeOutputStereo())).toBeNull();
  });
});

describe('MasterLevelCore', () => {
  it('約 30 Hz ごとにマスタースナップショットを返し、1 サンプルだけの瞬間ピークも取りこぼさない', () => {
    const master = new MasterLevelCore(SAMPLE_RATE, createMasterOptions({ autoMakeup: false }));
    const snapshots: MasterLevelWorkletSnapshot[] = [];
    const baseAmp = dbToLinear(-30);
    const spikeAmp = dbToLinear(-6);

    const totalQuanta = Math.round(SAMPLE_RATE / QUANTUM);
    for (let q = 0; q < totalQuanta; q += 1) {
      const pre = makeConstantStereo(baseAmp);
      if (q === 2 && pre[0] !== undefined) {
        pre[0][10] = -spikeAmp;
      }
      const snap = master.processQuantum(makeConstantStereo(baseAmp), pre, makeOutputStereo());
      if (snap !== null) snapshots.push(snap);
    }

    expect(snapshots.length).toBe(30);
    expect(snapshots[0]?.inPeakDb).toBeCloseTo(-6, 3);
    expect(snapshots[1]?.inPeakDb).toBeCloseTo(-30, 3);
    expect(snapshots[0]?.autoMakeupDb).toBeNull();
  });

  it('マスターの自動 Makeup が ON のとき、compressor の 6 ms 先読み遅延があっても入出力一致ゲインへ収束する', () => {
    const master = new MasterLevelCore(SAMPLE_RATE, createMasterOptions({ autoMakeup: true }));
    const preDelayBlocks = Math.round((0.006 * SAMPLE_RATE) / QUANTUM);
    const inAmp = dbToLinear(-18);
    const compAmp = dbToLinear(-24); // compressor で 6 dB 下がった信号

    let latest: MasterLevelWorkletSnapshot | null = null;
    let lastOutput = makeOutputStereo();
    const totalQuanta = Math.round((10 * SAMPLE_RATE) / QUANTUM);
    for (let q = 0; q < totalQuanta; q += 1) {
      const delayedCompAmp = q < preDelayBlocks ? 0 : compAmp;
      const out = makeOutputStereo();
      const snap = master.processQuantum(
        makeConstantStereo(delayedCompAmp),
        makeConstantStereo(inAmp),
        out,
      );
      if (snap !== null) latest = snap;
      lastOutput = out;
    }

    expect(latest?.autoMakeupDb).not.toBeNull();
    expect(latest?.autoMakeupDb ?? Number.NaN).toBeCloseTo(6, 1);
    const outDb = meanSquareToDb(measureMultiChannelStats(lastOutput).meanSquare);
    expect(outDb).toBeCloseTo(-18, 1);
  });
});
