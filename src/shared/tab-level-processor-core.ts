import { INITIAL_AUTO_MAKEUP_STATE, stepAutoMakeup, type AutoMakeupState } from './auto-makeup';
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
import { stepRiseHoldSec, stepTabActivity } from './mixer-activity';
import {
  computeChannelLinearGain,
  computeMultiTabAllocationTargetDb,
  INITIAL_TAB_LOUDNESS_STATE,
  isTabSounding,
  MIXER_CONFIG,
  stepAutoBalanceGain,
  stepEffectiveOtherWeightSquare,
  stepTabLoudness,
  type TabLoudnessState,
} from './mixer-balance';
import { DEFAULT_MIXER_RATIO_PERCENT, ratioPercentToWeight } from './tab-mixer';

export const TAB_CHANNEL_PROCESSOR_NAME = 'tab-channel-processor';
export const MASTER_LEVEL_PROCESSOR_NAME = 'master-level-processor';

// Web Audio の 1 レンダー クォンタムの標準サンプル数。
const DEFAULT_QUANTUM_FRAMES = 128;

export type TabChannelProcessorOptions = {
  tabId: number;
  ratioPercent: number;
  autoBalance: boolean;
  targetLevelDb: number;
  // 自動 Makeup (圧縮の前後で音量が一致するように補う) を使うか
  autoMakeup: boolean;
  // 手動 Makeup (dB)。ミキサーが揃える音量には含めず、揃えた後の音量に加算する
  manualMakeupGainDb: number;
};

export type TabChannelWorkletCommand =
  | { type: 'set-ratio'; ratioPercent: number }
  | { type: 'set-makeup'; autoMakeup: boolean; manualMakeupGainDb: number }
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
  // 自動 Makeup のゲイン (dB)。自動 Makeup が OFF なら null
  autoMakeupDb: number | null;
  // ミキサーの自動補正と配分の合計 (dB)。自動追従が OFF か比率 0% なら null
  mixerAutoDb: number | null;
  fullSilenceSec: number;
};

export type MasterLevelProcessorOptions = {
  autoMakeup: boolean;
  staticCompensationDb: number;
};

export type MasterLevelWorkletCommand =
  | { type: 'update-master-params'; autoMakeup: boolean; staticCompensationDb: number }
  | { type: 'reset-master' }
  | { type: 'dispose' };

