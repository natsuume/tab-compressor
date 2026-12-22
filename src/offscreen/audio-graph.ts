import type { CompressorParams } from '@/shared/compressor-params';
import { estimateAutoMakeupCompensationDb, type CurveShapeParams } from '@/shared/compressor-curve';
import { PARAM_SMOOTHING_TIME_CONSTANT } from '@/shared/constants';
import { computeLimiterCompensationDb, LIMITER_SETTINGS } from '@/shared/limiter';
import {
  TAB_CHANNEL_PROCESSOR_NAME,
  type TabChannelProcessorOptions,
  type TabChannelWorkletCommand,
} from '@/shared/tab-level-processor-core';
import tabLevelWorkletUrl from './tab-level-worklet?worker&url';

// ON の全タブの音を合算し、合算後のクリップを抑えて出力するバス。
export type OutputBus = {
  sumGain: GainNode;
  limiter: DynamicsCompressorNode;
  limiterCompensationGain: GainNode;
};

// ON のタブ 1 つ分の経路 (出力バスの sumGain へ接続する)。
export type AudioGraph = {
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
  compressor: DynamicsCompressorNode;
  staticCompensationGain: GainNode;
  channelNode: AudioWorkletNode;
};

const dbToLinear = (db: number): number => Math.pow(10, db / 20);

// Chrome の DynamicsCompressorNode が内部で掛けるメイクアップを打ち消す倍率。
const computeStaticCompensationLinear = (params: CompressorParams): number =>
  dbToLinear(estimateAutoMakeupCompensationDb(params));

const pickCurveShape = ({ threshold, knee, ratio }: CompressorParams): CurveShapeParams => ({
  threshold,
  knee,
  ratio,
});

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

// 出力バスの経路:
//   [各タブの channelNode] ─▶ sumGain ─▶ limiter ─▶ limiterCompensationGain ─▶ destination
export const createOutputBus = (ctx: AudioContext): OutputBus => {
  const sumGain = ctx.createGain();
  sumGain.channelCount = 2;
  sumGain.channelCountMode = 'explicit';
  sumGain.channelInterpretation = 'speakers';
  sumGain.gain.value = 1;

  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = LIMITER_SETTINGS.threshold;
  limiter.knee.value = LIMITER_SETTINGS.knee;
  limiter.ratio.value = LIMITER_SETTINGS.ratio;
  limiter.attack.value = LIMITER_SETTINGS.attackMs / 1000;
  limiter.release.value = LIMITER_SETTINGS.releaseMs / 1000;

  const limiterCompensationGain = ctx.createGain();
  limiterCompensationGain.gain.value = dbToLinear(computeLimiterCompensationDb());

  sumGain.connect(limiter);
  limiter.connect(limiterCompensationGain);
  limiterCompensationGain.connect(ctx.destination);

  return { sumGain, limiter, limiterCompensationGain };
};

export type CreateTabGraphInit = {
  tabId: number;
  params: CompressorParams;
  ratioPercent: number;
  autoBalance: boolean;
  targetLevelDb: number;
};

// タブごとの経路:
//   source ─┬─▶ compressor ─▶ staticCompensationGain ─(input 0)─▶ channelNode ─▶ [出力バスの sumGain]
//           └────────────────────────────────────────(input 1)─┘
// channelNode は、圧縮後の音 (input 0) の音量を計測し、Makeup・自動補正・比率の配分を掛ける。
// 圧縮前の音 (input 1) は、音が出ているかの判定・自動 Makeup・入力メーターの計測にだけ使う。
export const createTabAudioGraph = (
  ctx: AudioContext,
  outputBus: OutputBus,
  stream: MediaStream,
  init: CreateTabGraphInit,
): AudioGraph => {
  const { params } = init;
  const source = ctx.createMediaStreamSource(stream);

  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = params.threshold;
  compressor.knee.value = params.knee;
  compressor.ratio.value = params.ratio;
  compressor.attack.value = params.attackMs / 1000;
  compressor.release.value = params.releaseMs / 1000;

  const staticCompensationGain = ctx.createGain();
  staticCompensationGain.gain.value = computeStaticCompensationLinear(params);

  const processorOptions: TabChannelProcessorOptions = {
    tabId: init.tabId,
    ratioPercent: init.ratioPercent,
    autoBalance: init.autoBalance,
    targetLevelDb: init.targetLevelDb,
    autoMakeup: params.autoMakeup,
    manualMakeupGainDb: params.manualMakeupGainDb,
    curveShape: pickCurveShape(params),
    attackMs: params.attackMs,
  };
  const channelNode = new AudioWorkletNode(ctx, TAB_CHANNEL_PROCESSOR_NAME, {
    numberOfInputs: 2,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    // 圧縮の前後の音量を比べるため、2 つの入力のチャンネル数を揃える
    channelCount: 2,
    channelCountMode: 'explicit',
    processorOptions,
  });

  source.connect(compressor);
  compressor.connect(staticCompensationGain);
  staticCompensationGain.connect(channelNode, 0, 0);
  source.connect(channelNode, 0, 1);
  channelNode.connect(outputBus.sumGain);

  return { stream, source, compressor, staticCompensationGain, channelNode };
};

export const postTabChannelCommand = (
  graph: AudioGraph,
  command: TabChannelWorkletCommand,
): void => {
  graph.channelNode.port.postMessage(command);
};

export const applyCompressorParams = (
  graph: AudioGraph,
  params: CompressorParams,
  now: number,
  smoothing = PARAM_SMOOTHING_TIME_CONSTANT,
): void => {
  const { compressor, staticCompensationGain } = graph;
  compressor.threshold.setTargetAtTime(params.threshold, now, smoothing);
  compressor.knee.setTargetAtTime(params.knee, now, smoothing);
  compressor.ratio.setTargetAtTime(params.ratio, now, smoothing);
  compressor.attack.setTargetAtTime(params.attackMs / 1000, now, smoothing);
  compressor.release.setTargetAtTime(params.releaseMs / 1000, now, smoothing);
  staticCompensationGain.gain.setTargetAtTime(
    computeStaticCompensationLinear(params),
    now,
    smoothing,
  );
  postTabChannelCommand(graph, {
    type: 'set-compressor',
    autoMakeup: params.autoMakeup,
    manualMakeupGainDb: params.manualMakeupGainDb,
    curveShape: pickCurveShape(params),
    attackMs: params.attackMs,
  });
};

export const disposeGraph = (graph: AudioGraph): void => {
  postTabChannelCommand(graph, { type: 'dispose' });
  graph.channelNode.port.onmessage = null;
  try {
    graph.source.disconnect();
    graph.compressor.disconnect();
    graph.staticCompensationGain.disconnect();
    graph.channelNode.disconnect();
  } catch {
    // Already disconnected; ignore.
  }
  graph.stream.getTracks().forEach((track) => track.stop());
};
