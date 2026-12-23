import {
  INITIAL_AUTO_MAKEUP_STATE,
  settledAutoMakeupState,
  shiftAutoMakeupForCurveChange,
  stepAutoMakeup,
  type AutoMakeupState,
} from './auto-makeup';
import { computeOutputDb, type CurveShapeParams } from './compressor-curve';
import {
  COMPRESSOR_RELEASED_SILENCE_SEC,
  computeCompressorSettlingSec,
  limitGainRaiseToCompression,
  limitLevelAfterResume,
  measureCompressionScale,
  type GainBeforeCurveChange,
} from './compressor-settling';
import {
  COMPRESSOR_PRE_DELAY_SEC,
  DB_FLOOR,
  LEVELER_DOWN_APPLY_SMOOTHING_SEC,
  LEVELER_ENERGY_WINDOW_SEC,
  LEVELER_SILENT_APPLY_SMOOTHING_SEC,
  LEVELER_UP_APPLY_SMOOTHING_SEC,
  METER_HZ,
  MIXER_INAUDIBLE_OUTPUT_DB,
} from './constants';
import { dbToLinear, linearToDb, meanSquareToDb } from './level-math';
import type { MeanSquareMeter } from './k-weighting';
import {
  loudnessOffsetBeforeRiseDb,
  loudnessOffsetDb,
  type LoudnessOffsetState,
  type PredictedOffsetShift,
  shiftLoudnessOffset,
  stepLoudnessOffset,
} from './loudness-offset';
import { stepRiseHoldSec, stepTabActivity } from './mixer-activity';
import {
  autoGainUpperLimitDb,
  compensateLevelShift,
  compensateSettingChange,
  computeChannelLinearGain,
  computeMultiTabAllocationTargetDb,
  INITIAL_TAB_LOUDNESS_STATE,
  isTabSounding,
  levelsMatchingGain,
  loudnessForGainFallDb,
  measureBalanceLevelDb,
  MIXER_CONFIG,
  shiftLoudnessForCurveChange,
  stepAllocationGainDb,
  stepAutoBalanceGain,
  stepEffectiveOtherWeightSquare,
  stepTabLoudness,
  type LoudnessLevels,
  type TabLoudnessState,
} from './mixer-balance';
import { DEFAULT_MIXER_RATIO_PERCENT, ratioPercentToWeight } from './tab-mixer';

export const TAB_CHANNEL_PROCESSOR_NAME = 'tab-channel-processor';

// Web Audio の 1 レンダー クォンタムの標準サンプル数。
const DEFAULT_QUANTUM_FRAMES = 128;

// 話し声などで、音の大きい部分が続く長さの目安 (ms)。Attack がこれより遅いコンプレッサーでは、大きい部分が
// 圧縮される前に終わるとみなす
const LOUD_PART_DURATION_MS = 400;

export type TabChannelProcessorOptions = {
  tabId: number;
  ratioPercent: number;
  autoBalance: boolean;
  targetLevelDb: number;
  // 自動 Makeup (圧縮の前後で音量が一致するように補う) を使うか
  autoMakeup: boolean;
  // 手動 Makeup (dB)。ミキサーが揃える音量には含めず、揃えた後の音量に加算する
  manualMakeupGainDb: number;
  // このタブのコンプレッサーの圧縮カーブ。カーブを変えたときに、圧縮後の音量の変化を計算するために使う
  curveShape: CurveShapeParams;
  // このタブのコンプレッサーの Attack (ms)。圧縮が掛かりきるまでの時間を見積もるために使う
  attackMs: number;
};

export type TabChannelWorkletCommand =
  | { type: 'set-ratio'; ratioPercent: number }
  | {
    type: 'set-compressor';
    autoMakeup: boolean;
    manualMakeupGainDb: number;
    curveShape: CurveShapeParams;
    attackMs: number;
  }
  | { type: 'set-mixer-settings'; autoBalance: boolean; targetLevelDb: number }
  | { type: 'reset-mixer' }
  | { type: 'dispose' };

export type TabChannelWorkletSnapshot = {
  // コンプレッサーを通る前の音量とピーク (dBFS)
  inRmsDb: number;
  inPeakDb: number;
  // Makeup とミキサーのゲインを掛けた後 (合算の手前) の音量とピーク (dBFS)
  outRmsDb: number;
  outPeakDb: number;
  // 音に掛けている自動 Makeup のゲイン (dB)。自動 Makeup が OFF なら null
  autoMakeupDb: number | null;
  // ミキサーの自動補正と配分の合計 (dB)。自動追従が OFF か比率 0% なら null
  mixerAutoDb: number | null;
  fullSilenceSec: number;
};

type ChannelStats = {
  meanSquare: number;
  peak: number;
};

// 全チャンネルの平均二乗 (パワーの平均) と最大ピークを計算する。
// モノラル合算 ((L + R) / 2) ではなくチャンネルごとのパワーを平均するため、
// 左右が同相のときは従来のモノラル計測と dB 値が一致し、逆相・広位相のステレオ音源でも打ち消し合わない。
export const measureMultiChannelStats = (channels: readonly Float32Array[]): ChannelStats => {
  const channelCount = channels.length;
  if (channelCount === 0) return { meanSquare: 0, peak: 0 };
  const frameCount = channels[0]?.length ?? 0;
  if (frameCount === 0) return { meanSquare: 0, peak: 0 };

  let sumSquares = 0;
  let peak = 0;
  for (let ch = 0; ch < channelCount; ch += 1) {
    const samples = channels[ch];
    if (samples === undefined) continue;
    for (let i = 0; i < frameCount; i += 1) {
      const s = samples[i] ?? 0;
      sumSquares += s * s;
      const abs = s < 0 ? -s : s;
      if (abs > peak) peak = abs;
    }
  }
  return {
    meanSquare: sumSquares / (channelCount * frameCount),
    peak,
  };
};

// 直近 windowBlocks 個のブロック平均二乗を保持し、必要なら delayBlocks だけ前の窓平均も取り出せるリングバッファ。
class BlockEnergyRing {
  private readonly buffer: Float64Array;
  private readonly windowBlocks: number;
  private readonly capacity: number;
  private writeIndex = 0;
  private totalWritten = 0;