export type MasterLevelWorkletSnapshot = {
  inRmsDb: number;
  inPeakDb: number;
  autoMakeupDb: number | null;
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
// 複数タブ同時再生時の合成音量がマスターの目標音量を超えないようパワー配分する。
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

// タブ 1 つ分のチャンネルストリップ (マスターバス合流前の音量計測・自動追従・比率配分)。
export class TabChannelCore {
  private readonly sampleRate: number;
  private readonly tabId: number;
  private readonly group: MixerChannelGroup;
  private readonly windowBlocks: number;
  private readonly downSmoothCoeff: number;
  private readonly upSmoothCoeff: number;
  private readonly silentSmoothCoeff: number;
  private readonly snapshotIntervalFrames: number;
  private readonly energyRing: BlockEnergyRing;

  private ratioPercent: number;
  private autoBalance: boolean;
  private targetLevelDb: number;

  private loudnessState: TabLoudnessState = INITIAL_TAB_LOUDNESS_STATE;
  private autoBalanceGainDb = 0;
  private effectiveOtherWeightSq = 0;
  private allocationGainDb = 0;
  private fullSilenceSec = 0;
  private riseHoldSec = 0;
  // 窓 (40 ms) の平均エネルギーがゲート以上のブロックが続いている数。初期音量を確定する判定に使う
  private windowAboveGateBlocks = 0;

  private currentLinearGain: number;
  private framesSinceSnapshot = 0;
  private outputEnergyAccum = 0;
  private outputFramesAccum = 0;
  private disposed = false;

  constructor(
    sampleRate: number,
    options: TabChannelProcessorOptions,
    group = new MixerChannelGroup(),
  ) {
    this.sampleRate = sampleRate;
    this.tabId = options.tabId;
    this.group = group;
    this.windowBlocks = Math.max(
      1,
      Math.round((LEVELER_ENERGY_WINDOW_SEC * sampleRate) / DEFAULT_QUANTUM_FRAMES),
    );
    this.downSmoothCoeff = computeOnePoleCoeff(sampleRate, LEVELER_DOWN_APPLY_SMOOTHING_SEC);
    this.upSmoothCoeff = computeOnePoleCoeff(sampleRate, LEVELER_UP_APPLY_SMOOTHING_SEC);
    this.silentSmoothCoeff = computeOnePoleCoeff(sampleRate, LEVELER_SILENT_APPLY_SMOOTHING_SEC);
    this.snapshotIntervalFrames = Math.max(1, Math.round(sampleRate / METER_HZ));
    this.energyRing = new BlockEnergyRing(this.windowBlocks, 0);

    this.ratioPercent = options.ratioPercent;
    this.autoBalance = options.autoBalance;
    this.targetLevelDb = options.targetLevelDb;
    const initialWeight = ratioPercentToWeight(options.ratioPercent);
    this.currentLinearGain = Math.min(1, initialWeight);
    this.group.updateChannel(this.tabId, initialWeight, false);
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  handleCommand(command: TabChannelWorkletCommand): void {
    switch (command.type) {
      case 'set-ratio': {
        this.ratioPercent = command.ratioPercent;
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
      case 'set-makeup':
        break;
      case 'reset-mixer': {
        this.ratioPercent = DEFAULT_MIXER_RATIO_PERCENT;
        this.loudnessState = INITIAL_TAB_LOUDNESS_STATE;
        this.autoBalanceGainDb = 0;
        this.effectiveOtherWeightSq = 0;
        this.allocationGainDb = 0;
        this.windowAboveGateBlocks = 0;
        this.energyRing.reset();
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

  // compressedChannels は、このタブのコンプレッサーを通り、静的補正 (Chrome の内部メイクアップの打ち消し) を
  // 掛けた音。sourceChannels はコンプレッサーを通る前の音。compressedChannels に Makeup とミキサーのゲインを
  // 掛けて outputChannels に書く。
  processQuantum(
    _compressedChannels: readonly Float32Array[],
    sourceChannels: readonly Float32Array[],
    outputChannels: readonly Float32Array[],
  ): TabChannelWorkletSnapshot | null {
    const inputChannels = sourceChannels;
    if (this.disposed) return null;

    const frameCount = outputChannels[0]?.length ?? inputChannels[0]?.length ?? 0;
    if (frameCount <= 0) return null;

    const dtSec = frameCount / this.sampleRate;
    const inputStats = measureMultiChannelStats(inputChannels);
    this.energyRing.push(inputStats.meanSquare);

    const windowMeanSquare = this.energyRing.average(0) ?? 0;
    const rawWindowDb = meanSquareToDb(windowMeanSquare);
    if (rawWindowDb >= MIXER_CONFIG.gateDb) {
      this.windowAboveGateBlocks += 1;
    } else {
      this.windowAboveGateBlocks = 0;
    }
    const activity = stepTabActivity(this.fullSilenceSec, rawWindowDb, dtSec);
    this.fullSilenceSec = activity.fullSilenceSec;
    if (activity.becameInactive) {
      this.loudnessState = INITIAL_TAB_LOUDNESS_STATE;
      this.autoBalanceGainDb = Math.min(this.autoBalanceGainDb, 0);
      this.windowAboveGateBlocks = 0;
    }

    // 初回発音時は、窓の平均がゲート以上の状態が窓の長さ (40 ms) 分続き、窓が鳴り始めた後の音で
    // 入れ替わってから初期音量を確定する。ブロックごとではなく窓の平均で見るため、窓より短い無音を
    // 挟み続ける断続的な音でも確定できる。
    const onsetReady =
      this.loudnessState.loudnessDb !== null || this.windowAboveGateBlocks >= this.windowBlocks;
    const measuredDb = onsetReady && windowMeanSquare > 0 ? rawWindowDb : null;
    this.loudnessState = stepTabLoudness(this.loudnessState, {
      inputDb: measuredDb ?? DB_FLOOR,
      balanceLevelDb: measuredDb,
      dtSec,
      silenceDtSec: dtSec,
      autoBalanceGainDb: this.autoBalanceGainDb,
    });
    if (!this.autoBalance && this.loudnessState.levelsBeforeRise !== null) {
      this.loudnessState = { ...this.loudnessState, levelsBeforeRise: null };
    }

    const sounding = isTabSounding(this.loudnessState);
    const weight = ratioPercentToWeight(this.ratioPercent);
    this.group.updateChannel(this.tabId, weight, sounding);

    const measured =
      measuredDb !== null
      && measuredDb >= MIXER_CONFIG.gateDb
      && this.loudnessState.loudnessDb !== null;
    this.riseHoldSec = stepRiseHoldSec(this.riseHoldSec, this.fullSilenceSec, measured, dtSec);

    const rawOtherSq = this.group.otherSoundingWeightSquareSum(this.tabId);
    this.effectiveOtherWeightSq = stepEffectiveOtherWeightSquare(
      this.effectiveOtherWeightSq,
      rawOtherSq,
      dtSec,
    );
    this.allocationGainDb = computeMultiTabAllocationTargetDb(weight, this.effectiveOtherWeightSq);

    if (this.autoBalance) {
      this.autoBalanceGainDb = stepAutoBalanceGain({
        gainDb: this.autoBalanceGainDb,
        loudnessDb: this.loudnessState.loudnessDb,
        sounding,
        targetLevelDb: this.targetLevelDb,
        dtSec,
        riseHeld: this.riseHoldSec > 0,
        revertToGainDb: this.loudnessState.revertToGainDb,
      });
    } else {
      this.autoBalanceGainDb = 0;
    }

    const targetLinearGain = computeChannelLinearGain({
      ratioPercent: this.ratioPercent,
      autoBalance: this.autoBalance,
      autoBalanceGainDb: this.autoBalanceGainDb,
      allocationGainDb: this.allocationGainDb,
    });

    const estimatedOutputDb =
      windowMeanSquare <= 0 || this.currentLinearGain <= 0
        ? DB_FLOOR
        : rawWindowDb + linearToDb(this.currentLinearGain);
    const inaudible =
      !sounding
      && this.loudnessState.loudnessDb !== null
      && estimatedOutputDb < MIXER_INAUDIBLE_OUTPUT_DB;
    const audibleCoeff =
      targetLinearGain < this.currentLinearGain ? this.downSmoothCoeff : this.upSmoothCoeff;
    const smoothCoeff = inaudible ? this.silentSmoothCoeff : audibleCoeff;

    this.currentLinearGain = applyPerSampleGain(
      inputChannels,
      outputChannels,
      frameCount,
      this.currentLinearGain,
      targetLinearGain,
      smoothCoeff,
    );

    const outStats = measureMultiChannelStats(outputChannels);
    this.outputEnergyAccum += outStats.meanSquare * frameCount;
    this.outputFramesAccum += frameCount;
    this.framesSinceSnapshot += frameCount;

    if (this.framesSinceSnapshot < this.snapshotIntervalFrames) {
      return null;
    }
    this.framesSinceSnapshot %= this.snapshotIntervalFrames;
    const outMeanSquare =
      this.outputFramesAccum > 0 ? this.outputEnergyAccum / this.outputFramesAccum : 0;
    this.outputEnergyAccum = 0;
    this.outputFramesAccum = 0;

    return {
      inRmsDb: DB_FLOOR,
      inPeakDb: DB_FLOOR,
      outRmsDb: meanSquareToDb(outMeanSquare),
      outPeakDb: DB_FLOOR,
      autoMakeupDb: null,
      mixerAutoDb:
        this.autoBalance && this.ratioPercent > 0
          ? this.autoBalanceGainDb + this.allocationGainDb
          : null,
      fullSilenceSec: this.fullSilenceSec,
    };
  }
}

// 全タブの音声を合成したマスターバス用の計測・自動 Makeup 制御コア。
// input 0 に masterCompressor の出力、input 1 に masterCompressor 手前の合成入力を受け取る。
export class MasterLevelCore {
  private readonly sampleRate: number;
  private readonly preDelayBlocks: number;
  private readonly downSmoothCoeff: number;
  private readonly upSmoothCoeff: number;
  private readonly snapshotIntervalFrames: number;
  private readonly inputEnergyRing: BlockEnergyRing;
  private readonly compressedEnergyRing: BlockEnergyRing;

  private autoMakeup: boolean;
  private staticCompensationDb: number;
  private autoMakeupState: AutoMakeupState = INITIAL_AUTO_MAKEUP_STATE;

  private currentLinearGain = 1;
  private framesSinceSnapshot = 0;
  private pendingInputPeak = 0;
  private disposed = false;

  constructor(sampleRate: number, options: MasterLevelProcessorOptions) {
    this.sampleRate = sampleRate;
    const windowBlocks = Math.max(
      1,
      Math.round((LEVELER_ENERGY_WINDOW_SEC * sampleRate) / DEFAULT_QUANTUM_FRAMES),
    );
    this.preDelayBlocks = Math.max(
      0,
      Math.ceil((COMPRESSOR_PRE_DELAY_SEC * sampleRate) / DEFAULT_QUANTUM_FRAMES),
    );
    this.downSmoothCoeff = computeOnePoleCoeff(sampleRate, LEVELER_DOWN_APPLY_SMOOTHING_SEC);
    this.upSmoothCoeff = computeOnePoleCoeff(sampleRate, LEVELER_UP_APPLY_SMOOTHING_SEC);
    this.snapshotIntervalFrames = Math.max(1, Math.round(sampleRate / METER_HZ));
    this.inputEnergyRing = new BlockEnergyRing(windowBlocks, this.preDelayBlocks);
    this.compressedEnergyRing = new BlockEnergyRing(windowBlocks, 0);

    this.autoMakeup = options.autoMakeup;
    this.staticCompensationDb = options.staticCompensationDb;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  handleCommand(command: MasterLevelWorkletCommand): void {
    switch (command.type) {
      case 'update-master-params': {
        if (this.autoMakeup !== command.autoMakeup) {
          this.autoMakeupState = INITIAL_AUTO_MAKEUP_STATE;
        }
        this.autoMakeup = command.autoMakeup;
        this.staticCompensationDb = command.staticCompensationDb;
        break;
      }
      case 'reset-master': {
        this.autoMakeupState = INITIAL_AUTO_MAKEUP_STATE;
        this.inputEnergyRing.reset();
        this.compressedEnergyRing.reset();
        this.currentLinearGain = 1;
        this.pendingInputPeak = 0;
        break;
      }
      case 'dispose': {
        this.disposed = true;
        break;
      }
    }
  }

  processQuantum(
    compressedChannels: readonly Float32Array[],
    masterInputChannels: readonly Float32Array[],
    outputChannels: readonly Float32Array[],
  ): MasterLevelWorkletSnapshot | null {
    if (this.disposed) return null;

    const frameCount =
      outputChannels[0]?.length
      ?? compressedChannels[0]?.length
      ?? masterInputChannels[0]?.length
      ?? 0;
    if (frameCount <= 0) return null;

    const dtSec = frameCount / this.sampleRate;
    const inputStats = measureMultiChannelStats(masterInputChannels);
    const compressedStats = measureMultiChannelStats(compressedChannels);

    if (inputStats.peak > this.pendingInputPeak) {
      this.pendingInputPeak = inputStats.peak;
    }

    this.inputEnergyRing.push(inputStats.meanSquare);
    this.compressedEnergyRing.push(compressedStats.meanSquare);

    const latestInputMeanSquare = this.inputEnergyRing.average(0) ?? 0;
    const alignedInputMeanSquare = this.inputEnergyRing.average(this.preDelayBlocks);
    const compressedWindowMeanSquare = this.compressedEnergyRing.average(0) ?? 0;

    let autoMakeupDb: number | null = null;
    if (this.autoMakeup) {
      if (alignedInputMeanSquare !== null) {
        this.autoMakeupState = stepAutoMakeup(this.autoMakeupState, {
          inputMeanSquare: alignedInputMeanSquare,
          compressedMeanSquare: compressedWindowMeanSquare,
          staticCompensationDb: this.staticCompensationDb,
          dtSec,
        });
      }
      autoMakeupDb = this.autoMakeupState.gainDb;
    } else {
      this.autoMakeupState = INITIAL_AUTO_MAKEUP_STATE;
    }

    const targetLinearGain = dbToLinear(autoMakeupDb ?? 0);
    const smoothCoeff =
      targetLinearGain < this.currentLinearGain ? this.downSmoothCoeff : this.upSmoothCoeff;

    this.currentLinearGain = applyPerSampleGain(
      compressedChannels,
      outputChannels,
      frameCount,
      this.currentLinearGain,
      targetLinearGain,
      smoothCoeff,
    );

    this.framesSinceSnapshot += frameCount;
    if (this.framesSinceSnapshot < this.snapshotIntervalFrames) {
      return null;
    }
    this.framesSinceSnapshot %= this.snapshotIntervalFrames;
    const snapshotPeak = this.pendingInputPeak;
    this.pendingInputPeak = 0;

    return {
      inRmsDb: meanSquareToDb(latestInputMeanSquare),
      inPeakDb: linearToDb(snapshotPeak),
      autoMakeupDb,
    };
  }
}
