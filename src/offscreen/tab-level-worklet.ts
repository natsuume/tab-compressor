import {
  MASTER_LEVEL_PROCESSOR_NAME,
  MasterLevelCore,
  MixerChannelGroup,
  TAB_CHANNEL_PROCESSOR_NAME,
  TabChannelCore,
  type MasterLevelProcessorOptions,
  type MasterLevelWorkletCommand,
  type TabChannelProcessorOptions,
  type TabChannelWorkletCommand,
} from '@/shared/tab-level-processor-core';

// AudioWorkletGlobalScope の最小限の型宣言。
declare const sampleRate: number;

declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: AudioWorkletNodeOptions);
  abstract process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean;
}

declare const registerProcessor: (
  name: string,
  processorCtor: new (options?: AudioWorkletNodeOptions) => AudioWorkletProcessor,
) => void;

// 同一 AudioContext 内の全チャンネルストリップで共有するグループ。
const sharedChannelGroup = new MixerChannelGroup();

const DEFAULT_CHANNEL_OPTIONS: TabChannelProcessorOptions = {
  tabId: 0,
  ratioPercent: 100,
  autoBalance: false,
  targetLevelDb: -24,
  autoMakeup: false,
  manualMakeupGainDb: 0,
};

class TabChannelWorkletProcessor extends AudioWorkletProcessor {
  private readonly core: TabChannelCore;

  constructor(options?: AudioWorkletNodeOptions) {
    super(options);
    const rawOptions = (options?.processorOptions ?? DEFAULT_CHANNEL_OPTIONS) as TabChannelProcessorOptions;
    this.core = new TabChannelCore(sampleRate, rawOptions, sharedChannelGroup);
    this.port.onmessage = (event: MessageEvent<TabChannelWorkletCommand>): void => {
      this.core.handleCommand(event.data);
    };
  }

  override process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.core.isDisposed()) {
      return false;
    }
    const snapshot = this.core.processQuantum(
      inputs[0] ?? [],
      inputs[0] ?? [],
      outputs[0] ?? [],
    );
    if (snapshot !== null) {
      this.port.postMessage(snapshot);
    }
    return true;
  }
}

const DEFAULT_MASTER_OPTIONS: MasterLevelProcessorOptions = {
  autoMakeup: false,
  staticCompensationDb: 0,
};

class MasterLevelWorkletProcessor extends AudioWorkletProcessor {
  private readonly core: MasterLevelCore;

  constructor(options?: AudioWorkletNodeOptions) {
    super(options);
    const rawOptions = (options?.processorOptions ?? DEFAULT_MASTER_OPTIONS) as MasterLevelProcessorOptions;
    this.core = new MasterLevelCore(sampleRate, rawOptions);
    this.port.onmessage = (event: MessageEvent<MasterLevelWorkletCommand>): void => {
      this.core.handleCommand(event.data);
    };
  }

  override process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.core.isDisposed()) {
      return false;
    }
    const snapshot = this.core.processQuantum(
      inputs[0] ?? [],
      inputs[1] ?? [],
      outputs[0] ?? [],
    );
    if (snapshot !== null) {
      this.port.postMessage(snapshot);
    }
    return true;
  }
}

registerProcessor(TAB_CHANNEL_PROCESSOR_NAME, TabChannelWorkletProcessor);
registerProcessor(MASTER_LEVEL_PROCESSOR_NAME, MasterLevelWorkletProcessor);