  constructor(windowBlocks: number, maxDelayBlocks = 0) {
    this.windowBlocks = Math.max(1, windowBlocks);
    this.capacity = this.windowBlocks + Math.max(0, maxDelayBlocks);
    this.buffer = new Float64Array(this.capacity);
  }

  reset(): void {
    this.buffer.fill(0);
    this.writeIndex = 0;
    this.totalWritten = 0;
  }

  push(meanSquare: number): void {
    this.buffer[this.writeIndex] = meanSquare;
    this.writeIndex = (this.writeIndex + 1) % this.capacity;
    this.totalWritten += 1;
  }

  average(delayBlocks = 0): number | null {
    const available = this.totalWritten - delayBlocks;
    if (available <= 0) return null;
    const count = Math.min(available, this.windowBlocks);
    let sum = 0;
    for (let i = 0; i < count; i += 1) {
      const idx = (this.writeIndex - 1 - delayBlocks - i + this.capacity * 2) % this.capacity;
      sum += this.buffer[idx] ?? 0;
    }
    return sum / count;
  }
}

const computeOnePoleCoeff = (sampleRate: number, timeConstantSec: number): number => {
  if (sampleRate <= 0 || timeConstantSec <= 0) return 1;
  return 1 - Math.exp(-1 / (sampleRate * timeConstantSec));
};

const applyPerSampleGain = (
  inputChannels: readonly Float32Array[],
  outputChannels: readonly Float32Array[],
  frameCount: number,
  initialGain: number,
  targetGain: number,
  smoothCoeff: number,
): number => {
  let gain = initialGain;
  const inCount = inputChannels.length;
  const outCount = outputChannels.length;

  if (inCount === 0 || outCount === 0) {
    for (let i = 0; i < frameCount; i += 1) {
      gain += smoothCoeff * (targetGain - gain);
    }
    return gain;
  }

  if (inCount === 1) {
    const in0 = inputChannels[0];
    if (in0 !== undefined) {
      for (let i = 0; i < frameCount; i += 1) {
        gain += smoothCoeff * (targetGain - gain);
        const sample = (in0[i] ?? 0) * gain;
        for (let ch = 0; ch < outCount; ch += 1) {
          const outCh = outputChannels[ch];
          if (outCh !== undefined) outCh[i] = sample;
        }
      }
    }
    return gain;
  }

  for (let i = 0; i < frameCount; i += 1) {
    gain += smoothCoeff * (targetGain - gain);
    for (let ch = 0; ch < outCount; ch += 1) {
      const outCh = outputChannels[ch];
      const inCh = inputChannels[ch % inCount];
      if (outCh !== undefined && inCh !== undefined) {
        outCh[i] = (inCh[i] ?? 0) * gain;
      }
    }
  }
  return gain;
};

// 同一 AudioContext (AudioWorkletGlobalScope) 上で動作する全 ON タブの発音状態と比率重みを共有するレジストリ。
// 各タブのチャンネルストリップは毎クォンタムここを参照し、中央 (50% = 重み 1.0) を基準にした他タブとの相対比率で
// 複数タブ同時再生時の合計の音量が目標の音量を超えないようパワー配分する。
export class MixerChannelGroup {
  private readonly channels = new Map<number, { weight: number; sounding: boolean }>();

  updateChannel(tabId: number, weight: number, sounding: boolean): void {
    this.channels.set(tabId, { weight, sounding });
  }

  removeChannel(tabId: number): void {
    this.channels.delete(tabId);
  }

  otherSoundingWeightSquareSum(selfTabId: number): number {
    let sum = 0;
    for (const [tabId, entry] of this.channels) {
      if (tabId === selfTabId) continue;
      if (!entry.sounding || entry.weight <= 0) continue;
      sum += entry.weight * entry.weight;
    }
    return sum;
  }
}

// タブ 1 つ分のチャンネルストリップ。タブごとのコンプレッサーの後ろに置き、圧縮後の音に
// Makeup (手動 + 自動)・ミキサーの自動補正・比率の配分を掛けて、全タブの合算へ渡す。
// - 音が出ているか (ゲート・完全な無音・初期音量の確定) は、圧縮前の音量で判定する。圧縮後の音は
//   Makeup で小さい音も持ち上がるため
// - 揃える音量は、圧縮後の音の音圧 + 自動 Makeup とする。音圧は、平均した圧縮後の音量 (RMS) に、ゆっくり平均した
//   音圧との差を足して求める (loudness-offset.ts)。平均するのは圧縮後の音量だけで、自動 Makeup は後から足す
// - コンプレッサーの設定の変更と自動 Makeup による音量の変化は、大きさがわかっているのですぐに打ち消す。
//   音源の音量の変化とみなすと、下がったときに 10 秒以上小さく鳴り続けるため。カーブを変えた分は、自動 Makeup が
//   ON なら自動 Makeup を動かし、その範囲に収まらない分だけを自動補正で打ち消す。自動補正だけで打ち消すと、
//   音が出ていないタブでは上限の 0 dB で切られ、再開した後に自動 Makeup が上がる分だけ小さく鳴るため
// - コンプレッサーの先読み遅延の分だけ、圧縮前の窓を遅らせて圧縮後の窓と時間の位置を揃える。揃えないと、
//   鳴り始めにまだ無音を含む圧縮後の窓で、初期音量を実際より低く確定してしまう
export class TabChannelCore {
  private readonly sampleRate: number;
  private readonly tabId: number;
  private readonly group: MixerChannelGroup;
  private readonly windowBlocks: number;
  private readonly downSmoothCoeff: number;
  private readonly upSmoothCoeff: number;
  private readonly silentSmoothCoeff: number;
  private readonly snapshotIntervalFrames: number;
  private readonly preDelayBlocks: number;
  private readonly sourceEnergyRing: BlockEnergyRing;
  private readonly compressedEnergyRing: BlockEnergyRing;
  // 圧縮後の音の、聞こえやすさで重み付けしたパワー。compressedEnergyRing と同じ窓で平均する
  private readonly weightedEnergyRing: BlockEnergyRing;

