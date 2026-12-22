import type { CompressorParams } from '@/shared/compressor-params';
import { DB_FLOOR } from '@/shared/constants';
import {
  DEFAULT_COMMON_COMPRESSOR_SETTINGS,
  pickNewerCommonCompressorSettings,
  type CommonCompressorSettings,
} from '@/shared/common-compressor-settings';
import {
  DEFAULT_MIXER_SETTINGS,
  pickNewerMixerSettings,
  type MixerSettings,
} from '@/shared/mixer-settings';
import { DEFAULT_MIXER_RATIO_PERCENT } from '@/shared/tab-mixer';
import {
  resolveCompressorSettings,
  type TabCompressorOverride,
} from '@/shared/tab-compressor-override';
import type { TabChannelWorkletSnapshot } from '@/shared/tab-level-processor-core';
import {
  applyCompressorParams,
  buildConstraintsForTabStream,
  createOutputBus,
  createTabAudioGraph,
  disposeGraph,
  ensureAudioWorkletLoaded,
  postTabChannelCommand,
  type AudioGraph,
  type OutputBus,
} from './audio-graph';

export type RegistryEntry = {
  tabId: number;
  graph: AudioGraph;
  ratioPercent: number;
  // このタブだけの設定の上書き。無ければ null (共通設定を使う)
  compressorOverride: TabCompressorOverride | null;
  latestSnapshot: TabChannelWorkletSnapshot;
};

let audioContext: AudioContext | null = null;
let outputBus: OutputBus | null = null;

const entries = new Map<number, RegistryEntry>();

let commonSettings: CommonCompressorSettings = DEFAULT_COMMON_COMPRESSOR_SETTINGS;
let mixerSettings: MixerSettings = DEFAULT_MIXER_SETTINGS;

const createInitialTabSnapshot = (ratioPercent: number): TabChannelWorkletSnapshot => ({
  inRmsDb: DB_FLOOR,
  inPeakDb: DB_FLOOR,
  outRmsDb: DB_FLOOR,
  outPeakDb: DB_FLOOR,
  autoMakeupDb: null,
  mixerAutoDb: mixerSettings.autoBalance && ratioPercent > 0 ? 0 : null,
  fullSilenceSec: 0,
});

const resolveParams = (compressorOverride: TabCompressorOverride | null): CompressorParams =>
  resolveCompressorSettings(commonSettings, compressorOverride).params;

const applyEntryCompressorParams = (entry: RegistryEntry): void => {
  const params = resolveParams(entry.compressorOverride);
  applyCompressorParams(entry.graph, params, entry.graph.compressor.context.currentTime);
};

// 共通設定を更新し、上書きが有効でない全タブのコンプレッサーに反映する。
export const applyCommonCompressorSettings = (incoming: CommonCompressorSettings): void => {
  commonSettings = pickNewerCommonCompressorSettings(commonSettings, incoming);
  for (const entry of entries.values()) {
    if (entry.compressorOverride?.enabled === true) continue;
    applyEntryCompressorParams(entry);
  }
};

export const setTabCompressorOverride = (
  tabId: number,
  compressorOverride: TabCompressorOverride | null,
): boolean => {
  const entry = entries.get(tabId);
  if (entry === undefined) return false;
  entry.compressorOverride = compressorOverride;
  applyEntryCompressorParams(entry);
  return true;
};

export const applyMixerSettings = (incoming: MixerSettings): void => {
  mixerSettings = pickNewerMixerSettings(mixerSettings, incoming);
  for (const entry of entries.values()) {
    postTabChannelCommand(entry.graph, {
      type: 'set-mixer-settings',
      autoBalance: mixerSettings.autoBalance,
      targetLevelDb: mixerSettings.targetLevelDb,
    });
    if (!mixerSettings.autoBalance) {
      entry.latestSnapshot = {
        ...entry.latestSnapshot,
        mixerAutoDb: null,
      };
    }
  }
};

const notifyGraphLost = (tabId: number): void => {
  void chrome.runtime.sendMessage({ type: 'GRAPH_LOST', tabId }).catch(() => undefined);
};

const watchStreamLifecycle = (tabId: number, graph: AudioGraph): void => {
  const handleEnded = (): void => {
    if (entries.get(tabId)?.graph !== graph) return;
    removeTab(tabId);
    notifyGraphLost(tabId);
  };
  for (const track of graph.stream.getAudioTracks()) {
    track.addEventListener('ended', handleEnded, { once: true });
  }
};

const getAudioContext = (): AudioContext => {
  if (audioContext === null) {
    audioContext = new AudioContext({ latencyHint: 'interactive' });
  }
  return audioContext;
};

