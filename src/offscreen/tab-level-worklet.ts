import { createKWeightedMeter } from '@/shared/k-weighting';
import {
  MixerChannelGroup,
  TAB_CHANNEL_PROCESSOR_NAME,
  TabChannelCore,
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
  curveShape: { threshold: 0, knee: 0, ratio: 1 },
  attackMs: 0,
};

class TabChannelWorkletProcessor extends AudioWorkletProcessor {
  private readonly core: TabChannelCore;

  constructor(options?: AudioWorkletNodeOptions) {
    super(options);
    const rawOptions = (options?.processorOptions ?? DEFAULT_CHANNEL_OPTIONS) as TabChannelProcessorOptions;
    this.core = new TabChannelCore(
      sampleRate,
      rawOptions,
      sharedChannelGroup,
      createKWeightedMeter(sampleRate),
    );
    this.port.onmessage = (event: MessageEvent<TabChannelWorkletCommand>): void => {
      this.core.handleCommand(event.data);
    };
  }

  override process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.core.isDisposed()) {
      return false;
    }
    // input 0 はコンプレッサーを通した音、input 1 はコンプレッサーを通る前の音 (audio-graph.ts の経路を参照)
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
