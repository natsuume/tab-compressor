import type { CompressorParams } from '@/shared/compressor-params';
import { estimateAutoMakeupCompensationDb } from '@/shared/compressor-curve';
import { PARAM_SMOOTHING_TIME_CONSTANT } from '@/shared/constants';
import { computeLimiterCompensationDb, LIMITER_SETTINGS } from '@/shared/limiter';
import {
  MASTER_LEVEL_PROCESSOR_NAME,
  TAB_CHANNEL_PROCESSOR_NAME,
  type MasterLevelProcessorOptions,
  type MasterLevelWorkletCommand,
  type TabChannelProcessorOptions,
  type TabChannelWorkletCommand,
} from '@/shared/tab-level-processor-core';
import tabLevelWorkletUrl from './tab-level-worklet?worker&url';

// 全 ON タブの音声を合流させて一括処理するマスターバス。
export type MasterAudioBus = {
  sumGain: GainNode;
  compressor: DynamicsCompressorNode;
  masterWorkletNode: AudioWorkletNode;
  makeupGain: GainNode;
  limiter: DynamicsCompressorNode;
  limiterCompensationGain: GainNode;
  outputAnalyser: AnalyserNode;
  destination: AudioDestinationNode;
};

// ON タブ 1 つ分のチャンネルストリップ (マスターバスの sumGain へ接続する)。
export type AudioGraph = {
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
  channelNode: AudioWorkletNode;
};

const dbToLinear = (db: number): number => Math.pow(10, db / 20);

const computeMakeupLinear = (params: CompressorParams): number =>
  dbToLinear(estimateAutoMakeupCompensationDb(params) + params.manualMakeupGainDb);

// 出力メーターのアナライザーが保持するサンプル数。メーターを読む間隔 (30Hz、約 33 ms) より長くし
// (48 kHz で約 42.7 ms)、読み取りの間に鳴った短い音を取りこぼさない。
export const OUTPUT_ANALYSER_FFT_SIZE = 2048;

const workletReadyByContext = new WeakMap<AudioContext, Promise<void>>();

export const ensureAudioWorkletLoaded = (ctx: AudioContext): Promise<void> => {
  const existing = workletReadyByContext.get(ctx);
  if (existing !== undefined) return existing;
  const loading = ctx.audioWorklet.addModule(tabLevelWorkletUrl).catch((err: unknown) => {
    workletReadyByContext.delete(ctx);
    throw err;
  });
  workletReadyByContext.set(ctx, loading);
  return loading;
};

type TabMediaConstraints = MediaStreamConstraints & {
  audio: {
    mandatory: {
      chromeMediaSource: 'tab';
      chromeMediaSourceId: string;
    };
  };
};

export const buildConstraintsForTabStream = (streamId: string): TabMediaConstraints => ({
  audio: {
    mandatory: {
      chromeMediaSource: 'tab',
      chromeMediaSourceId: streamId,
    },
  },
  video: false,
});