const ensureOutputBus = (ctx: AudioContext): OutputBus => {
  outputBus ??= createOutputBus(ctx);
  return outputBus;
};

// キャプチャしたストリームの track を止め、タブのキャプチャを解放する。
// tabCapture は同じタブを同時に 1 つしかキャプチャできないため、グラフに登録できなかったストリームを
// 止め損ねると、そのタブを再び ON にできなくなる。
const stopStreamTracks = (stream: MediaStream): void => {
  stream.getTracks().forEach((track) => track.stop());
};

const captureStream = async (streamId: string): Promise<MediaStream> => {
  const constraints = buildConstraintsForTabStream(streamId);
  const stream = await navigator.mediaDevices.getUserMedia(
    constraints as MediaStreamConstraints,
  );
  try {
    const ctx = getAudioContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
  } catch (err) {
    stopStreamTracks(stream);
    throw err;
  }
  return stream;
};

export const setStreamForTab = async (
  tabId: number,
  streamId: string,
  ratioPercent: number,
  compressorOverride: TabCompressorOverride | null,
): Promise<void> => {
  if (entries.has(tabId)) {
    removeTab(tabId);
  }
  const ctx = getAudioContext();
  // キャプチャと worklet の読み込みを並行して待つ。Promise.all だと片方が失敗した時点で reject され、
  // もう片方で取得したストリームが止まらずに残るため、両方の結果を受け取ってから分岐する。
  const [captured, workletLoaded] = await Promise.allSettled([
    captureStream(streamId),
    ensureAudioWorkletLoaded(ctx),
  ]);
  if (captured.status === 'rejected') {
    throw captured.reason;
  }
  const stream = captured.value;
  let graph: AudioGraph;
  try {
    if (workletLoaded.status === 'rejected') {
      throw workletLoaded.reason;
    }
    // worklet の読み込みを待つ間にキャプチャが終わっていると、ended イベントは監視
    // (watchStreamLifecycle) を付ける前に過ぎている。音の出ないグラフを登録しないよう失敗として扱う。
    // ここから監視を付けるまでの間には await が無いので、この後に終わった場合は監視が捕まえる
    if (stream.getAudioTracks().some((track) => track.readyState === 'ended')) {
      throw new Error('tab capture ended before the graph was created');
    }
    const bus = ensureOutputBus(ctx);
    graph = createTabAudioGraph(ctx, bus, stream, {
      tabId,
      params: resolveParams(compressorOverride),
      ratioPercent,
      autoBalance: mixerSettings.autoBalance,
      targetLevelDb: mixerSettings.targetLevelDb,
    });
  } catch (err) {
    stopStreamTracks(stream);
    throw err;
  }
  const entry: RegistryEntry = {
    tabId,
    graph,
    ratioPercent,
    compressorOverride,
    latestSnapshot: createInitialTabSnapshot(ratioPercent),
  };
  graph.channelNode.port.onmessage = (event: MessageEvent<TabChannelWorkletSnapshot>): void => {
    if (entries.get(tabId) !== entry) return;
    entry.latestSnapshot = event.data;
  };
  entries.set(tabId, entry);
  watchStreamLifecycle(tabId, graph);
};

export const setTabMixerRatio = (tabId: number, ratioPercent: number): boolean => {
  const entry = entries.get(tabId);
  if (entry === undefined) return false;
  entry.ratioPercent = ratioPercent;
  postTabChannelCommand(entry.graph, {
    type: 'set-ratio',
    ratioPercent,
  });
  if (ratioPercent <= 0) {
    entry.latestSnapshot = { ...entry.latestSnapshot, mixerAutoDb: null };
  }
  return true;
};

export const resetTabMixer = (tabId: number): boolean => {
  const entry = entries.get(tabId);
  if (entry === undefined) return false;
  entry.ratioPercent = DEFAULT_MIXER_RATIO_PERCENT;
  postTabChannelCommand(entry.graph, { type: 'reset-mixer' });
  entry.latestSnapshot = {
    ...entry.latestSnapshot,
    mixerAutoDb: mixerSettings.autoBalance ? 0 : null,
  };
  return true;
};

export const removeTab = (tabId: number): void => {
  const entry = entries.get(tabId);
  if (entry === undefined) return;
  disposeGraph(entry.graph);
  entries.delete(tabId);
};

export const clearAll = (): void => {
  for (const [tabId] of entries) {
    removeTab(tabId);
  }
};

export const listEntries = (): ReadonlyArray<RegistryEntry> => Array.from(entries.values());

export const hasTab = (tabId: number): boolean => entries.has(tabId);