  private ratioPercent: number;
  private autoBalance: boolean;
  private targetLevelDb: number;
  private autoMakeup: boolean;
  private manualMakeupGainDb: number;
  private curveShape: CurveShapeParams;
  // 計測した音量が無い間に、カーブを変えたか自動 Makeup を ON にしたときの、変える前のカーブ。
  // 次に計測できたら自動 Makeup と自動補正に反映して null に戻す
  private curveShapeBeforeMeasurement: CurveShapeParams | null = null;

  private attackMs: number;
  // 圧縮が掛かりきるまでの残り時間 (秒)。鳴り始め・再開・カーブの変更で始まり、音が出ている間だけ減る
  private compressorSettlingSec: number;
  // 計測したことのあるタブが、音が止まった後に再開したか。圧縮が掛かりきったら false に戻す
  private resumedAfterSilence = false;
  // 音が止まっている間にカーブを変え、平均した音量が見積もりになっているか。圧縮が掛かりきったら false に戻す
  private loudnessEstimated = false;
  // 再生中にカーブを変えたときの、変える直前の状態。圧縮が掛かりきったら null に戻す
  private gainBeforeCurveChange: GainBeforeCurveChange | null = null;
  // 再生中にカーブを変えてから今までに、圧縮で下がった量の最大 (dB)
  private maxGainReductionDb = 0;
  // 直前のブロックで音に掛けたゲイン (自動補正 + 自動 Makeup) と、圧縮で下がっていた量 (dB)
  private lastAppliedGain: GainBeforeCurveChange = { gainDb: 0, gainReductionDb: 0 };

  private autoMakeupState: AutoMakeupState = INITIAL_AUTO_MAKEUP_STATE;
  private loudnessState: TabLoudnessState = INITIAL_TAB_LOUDNESS_STATE;
  // 音圧と、loudnessState の音量の差
  private loudnessOffsetState: LoudnessOffsetState = null;
  // 圧縮前の音のパワーの平均と、loudnessState の入力の音量の差。強弱の大きい音ほど大きい。圧縮カーブを変えたときに、
  // 音圧との差がどれだけ変わるかを見積もるために使う
  private sourceOffsetState: LoudnessOffsetState = null;
  private readonly measureWeightedMeanSquare: MeanSquareMeter;
  private autoBalanceGainDb = 0;
  private effectiveOtherWeightSq = 0;
  private allocationGainDb = 0;
  // 配分をすぐに目標にするか。自分の比率を変えたときに true にし、次のブロックで反映して false に戻す
  private allocationChangedByUser = false;
  // 鳴り始めの音量合わせの残り秒数。0 より大きい間は、自動補正を下げる向きの速さの上限を掛けない
  private initialAlignSec = 0;
  private fullSilenceSec = 0;
  private riseHoldSec = 0;
  // 窓 (40 ms) の平均エネルギーがゲート以上のブロックが続いている数。初期音量を確定する判定に使う
  private windowAboveGateBlocks = 0;

  private currentLinearGain: number;
  private framesSinceSnapshot = 0;
  private outputEnergyAccum = 0;
  private outputFramesAccum = 0;
  private pendingSourcePeak = 0;
  private pendingOutputPeak = 0;
  private disposed = false;