// マスターバスの経路:
//   [各タブの channelNode] ─▶ sumGain ─┬─▶ compressor ─(input 0)─▶ masterWorkletNode ─▶ makeupGain
//                                     └───────────────(input 1)─┘
//   makeupGain ─▶ limiter ─▶ limiterCompensationGain ─▶ outputAnalyser ─▶ destination
export const createMasterAudioBus = (
  ctx: AudioContext,
  params: CompressorParams,
): MasterAudioBus => {
  const sumGain = ctx.createGain();
  sumGain.channelCount = 2;
  sumGain.channelCountMode = 'explicit';
  sumGain.channelInterpretation = 'speakers';
  sumGain.gain.value = 1;

  const compressor = ctx.createDynamicsCompressor();
  const processorOptions: MasterLevelProcessorOptions = {
    autoMakeup: params.autoMakeup,
    staticCompensationDb: estimateAutoMakeupCompensationDb(params),
  };
  const masterWorkletNode = new AudioWorkletNode(ctx, MASTER_LEVEL_PROCESSOR_NAME, {
    numberOfInputs: 2,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    processorOptions,
  });
  const makeupGain = ctx.createGain();
  const limiter = ctx.createDynamicsCompressor();
  const limiterCompensationGain = ctx.createGain();
  const outputAnalyser = ctx.createAnalyser();

  outputAnalyser.fftSize = OUTPUT_ANALYSER_FFT_SIZE;

  compressor.threshold.value = params.threshold;
  compressor.knee.value = params.knee;
  compressor.ratio.value = params.ratio;
  compressor.attack.value = params.attackMs / 1000;
  compressor.release.value = params.releaseMs / 1000;
  makeupGain.gain.value = computeMakeupLinear(params);

  limiter.threshold.value = LIMITER_SETTINGS.threshold;
  limiter.knee.value = LIMITER_SETTINGS.knee;
  limiter.ratio.value = LIMITER_SETTINGS.ratio;
  limiter.attack.value = LIMITER_SETTINGS.attackMs / 1000;
  limiter.release.value = LIMITER_SETTINGS.releaseMs / 1000;
  limiterCompensationGain.gain.value = dbToLinear(computeLimiterCompensationDb());

  sumGain.connect(compressor);
  compressor.connect(masterWorkletNode, 0, 0);
  sumGain.connect(masterWorkletNode, 0, 1);
  masterWorkletNode.connect(makeupGain);
  makeupGain.connect(limiter);
  limiter.connect(limiterCompensationGain);
  limiterCompensationGain.connect(outputAnalyser);
  outputAnalyser.connect(ctx.destination);

  return {
    sumGain,
    compressor,
    masterWorkletNode,
    makeupGain,
    limiter,
    limiterCompensationGain,
    outputAnalyser,
    destination: ctx.destination,
  };
};

export const postMasterWorkletCommand = (
  bus: MasterAudioBus,
  command: MasterLevelWorkletCommand,
): void => {
  bus.masterWorkletNode.port.postMessage(command);
};

export const applyMasterParams = (
  bus: MasterAudioBus,
  params: CompressorParams,
  now: number,
  smoothing = PARAM_SMOOTHING_TIME_CONSTANT,
): void => {
  const { compressor, makeupGain } = bus;
  compressor.threshold.setTargetAtTime(params.threshold, now, smoothing);
  compressor.knee.setTargetAtTime(params.knee, now, smoothing);
  compressor.ratio.setTargetAtTime(params.ratio, now, smoothing);
  compressor.attack.setTargetAtTime(params.attackMs / 1000, now, smoothing);
  compressor.release.setTargetAtTime(params.releaseMs / 1000, now, smoothing);
  makeupGain.gain.setTargetAtTime(computeMakeupLinear(params), now, smoothing);
  postMasterWorkletCommand(bus, {
    type: 'update-master-params',
    autoMakeup: params.autoMakeup,
    staticCompensationDb: estimateAutoMakeupCompensationDb(params),
  });
};

export type CreateTabGraphInit = {
  tabId: number;
  ratioPercent: number;
  autoBalance: boolean;
  targetLevelDb: number;
};

export const createTabAudioGraph = (
  ctx: AudioContext,
  masterBus: MasterAudioBus,
  stream: MediaStream,
  init: CreateTabGraphInit,
): AudioGraph => {
  const source = ctx.createMediaStreamSource(stream);
  const processorOptions: TabChannelProcessorOptions = {
    tabId: init.tabId,
    ratioPercent: init.ratioPercent,
    autoBalance: init.autoBalance,
    targetLevelDb: init.targetLevelDb,
    autoMakeup: false,
    manualMakeupGainDb: 0,
  };
  const channelNode = new AudioWorkletNode(ctx, TAB_CHANNEL_PROCESSOR_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    processorOptions,
  });

  source.connect(channelNode);
  channelNode.connect(masterBus.sumGain);

  return {
    stream,
    source,
    channelNode,
  };
};

export const postTabChannelCommand = (
  graph: AudioGraph,
  command: TabChannelWorkletCommand,
): void => {
  graph.channelNode.port.postMessage(command);
};

export const disposeGraph = (graph: AudioGraph): void => {
  postTabChannelCommand(graph, { type: 'dispose' });
  graph.channelNode.port.onmessage = null;
  try {
    graph.source.disconnect();
    graph.channelNode.disconnect();
  } catch {
    // Already disconnected; ignore.
  }
  graph.stream.getTracks().forEach((track) => track.stop());
};
