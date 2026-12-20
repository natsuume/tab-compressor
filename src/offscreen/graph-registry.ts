import { DB_FLOOR } from '@/shared/constants';
import {
  DEFAULT_MASTER_SETTINGS,
  pickNewerMasterSettings,
  type MasterSettings,
} from '@/shared/master-settings';
import {
  DEFAULT_MIXER_SETTINGS,
  pickNewerMixerSettings,
  type MixerSettings,
} from '@/shared/mixer-settings';
import { DEFAULT_MIXER_RATIO_PERCENT } from '@/shared/tab-mixer';
import type {
  MasterLevelWorkletSnapshot,
  TabChannelWorkletSnapshot,
} from '@/shared/tab-level-processor-core';
import {
  applyMasterParams,
  buildConstraintsForTabStream,
  createMasterAudioBus,
  createTabAudioGraph,
  disposeGraph,
  ensureAudioWorkletLoaded,
  postMasterWorkletCommand,
  postTabChannelCommand,
  type AudioGraph,
  type MasterAudioBus,
} from './audio-graph';

export type RegistryEntry = {
  tabId: number;
  graph: AudioGraph;
  ratioPercent: number;
  latestSnapshot: TabChannelWorkletSnapshot;
};

let audioContext: AudioContext | null = null;
let masterBus: MasterAudioBus | null = null;
let latestMasterSnapshot: MasterLevelWorkletSnapshot | null = null;

const entries = new Map<number, RegistryEntry>();

let masterSettings: MasterSettings = DEFAULT_MASTER_SETTINGS;
let mixerSettings: MixerSettings = DEFAULT_MIXER_SETTINGS;

const createInitialTabSnapshot = (ratioPercent: number): TabChannelWorkletSnapshot => ({
  outRmsDb: DB_FLOOR,
  mixerAutoDb: mixerSettings.autoBalance && ratioPercent > 0 ? 0 : null,
  fullSilenceSec: 0,
});

const createIdleMasterSnapshot = (): MasterLevelWorkletSnapshot => ({
  inRmsDb: DB_FLOOR,
  inPeakDb: DB_FLOOR,
  autoMakeupDb: masterSettings.params.autoMakeup && entries.size > 0 ? 0 : null,
});

export const applyMasterSettings = (incoming: MasterSettings): void => {
  const prevAutoMakeup = masterSettings.params.autoMakeup;
  masterSettings = pickNewerMasterSettings(masterSettings, incoming);
  if (masterBus !== null && audioContext !== null) {
    applyMasterParams(masterBus, masterSettings.params, audioContext.currentTime);
    if (latestMasterSnapshot !== null && prevAutoMakeup !== masterSettings.params.autoMakeup) {
      latestMasterSnapshot = {
        ...latestMasterSnapshot,
        autoMakeupDb: masterSettings.params.autoMakeup && entries.size > 0 ? 0 : null,
      };
    }
  }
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

const ensureMasterBus = (ctx: AudioContext): MasterAudioBus => {
  if (masterBus !== null) return masterBus;
  const bus = createMasterAudioBus(ctx, masterSettings.params);
  bus.masterWorkletNode.port.onmessage = (
    event: MessageEvent<MasterLevelWorkletSnapshot>,
  ): void => {
    if (entries.size === 0) return;
    latestMasterSnapshot = event.data;
  };
  masterBus = bus;
  latestMasterSnapshot = createIdleMasterSnapshot();
  return bus;
};

const captureStream = async (streamId: string): Promise<MediaStream> => {
  const constraints = buildConstraintsForTabStream(streamId);
  const stream = await navigator.mediaDevices.getUserMedia(
    constraints as MediaStreamConstraints,
  );
  const ctx = getAudioContext();
  if (ctx.state === 'suspended') {
    await ctx.resume();
  }
  return stream;
};

export const setStreamForTab = async (
  tabId: number,
  streamId: string,
  ratioPercent: number,
): Promise<void> => {
  if (entries.has(tabId)) {
    removeTab(tabId);
  }
  const ctx = getAudioContext();
  const [stream] = await Promise.all([
    captureStream(streamId),
    ensureAudioWorkletLoaded(ctx),
  ]);
  const bus = ensureMasterBus(ctx);
  const graph = createTabAudioGraph(ctx, bus, stream, {
    tabId,
    ratioPercent,
    autoBalance: mixerSettings.autoBalance,
    targetLevelDb: mixerSettings.targetLevelDb,
  });
  const entry: RegistryEntry = {
    tabId,
    graph,
    ratioPercent,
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
  if (entries.size === 0 && masterBus !== null) {
    postMasterWorkletCommand(masterBus, { type: 'reset-master' });
    latestMasterSnapshot = createIdleMasterSnapshot();
  }
};

export const clearAll = (): void => {
  for (const [tabId] of entries) {
    removeTab(tabId);
  }
};

export const listEntries = (): ReadonlyArray<RegistryEntry> => Array.from(entries.values());

export const hasTab = (tabId: number): boolean => entries.has(tabId);

export const getMasterBus = (): MasterAudioBus | null => masterBus;

export const getLatestMasterSnapshot = (): MasterLevelWorkletSnapshot | null =>
  latestMasterSnapshot;