  // measureWeightedMeanSquare は、音圧を測るための、聞こえやすさで重み付けしたパワーの計測器。省略時は重みを付けない
  constructor(
    sampleRate: number,
    options: TabChannelProcessorOptions,
    group = new MixerChannelGroup(),
    measureWeightedMeanSquare: MeanSquareMeter = (channels) =>
      measureMultiChannelStats(channels).meanSquare,
  ) {
    this.sampleRate = sampleRate;
    this.tabId = options.tabId;
    this.group = group;
    this.measureWeightedMeanSquare = measureWeightedMeanSquare;
    this.windowBlocks = Math.max(
      1,
      Math.round((LEVELER_ENERGY_WINDOW_SEC * sampleRate) / DEFAULT_QUANTUM_FRAMES),
    );
    this.downSmoothCoeff = computeOnePoleCoeff(sampleRate, LEVELER_DOWN_APPLY_SMOOTHING_SEC);
    this.upSmoothCoeff = computeOnePoleCoeff(sampleRate, LEVELER_UP_APPLY_SMOOTHING_SEC);
    this.silentSmoothCoeff = computeOnePoleCoeff(sampleRate, LEVELER_SILENT_APPLY_SMOOTHING_SEC);
    this.snapshotIntervalFrames = Math.max(1, Math.round(sampleRate / METER_HZ));
    this.preDelayBlocks = Math.ceil(
      (COMPRESSOR_PRE_DELAY_SEC * sampleRate) / DEFAULT_QUANTUM_FRAMES,
    );
    this.sourceEnergyRing = new BlockEnergyRing(this.windowBlocks, this.preDelayBlocks);
    this.compressedEnergyRing = new BlockEnergyRing(this.windowBlocks);
    this.weightedEnergyRing = new BlockEnergyRing(this.windowBlocks);

    this.ratioPercent = options.ratioPercent;
    this.autoBalance = options.autoBalance;
    this.targetLevelDb = options.targetLevelDb;
    this.autoMakeup = options.autoMakeup;
    this.manualMakeupGainDb = options.manualMakeupGainDb;
    this.curveShape = options.curveShape;
    this.attackMs = options.attackMs;
    this.compressorSettlingSec = computeCompressorSettlingSec(options.attackMs);
    const initialWeight = ratioPercentToWeight(options.ratioPercent);
    this.currentLinearGain = Math.min(1, initialWeight) * dbToLinear(options.manualMakeupGainDb);
    this.group.updateChannel(this.tabId, initialWeight, false);
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  handleCommand(command: TabChannelWorkletCommand): void {
    switch (command.type) {
      case 'set-ratio': {
        this.ratioPercent = command.ratioPercent;
        this.allocationChangedByUser = true;
        this.group.updateChannel(
          this.tabId,
          ratioPercentToWeight(this.ratioPercent),
          isTabSounding(this.loudnessState),
        );
        break;
      }
      case 'set-mixer-settings': {
        this.autoBalance = command.autoBalance;
        this.targetLevelDb = command.targetLevelDb;
        if (!this.autoBalance) {
          this.autoBalanceGainDb = 0;
          if (this.loudnessState.levelsBeforeRise !== null) {
            this.loudnessState = { ...this.loudnessState, levelsBeforeRise: null };
          }
        }
        break;
      }
      case 'set-compressor': {
        if (this.autoMakeup !== command.autoMakeup) {
          this.switchAutoMakeup(command.autoMakeup);
        }
        this.manualMakeupGainDb = command.manualMakeupGainDb;
        this.setCurveShapeAndAttack(command.curveShape, command.attackMs);
        break;
      }
      case 'reset-mixer': {
        this.ratioPercent = DEFAULT_MIXER_RATIO_PERCENT;
        this.loudnessState = INITIAL_TAB_LOUDNESS_STATE;
        this.loudnessOffsetState = null;
        this.sourceOffsetState = null;
        this.autoBalanceGainDb = 0;
        this.effectiveOtherWeightSq = 0;
        this.allocationGainDb = 0;
        this.initialAlignSec = 0;
        this.windowAboveGateBlocks = 0;
        this.sourceEnergyRing.reset();
        this.compressedEnergyRing.reset();
        this.weightedEnergyRing.reset();
        this.group.updateChannel(this.tabId, 1, false);
        break;
      }
      case 'dispose': {
        this.disposed = true;
        this.group.removeChannel(this.tabId);
        break;
      }
    }
  }

  // 平均した音量 (自動 Makeup と、音圧との差を足す前) で表した目標の音量。自動 Makeup が OFF の間、
  // 自動 Makeup のゲインは 0 dB になっている
  private targetBeforeMakeupDb(): number {
    return (
      this.targetLevelDb - this.autoMakeupState.gainDb - loudnessOffsetDb(this.loudnessOffsetState)
    );
  }

  // 計測済みの音量を目標に揃えるのに必要な自動補正 (範囲を掛ける前)。未計測なら今の自動補正
  private neededAutoBalanceGainDb(): number {
    const { loudnessDb } = this.loudnessState;
    return loudnessDb === null ? this.autoBalanceGainDb : this.targetBeforeMakeupDb() - loudnessDb;
  }

  // いま音が鳴っているか。isTabSounding は、音が止まってから 3 秒の間も true を返す (他タブへの配分が話し声の
  // 合間で変わらないようにするため)。設定を変えたときに音量を徐々に変えるかの判定では、止まったらすぐ false にする
  private isPlayingNow(): boolean {
    return this.fullSilenceSec === 0 && isTabSounding(this.loudnessState);
  }

  // 利用者の操作で自動 Makeup を ON / OFF にする。
  // - 再生中に ON にしたときは、初期値の 0 dB から動かし始める (auto-makeup.ts の INITIAL_AUTO_MAKEUP_STATE)
  // - 音が出ていない間に ON にしたときは、音量の平均から求めた値にする。0 dB から始めると、上限の 0 dB で
  //   切られている自動補正が、再開した後に自動 Makeup の上がる分だけ下がり、小さく鳴るため。計測した音量が
  //   無ければ、次に計測できた時点で求める (applyCurveChangeBeforeMeasurement)
  private switchAutoMakeup(enabled: boolean): void {
    const { inputLoudnessDb, loudnessDb } = this.loudnessState;
    const measured = inputLoudnessDb !== null && loudnessDb !== null;
    this.autoMakeup = enabled;
    if (!enabled || !measured || this.isPlayingNow()) {
      this.setAutoMakeupState(INITIAL_AUTO_MAKEUP_STATE);
      if (enabled && !measured) this.curveShapeBeforeMeasurement ??= this.curveShape;
      return;
    }
    const next = settledAutoMakeupState(inputLoudnessDb - loudnessDb);
    this.autoBalanceGainDb = compensateSettingChange(
      this.autoBalanceGainDb,
      next.gainDb - this.autoMakeupState.gainDb,
      this.neededAutoBalanceGainDb(),
      autoGainUpperLimitDb(this.loudnessState),
    );
    this.autoMakeupState = next;
  }

  // 自動 Makeup の状態を更新し、ゲインが変わった分を自動補正で打ち消す。計測済みの音量を更新する前に呼ぶ。
  private setAutoMakeupState(next: AutoMakeupState): void {
    const levelShiftDb = next.gainDb - this.autoMakeupState.gainDb;
    // 長い無音から再開した後の、補正を上げない間は、上限で切られる前の値を使わない。使うと、自動 Makeup が
    // 揺れたときに、自動補正と自動 Makeup の合計が上がるため
    const neededGainDb =
      this.riseHoldSec > 0 ? this.autoBalanceGainDb : this.neededAutoBalanceGainDb();
    // 自動 Makeup は音が出ているブロックでだけ動く。無音が明けた最初のブロックではまだ音が出ていない状態に
    // 見えるため、音が出ていないタブの上限 (0 dB) は使わない
    this.autoBalanceGainDb = compensateLevelShift(
      this.autoBalanceGainDb,
      levelShiftDb,
      neededGainDb,
      MIXER_CONFIG.maxAutoGainDb,
    );
    this.autoMakeupState = next;
  }

  // カーブを変えて圧縮後の音量が levelShiftDb だけ変わる分を、自動 Makeup に反映した状態を返す。
  // residualDb は、変える前のカーブでの「圧縮前の音量 - 圧縮後の音量」。
  // 再生中は、今の値を変化の分だけ動かして、音量が急に変わらないようにする。音が止まっている間は、再開したときに
  // 収束した値で鳴るよう、音量の平均から求め直す
  private autoMakeupStateAfterCurveChange(
    levelShiftDb: number,
    residualDb: number,
  ): AutoMakeupState {
    if (!this.autoMakeup) return this.autoMakeupState;
    return this.isPlayingNow()
      ? shiftAutoMakeupForCurveChange(this.autoMakeupState, levelShiftDb, residualDb)
      : settledAutoMakeupState(residualDb - levelShiftDb);
  }

  // 圧縮で強弱が縮み、音圧と平均した音量の差が小さくなる量 (dB、0 以下) を、カーブから見積もる。
  // 音圧は音の大きい部分でほぼ決まるので、大きい部分が平均の音量よりどれだけ強く圧縮されるかを求める。
  // Attack が遅いほど、大きい部分は圧縮される前に終わり、強弱が縮まないので、小さく見積もる
  private estimateOffsetReductionDb(
    inputLoudnessDb: number,
    sourceOffsetDb: number,
    curveShape: CurveShapeParams,
    attackMs: number,
  ): number {
    const gainAt = (inputDb: number): number => computeOutputDb(inputDb, curveShape) - inputDb;
    const compressedPartRatio = Math.max(0, 1 - attackMs / LOUD_PART_DURATION_MS);
    return (gainAt(inputLoudnessDb + sourceOffsetDb) - gainAt(inputLoudnessDb)) * compressedPartRatio;
  }

  // 圧縮カーブと Attack を変えたときに、音圧との差がどれだけ変わるかを予測する。大きな音の途中では、大きくなる前の
  // 音の分も、その音の音量と強弱から別に求める
  private predictOffsetShift(
    nextCurveShape: CurveShapeParams,
    nextAttackMs: number,
  ): PredictedOffsetShift {
    const { inputLoudnessDb, levelsBeforeRise } = this.loudnessState;
    const predictAt = (inputDb: number, sourceOffsetDb: number): number =>
      this.estimateOffsetReductionDb(inputDb, sourceOffsetDb, nextCurveShape, nextAttackMs)
      - this.estimateOffsetReductionDb(inputDb, sourceOffsetDb, this.curveShape, this.attackMs);
    const currentDb =
      inputLoudnessDb === null
        ? 0
        : predictAt(inputLoudnessDb, loudnessOffsetDb(this.sourceOffsetState));
    const beforeRiseDb =
      levelsBeforeRise === null
        ? currentDb
        : predictAt(
          levelsBeforeRise.inputLoudnessDb,
          loudnessOffsetBeforeRiseDb(this.sourceOffsetState),
        );
    return { currentDb, beforeRiseDb };
  }

  // 圧縮カーブと Attack を更新し、音圧との差が変わる分も反映する。
  private setCurveShapeAndAttack(nextCurveShape: CurveShapeParams, nextAttackMs: number): void {
    const offsetShift = this.predictOffsetShift(nextCurveShape, nextAttackMs);
    const attackChanged = nextAttackMs !== this.attackMs;
    const curveChanged =
      nextCurveShape.threshold !== this.curveShape.threshold
      || nextCurveShape.knee !== this.curveShape.knee
      || nextCurveShape.ratio !== this.curveShape.ratio;
    this.attackMs = nextAttackMs;
    if (curveChanged) {
      this.setCurveShape(nextCurveShape, offsetShift);
    } else if (attackChanged) {
      this.applyAttackChange(offsetShift);
    }
  }

  // 自動補正がいま合っている音 (levelsMatchingGain) の音量と、その音の音圧との差を求める関数を返す。
  // 未計測なら null
  private levelsAndOffsetMatchingGain(): {
    levels: LoudnessLevels;
    offsetDbOf: (state: LoudnessOffsetState) => number;
  } | null {
    const targetDb = this.targetLevelDb - this.autoMakeupState.gainDb;
    const levels = levelsMatchingGain(this.loudnessState, this.autoBalanceGainDb, {
      averageDb: targetDb - loudnessOffsetDb(this.loudnessOffsetState),
      beforeRiseDb: targetDb - loudnessOffsetBeforeRiseDb(this.loudnessOffsetState),
    });
    if (levels === null) return null;
    const matchesBeforeRise = levels === this.loudnessState.levelsBeforeRise;
    return {
      levels,
      offsetDbOf: (state) =>
        matchesBeforeRise ? loudnessOffsetBeforeRiseDb(state) : loudnessOffsetDb(state),
    };
  }

  // Attack だけを変えたときに、音圧との差が変わる分を差に反映し、自動補正で打ち消す。
  private applyAttackChange(offsetShift: PredictedOffsetShift): void {
    const { loudnessDb } = this.loudnessState;
    const matching = this.levelsAndOffsetMatchingGain();
    if (loudnessDb === null || matching === null) return;
    const { levels, offsetDbOf } = matching;
    const nextOffsetState = shiftLoudnessOffset(this.loudnessOffsetState, loudnessDb, offsetShift);
    const offsetDb = offsetDbOf(this.loudnessOffsetState);
    this.autoBalanceGainDb = compensateSettingChange(
      this.autoBalanceGainDb,
      offsetDbOf(nextOffsetState) - offsetDb,
      this.targetLevelDb - this.autoMakeupState.gainDb - offsetDb - levels.loudnessDb,
      autoGainUpperLimitDb(this.loudnessState),
    );
    this.loudnessOffsetState = nextOffsetState;
  }

  // 圧縮カーブを更新し、圧縮後の音量が変わる分を、計測済みの音量・自動 Makeup・自動補正に反映する。
  // カーブが変わったときだけ呼ぶ (setCurveShapeAndAttack)。
  // 変化は、平均の音量を静的カーブに当てた値に、変える前に計測した圧縮量の比 (measureCompressionScale) を掛けて
  // 見積もる。実際のコンプレッサーとは、強弱の大きい音で数 dB ずれることがある (Chrome での計測では最大 3.0 dB)。ずれは普段の時定数の遅い平均が追って消える
  private setCurveShape(next: CurveShapeParams, offsetShift: PredictedOffsetShift): void {
    const previous = this.curveShape;
    this.curveShape = next;
    this.compressorSettlingSec = computeCompressorSettlingSec(this.attackMs);
    if (this.isPlayingNow()) {
      this.gainBeforeCurveChange = this.lastAppliedGain;
      this.maxGainReductionDb = this.lastAppliedGain.gainReductionDb;
      this.resumedAfterSilence = false;
    }
    const matching = this.levelsAndOffsetMatchingGain();
    if (matching === null) {
      this.curveShapeBeforeMeasurement ??= previous;
      return;
    }
    const { levels: { inputLoudnessDb, loudnessDb }, offsetDbOf } = matching;
    if (!this.isPlayingNow()) this.loudnessEstimated = true;
    // 音量が大きく変わった直後と、短い大きな音の前の値を覚えている間は、平均に変わる前と後の音が混ざっていて、
    // 圧縮量の比を正しく求められない。小さくなる向きの保留中は、平均を据え置いているので求められる
    const { catchUpDirection, levelsBeforeRise } = this.loudnessState;
    const averagesSettled = catchUpDirection === null && levelsBeforeRise === null;
    const compressionScale = averagesSettled
      ? measureCompressionScale(
        { inputLoudnessDb, loudnessDb },
        computeOutputDb(inputLoudnessDb, previous),
      )
      : 1;
    // 圧縮を強める向きでは、カーブより大きく下がるとは見込まない。変える前の比がそのまま続くとは限らず、
    // 大きく見込むとゲインを上げすぎるため
    const levelShiftAt = (inputDb: number): number => {
      const curveShiftDb = computeOutputDb(inputDb, next) - computeOutputDb(inputDb, previous);
      return curveShiftDb * (curveShiftDb < 0 ? Math.min(1, compressionScale) : compressionScale);
    };
    const levelShiftDb = levelShiftAt(inputLoudnessDb);
    const nextAutoMakeupState = this.autoMakeupStateAfterCurveChange(
      levelShiftDb,
      inputLoudnessDb - loudnessDb,
    );
    const autoMakeupShiftDb = nextAutoMakeupState.gainDb - this.autoMakeupState.gainDb;
    const nextLoudnessState = shiftLoudnessForCurveChange(this.loudnessState, levelShiftAt);
    const nextOffsetState =
      nextLoudnessState.loudnessDb === null
        ? null
        : shiftLoudnessOffset(
          this.loudnessOffsetState,
          nextLoudnessState.loudnessDb,
          offsetShift,
        );
    const offsetDb = offsetDbOf(this.loudnessOffsetState);
    const offsetShiftDb = offsetDbOf(nextOffsetState) - offsetDb;
    this.autoBalanceGainDb = compensateSettingChange(
      this.autoBalanceGainDb,
      levelShiftDb + autoMakeupShiftDb + offsetShiftDb,
      this.targetLevelDb - this.autoMakeupState.gainDb - offsetDb - loudnessDb,
      autoGainUpperLimitDb(this.loudnessState),
    );
    this.loudnessState = nextLoudnessState;
    this.loudnessOffsetState = nextOffsetState;
    this.autoMakeupState = nextAutoMakeupState;
  }

  // 計測した音量が無い間に変えたカーブと自動 Makeup の分を、音量を計測できた時点で自動 Makeup と自動補正に
  // 反映する。
  // 長い無音で計測した音量を捨てた後も、下げていた自動補正は残る (mixer-activity.ts)。反映しないと、
  // その間に圧縮を強めたタブが、再開した後に小さく鳴り続ける。補正は 0 dB より上げない。
  // 自動 Makeup は、変える前の値に変化の分を足すのではなく、計測した音量から求め直す。圧縮で下がる量は音量に
  // よって違い、再開した音の音量が前と違うと、前の値が合わないため。
  private applyCurveChangeBeforeMeasurement(): void {
    const previous = this.curveShapeBeforeMeasurement;
    const { inputLoudnessDb, loudnessDb } = this.loudnessState;
    if (previous === null || inputLoudnessDb === null || loudnessDb === null) return;
    this.curveShapeBeforeMeasurement = null;
    const levelShiftDb =
      computeOutputDb(inputLoudnessDb, this.curveShape) - computeOutputDb(inputLoudnessDb, previous);
    const loudnessBeforeChangeDb = loudnessDb - levelShiftDb;
    const nextAutoMakeupState = this.autoMakeup
      ? settledAutoMakeupState(inputLoudnessDb - loudnessDb)
      : this.autoMakeupState;
    const neededGainBeforeChangeDb = this.targetBeforeMakeupDb() - loudnessBeforeChangeDb;
    this.autoBalanceGainDb = compensateSettingChange(
      this.autoBalanceGainDb,
      levelShiftDb + nextAutoMakeupState.gainDb - this.autoMakeupState.gainDb,
      neededGainBeforeChangeDb,
      0,
    );
    this.autoMakeupState = nextAutoMakeupState;
  }

  // 圧縮が掛かりきる前に計測した音量を、掛かりきったときの音量までに抑える。
  // - 初期音量は、静的カーブの出力までにする。Attack が遅いと、鳴り始めは圧縮が掛かりきっていない。その音量で
  //   確定すると、圧縮で下がった分を「音源が静かになった」とみなし、10 秒の保留の間小さく鳴り続ける。
  //   小さく見積もった分は、大きくなる向きの追従ですぐに直る
  // - 再開した後は、止まる前と同じだけ圧縮されたときの音量までにする (limitLevelAfterResume)。止まっている間に
  //   カーブを変えたときは、平均が見積もりなので抑えない。見積もりが小さすぎると、大きすぎる音が続くため
  private levelWithoutSettling(measuredLevelDb: number, sourceDb: number): number {
    const { inputLoudnessDb, loudnessDb } = this.loudnessState;
    if (inputLoudnessDb === null || loudnessDb === null) {
      return Math.min(measuredLevelDb, computeOutputDb(sourceDb, this.curveShape));
    }
    return this.resumedAfterSilence && !this.loudnessEstimated
      ? limitLevelAfterResume(measuredLevelDb, sourceDb, { inputLoudnessDb, loudnessDb })
      : measuredLevelDb;
  }

  // compressedChannels は、このタブのコンプレッサーを通り、静的補正 (Chrome の内部メイクアップの打ち消し) を
  // 掛けた音。sourceChannels はコンプレッサーを通る前の音。compressedChannels に Makeup とミキサーのゲインを
  // 掛けて outputChannels に書く。
  processQuantum(
    compressedChannels: readonly Float32Array[],
    sourceChannels: readonly Float32Array[],
    outputChannels: readonly Float32Array[],
  ): TabChannelWorkletSnapshot | null {
    if (this.disposed) return null;

    const frameCount =
      outputChannels[0]?.length ?? compressedChannels[0]?.length ?? sourceChannels[0]?.length ?? 0;
    if (frameCount <= 0) return null;

    const dtSec = frameCount / this.sampleRate;
    const sourceStats = measureMultiChannelStats(sourceChannels);
    this.pendingSourcePeak = Math.max(this.pendingSourcePeak, sourceStats.peak);
    this.sourceEnergyRing.push(sourceStats.meanSquare);
    this.compressedEnergyRing.push(measureMultiChannelStats(compressedChannels).meanSquare);
    // フィルターの状態が途切れないよう、音が出ているかに関わらず毎回測る
    this.weightedEnergyRing.push(this.measureWeightedMeanSquare(compressedChannels));

    // 圧縮前の窓は先読み遅延の分だけ遅らせる。遅らせた窓にまだ音が無い間は無音として扱う
    const sourceMeanSquare = this.sourceEnergyRing.average(this.preDelayBlocks) ?? 0;
    const compressedMeanSquare = this.compressedEnergyRing.average() ?? 0;
    const weightedMeanSquare = this.weightedEnergyRing.average() ?? 0;
    const sourceDb = meanSquareToDb(sourceMeanSquare);
    // 計測した音量が無い間に変えたカーブの分は、音量を計測できた時点でまとめて反映する。それまでに動かすと、
    // 自動 Makeup が上がった分だけ自動補正が下がる
    if (this.autoMakeup && this.curveShapeBeforeMeasurement === null) {
      this.setAutoMakeupState(
        stepAutoMakeup(this.autoMakeupState, {
          inputMeanSquare: sourceMeanSquare,
          compressedMeanSquare,
          dtSec,
        }),
      );
    }

    if (sourceDb >= MIXER_CONFIG.gateDb) {
      this.windowAboveGateBlocks += 1;
    } else {
      this.windowAboveGateBlocks = 0;
    }
    const activity = stepTabActivity(this.fullSilenceSec, sourceDb, dtSec);
    this.fullSilenceSec = activity.fullSilenceSec;
    if (activity.becameInactive) {
      this.loudnessState = INITIAL_TAB_LOUDNESS_STATE;
      this.loudnessOffsetState = null;
      this.sourceOffsetState = null;
      this.autoBalanceGainDb = Math.min(this.autoBalanceGainDb, 0);
      this.windowAboveGateBlocks = 0;
    }
    if (this.fullSilenceSec >= COMPRESSOR_RELEASED_SILENCE_SEC) {
      this.compressorSettlingSec = computeCompressorSettlingSec(this.attackMs);
      // 長い無音で計測した音量を捨てたタブは、補正を上げない秒数が残っていることで見分ける
      this.resumedAfterSilence = this.loudnessState.loudnessDb !== null || this.riseHoldSec > 0;
    } else if (this.fullSilenceSec === 0) {
      this.compressorSettlingSec = Math.max(0, this.compressorSettlingSec - dtSec);
    }
    if (this.compressorSettlingSec === 0) {
      this.resumedAfterSilence = false;
      this.loudnessEstimated = false;
    }
    if (this.compressorSettlingSec === 0 || this.fullSilenceSec > 0) {
      this.gainBeforeCurveChange = null;
    }

    // 初回発音時は、窓の平均がゲート以上の状態が窓の長さ (40 ms) 分続き、窓が鳴り始めた後の音で
    // 入れ替わってから初期音量を確定する。ブロックごとではなく窓の平均で見るため、窓より短い無音を
    // 挟み続ける断続的な音でも確定できる。
    const onsetReady =
      this.loudnessState.loudnessDb !== null || this.windowAboveGateBlocks >= this.windowBlocks;
    const measuredLevelDb = onsetReady ? measureBalanceLevelDb(compressedMeanSquare) : null;
    const balanceLevelDb =
      measuredLevelDb === null ? null : this.levelWithoutSettling(measuredLevelDb, sourceDb);
    const wasSounding = isTabSounding(this.loudnessState);
    const wasMeasured = this.loudnessState.loudnessDb !== null;
    this.loudnessState = stepTabLoudness(this.loudnessState, {
      inputDb: onsetReady ? sourceDb : DB_FLOOR,
      balanceLevelDb,
      dtSec,
      silenceDtSec: dtSec,
    });
    // 圧縮が掛かりきる前の音量を抑えて平均したときは、音圧も同じだけ抑えて比べる
    const settlingDb =
      measuredLevelDb === null || balanceLevelDb === null ? 0 : balanceLevelDb - measuredLevelDb;
    this.loudnessOffsetState = stepLoudnessOffset(
      this.loudnessOffsetState,
      balanceLevelDb === null ? null : meanSquareToDb(weightedMeanSquare) + settlingDb,
      this.loudnessState,
      dtSec,
    );
    this.sourceOffsetState = stepLoudnessOffset(
      this.sourceOffsetState,
      balanceLevelDb === null ? null : sourceDb,
      { ...this.loudnessState, loudnessDb: this.loudnessState.inputLoudnessDb },
      dtSec,
    );
    const startedMeasuring = !wasMeasured && this.loudnessState.loudnessDb !== null;
    this.initialAlignSec = startedMeasuring
      ? MIXER_CONFIG.initialAlignSec
      : Math.max(0, this.initialAlignSec - dtSec);
    // Attack が遅いタブでは、圧縮が掛かりきる前の大きい音量に合わせて下げすぎないよう、最初の 1 回だけにする
    const aligning =
      startedMeasuring || (this.initialAlignSec > 0 && this.compressorSettlingSec === 0);
    this.applyCurveChangeBeforeMeasurement();
    const autoMakeupDb = this.autoMakeup ? this.autoMakeupState.gainDb : null;
    if (!this.autoBalance && this.loudnessState.levelsBeforeRise !== null) {
      this.loudnessState = { ...this.loudnessState, levelsBeforeRise: null };
    }

    const sounding = isTabSounding(this.loudnessState);
    const weight = ratioPercentToWeight(this.ratioPercent);
    this.group.updateChannel(this.tabId, weight, sounding);

    const measured =
      balanceLevelDb !== null
      && sourceDb >= MIXER_CONFIG.gateDb
      && this.loudnessState.loudnessDb !== null;
    this.riseHoldSec = stepRiseHoldSec(this.riseHoldSec, this.fullSilenceSec, measured, dtSec);

    const rawOtherSq = this.group.otherSoundingWeightSquareSum(this.tabId);
    this.effectiveOtherWeightSq = stepEffectiveOtherWeightSquare(
      this.effectiveOtherWeightSq,
      rawOtherSq,
      dtSec,
    );
    const allocationTargetDb = computeMultiTabAllocationTargetDb(weight, this.effectiveOtherWeightSq);
    // 鳴り始めたタブ自身の配分と、自分の比率を変えたときの配分は、すぐに変える
    this.allocationGainDb =
      wasSounding && !this.allocationChangedByUser
        ? stepAllocationGainDb(this.allocationGainDb, allocationTargetDb, dtSec)
        : allocationTargetDb;
    this.allocationChangedByUser = false;

    if (this.autoBalance) {
      const { loudnessDb } = this.loudnessState;
      const fallLoudnessDb = loudnessForGainFallDb(this.loudnessState);
      // 平均した音量に足すと、揃える音量 (自動 Makeup を掛けた後の音圧) になる差
      const balanceOffsetDb = (autoMakeupDb ?? 0) + loudnessOffsetDb(this.loudnessOffsetState);
      this.autoBalanceGainDb = stepAutoBalanceGain({
        gainDb: this.autoBalanceGainDb,
        loudnessDb: loudnessDb === null ? null : loudnessDb + balanceOffsetDb,
        sounding,
        targetLevelDb: this.targetLevelDb,
        dtSec,
        riseHeld: this.riseHoldSec > 0,
        aligning,
        fallLoudnessDb: fallLoudnessDb === null ? null : fallLoudnessDb + balanceOffsetDb,
      });
    } else {
      this.autoBalanceGainDb = 0;
    }

    // 計測した音量が無い間にカーブを変えた後、反映を待つ間は、前のカーブに合わせた自動 Makeup で音を持ち上げない。
    // 圧縮を弱めていると、再開してから音量を計測できるまでの約 40 ms の間、大きすぎる音が出るため
    const appliedAutoMakeupDb =
      this.curveShapeBeforeMeasurement === null
        ? this.autoMakeupState.gainDb
        : Math.min(this.autoMakeupState.gainDb, 0);
    // 再生中にカーブを変えた後、圧縮が掛かりきるまでは、実際に圧縮で下がった分までしかゲインを上げない
    const controlGainDb = this.autoBalanceGainDb + appliedAutoMakeupDb;
    const gainReductionDb =
      compressedMeanSquare <= 0 ? 0 : sourceDb - meanSquareToDb(compressedMeanSquare);
    this.maxGainReductionDb = Math.max(this.maxGainReductionDb, gainReductionDb);
    const limitedControlGainDb =
      this.gainBeforeCurveChange === null
        ? controlGainDb
        : limitGainRaiseToCompression(
          controlGainDb,
          this.gainBeforeCurveChange,
          this.maxGainReductionDb,
        );
    this.lastAppliedGain = { gainDb: limitedControlGainDb, gainReductionDb };
    const targetLinearGain = computeChannelLinearGain({
      ratioPercent: this.ratioPercent,
      autoBalance: this.autoBalance,
      autoBalanceGainDb: this.autoBalanceGainDb,
      allocationGainDb: this.allocationGainDb,
      makeupGainDb: this.manualMakeupGainDb + limitedControlGainDb - this.autoBalanceGainDb,
    });

    // 反映を待つ間に適用中のゲインを下げるときは、滑らかに変えずにすぐ下げる。変えてすぐに再開すると、下がりきる
    // 前のゲインが鳴り始めに掛かるため。計測した音がまだ完全な無音の間だけなので、音の途切れは聞こえない
    if (
      this.curveShapeBeforeMeasurement !== null
      && this.fullSilenceSec > 0
      && targetLinearGain < this.currentLinearGain
    ) {
      this.currentLinearGain = targetLinearGain;
    }

    const estimatedOutputDb =
      compressedMeanSquare <= 0 || this.currentLinearGain <= 0
        ? DB_FLOOR
        : meanSquareToDb(compressedMeanSquare) + linearToDb(this.currentLinearGain);
    const inaudible =
      !sounding
      && this.loudnessState.loudnessDb !== null
      && estimatedOutputDb < MIXER_INAUDIBLE_OUTPUT_DB;
    const audibleCoeff =
      targetLinearGain < this.currentLinearGain ? this.downSmoothCoeff : this.upSmoothCoeff;
    const smoothCoeff = inaudible ? this.silentSmoothCoeff : audibleCoeff;

    this.currentLinearGain = applyPerSampleGain(
      compressedChannels,
      outputChannels,
      frameCount,
      this.currentLinearGain,
      targetLinearGain,
      smoothCoeff,
    );

    const outStats = measureMultiChannelStats(outputChannels);
    this.outputEnergyAccum += outStats.meanSquare * frameCount;
    this.outputFramesAccum += frameCount;
    this.pendingOutputPeak = Math.max(this.pendingOutputPeak, outStats.peak);
    this.framesSinceSnapshot += frameCount;

    if (this.framesSinceSnapshot < this.snapshotIntervalFrames) {
      return null;
    }
    this.framesSinceSnapshot %= this.snapshotIntervalFrames;
    const outMeanSquare =
      this.outputFramesAccum > 0 ? this.outputEnergyAccum / this.outputFramesAccum : 0;
    this.outputEnergyAccum = 0;
    this.outputFramesAccum = 0;
    const sourcePeak = this.pendingSourcePeak;
    const outputPeak = this.pendingOutputPeak;
    this.pendingSourcePeak = 0;
    this.pendingOutputPeak = 0;

    return {
      inRmsDb: sourceDb,
      inPeakDb: linearToDb(sourcePeak),
      outRmsDb: meanSquareToDb(outMeanSquare),
      outPeakDb: linearToDb(outputPeak),
      autoMakeupDb: this.autoMakeup ? appliedAutoMakeupDb : null,
      mixerAutoDb:
        this.autoBalance && this.ratioPercent > 0
          ? this.autoBalanceGainDb + this.allocationGainDb
          : null,
      fullSilenceSec: this.fullSilenceSec,
    };
  }
}
