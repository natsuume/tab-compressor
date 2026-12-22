import {
  isMsg,
  OFFSCREEN_NO_GRAPH_ERROR,
  OFFSCREEN_TARGET,
  type Msg,
} from '@/shared/messages';
import { tabStorageKey, type TabState } from '@/shared/tab-state';
import {
  AUTO_ENABLE_SETTINGS_STORAGE_KEY,
  decideAutoEnableState,
  loadAutoEnableSettings,
} from '@/shared/auto-enable-settings';
import { decideTabBadge } from '@/shared/tab-badge';
import { decideToggleAction, resolveTurnOnState } from '@/shared/tab-toggle';
import {
  COMMON_COMPRESSOR_SETTINGS_STORAGE_KEY,
  DEFAULT_COMMON_COMPRESSOR_SETTINGS,
  loadCommonCompressorSettings,
} from '@/shared/common-compressor-settings';
import { DEFAULT_MIXER_SETTINGS, loadMixerSettings } from '@/shared/mixer-settings';
import { isPageChange } from '@/shared/page-change';
import {
  loadTabCompressorOverride,
  parseTabCompressorOverrideStorageKey,
  tabCompressorOverrideStorageKey,
} from '@/shared/tab-compressor-override';
import {
  DEFAULT_MIXER_RATIO_PERCENT,
  loadMixerRatioPercent,
  loadTabPageUrl,
  mixerPageUrlStorageKey,
  mixerRatioStorageKey,
  mixerTitleStorageKey,
  removeTabPageUrl,
  saveMixerRatioPercent,
  saveTabPageUrl,
  saveTabTitle,
} from '@/shared/tab-mixer';
import { ensureOffscreenDocument } from './offscreen-manager';
import {
  clearManuallyDisabledTabs,
  isTabManuallyDisabled,
  markTabManuallyDisabled,
  unmarkTabManuallyDisabled,
} from './manually-disabled-tabs';
import { getTabMediaStreamId } from './capture-stream';
import { clearTabAutoOff, isTabAutoOff, markTabAutoOff } from './auto-off-tabs';
import { clearTabErrorBadge, showTabBadge, showTabErrorBadge } from './tab-badge-view';
import { createToggleContextMenu, registerToggleShortcutAndMenu } from './toggle-shortcut-and-menu';

const MONITORED_TABS_KEY = '__monitored_tabs__';

let monitoredTabsCache: Set<number> | null = null;
let monitoredOpsChain: Promise<unknown> = Promise.resolve();

const persistMonitoredTabs = async (set: Set<number>): Promise<void> => {
  await chrome.storage.session.set({ [MONITORED_TABS_KEY]: Array.from(set) });
};

const loadMonitoredTabs = async (): Promise<Set<number>> => {
  const stored = await chrome.storage.session.get(MONITORED_TABS_KEY);
  const list = stored[MONITORED_TABS_KEY] as number[] | undefined;
  return new Set(list ?? []);
};

const enqueueMonitoredOp = <T>(fn: (cache: Set<number>) => Promise<T> | T): Promise<T> => {
  const next = monitoredOpsChain.then(async () => {
    if (monitoredTabsCache === null) {
      monitoredTabsCache = await loadMonitoredTabs();
    }
    return fn(monitoredTabsCache);
  });
  monitoredOpsChain = next.catch(() => undefined);
  return next;
};

const addMonitoredTab = (tabId: number): Promise<void> =>
  enqueueMonitoredOp(async (set) => {
    if (set.has(tabId)) return;
    set.add(tabId);
    await persistMonitoredTabs(set);
  });

const removeMonitoredTab = (tabId: number): Promise<void> =>
  enqueueMonitoredOp(async (set) => {
    if (!set.delete(tabId)) return;
    await persistMonitoredTabs(set);
  });

const isMonitoredTab = (tabId: number): Promise<boolean> =>
  enqueueMonitoredOp((set) => set.has(tabId));

const resetMonitoredTabs = (): Promise<void> =>
  enqueueMonitoredOp(async (set) => {
    set.clear();
    await chrome.storage.session.remove(MONITORED_TABS_KEY);
  });

const tabLocks = new Map<number, Promise<unknown>>();

const withTabLock = <T>(tabId: number, fn: () => Promise<T>): Promise<T> => {
  const prev = tabLocks.get(tabId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const guard = next.catch(() => undefined);
  tabLocks.set(tabId, guard);
  void guard.then(() => {
    if (tabLocks.get(tabId) === guard) tabLocks.delete(tabId);
  });
  return next;
};

let syncInFlight: Promise<void> | null = null;

const ensureOffscreenAndSync = (): Promise<void> => {
  if (syncInFlight !== null) return syncInFlight;
  syncInFlight = (async () => {
    try {
      const { created } = await ensureOffscreenDocument();
      if (created) {
        await resetMonitoredTabs();
      }
    } finally {
      syncInFlight = null;
    }
  })();
  return syncInFlight;
};

const syncMonitoredTabsIfStale = async (): Promise<void> => {
  if (!(await chrome.offscreen.hasDocument())) await resetMonitoredTabs();
};

type OffscreenResponse = { ok: boolean; error?: string };

const isOffscreenResponse = (value: unknown): value is OffscreenResponse =>
  typeof value === 'object' && value !== null && 'ok' in value;

class OffscreenNoGraphError extends Error {
  constructor(msgType: string) {
    super(`offscreen ${msgType} failed: ${OFFSCREEN_NO_GRAPH_ERROR}`);
    this.name = 'OffscreenNoGraphError';
  }
}

const sendToOffscreen = async (msg: Msg): Promise<void> => {
  await ensureOffscreenAndSync();
  const raw: unknown = await chrome.runtime.sendMessage({ ...msg, target: OFFSCREEN_TARGET });
  if (isOffscreenResponse(raw) && raw.ok) return;
  const reason = isOffscreenResponse(raw) ? raw.error ?? 'unknown error' : 'no response';
  if (reason === OFFSCREEN_NO_GRAPH_ERROR) {
    throw new OffscreenNoGraphError(msg.type);
  }
  throw new Error(`offscreen ${msg.type} failed: ${reason}`);
};

const loadTabState = async (tabId: number): Promise<TabState | undefined> => {
  const key = tabStorageKey(tabId);
  const stored = await chrome.storage.session.get(key);
  return stored[key] as TabState | undefined;
};

const saveTabState = async (tabId: number, state: TabState): Promise<void> => {
  await chrome.storage.session.set({ [tabStorageKey(tabId)]: state });
};

const loadAutoEnableStateForUntouchedTab = async (
  tabId: number,
  prev: TabState | undefined,
): Promise<TabState | null> => {
  if (prev !== undefined) return null;
  try {
    const [wasManuallyDisabled, settings] = await Promise.all([
      isTabManuallyDisabled(tabId),
      loadAutoEnableSettings(),
    ]);
    return decideAutoEnableState(prev, wasManuallyDisabled, settings);
  } catch (err) {
    console.warn('[tab-volume-balancer] auto-enable settings load failed', err);
    return null;
  }
};

const valueOrDefault = <T>(result: PromiseSettledResult<T>, fallback: T, label: string): T => {
  if (result.status === 'fulfilled') return result.value;
  console.warn(`[tab-volume-balancer] ${label} load failed`, result.reason);
  return fallback;
};

// 設定ごとに読み込みの失敗を既定値に置き換える。1 つの読み込みの失敗で、読めたほかの設定
// (保存した比率 0% など) まで既定値に戻さないため。
const loadStreamInitSettings = async (tabId: number) => {
  const [ratioPercent, commonSettings, compressorOverride, mixerSettings] = await Promise.allSettled([
    loadMixerRatioPercent(tabId),
    loadCommonCompressorSettings(),
    loadTabCompressorOverride(tabId),
    loadMixerSettings(),
  ]);
  return {
    ratioPercent: valueOrDefault(ratioPercent, DEFAULT_MIXER_RATIO_PERCENT, 'mixer ratio'),
    commonSettings: valueOrDefault(
      commonSettings,
      DEFAULT_COMMON_COMPRESSOR_SETTINGS,
      'common compressor settings',
    ),
    compressorOverride: valueOrDefault(compressorOverride, null, 'tab compressor override'),
    mixerSettings: valueOrDefault(mixerSettings, DEFAULT_MIXER_SETTINGS, 'mixer settings'),
  };
};

const recordTabTitle = async (tabId: number): Promise<void> => {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.incognito) return;
    if (typeof tab.title === 'string' && tab.title.length > 0) {
      await saveTabTitle(tabId, tab.title);
    }
  } catch (err) {
    console.warn('[tab-volume-balancer] tab title record failed', err);
  }
};

const readTabPageUrl = async (tabId: number): Promise<string | null> => {
  try {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    return frame?.url ?? null;
  } catch (err) {
    console.warn('[tab-volume-balancer] tab page url read failed', err);
    return null;
  }
};

const recordTabPageUrl = async (tabId: number, url: string | null): Promise<void> => {
  try {
    if (url === null) {
      await removeTabPageUrl(tabId);
    } else {
      await saveTabPageUrl(tabId, url);
    }
  } catch (err) {
    console.warn('[tab-volume-balancer] tab page url record failed', err);
  }
};

// 既存グラフが生きているか確かめ、無ければタブキャプチャから音声グラフを作る。
const attachTabGraph = async (tabId: number): Promise<void> => {
  if (await isMonitoredTab(tabId)) {
    try {
      await sendToOffscreen({ type: 'PROBE_TAB_GRAPH', tabId });
      return;
    } catch (err) {
      if (!(err instanceof OffscreenNoGraphError)) throw err;
      await removeMonitoredTab(tabId);
    }
  }
  const streamId = await getTabMediaStreamId(tabId);
  await ensureOffscreenAndSync();
  const initSettings = await loadStreamInitSettings(tabId);
  await sendToOffscreen({
    type: 'SET_STREAM',
    tabId,
    streamId,
    ...initSettings,
  });
  await addMonitoredTab(tabId);
};

const applyAutoEnableIfUntouched = async (
  tabId: number,
  prev: TabState | undefined,
): Promise<boolean> => {
  const autoEnabledState = await loadAutoEnableStateForUntouchedTab(tabId, prev);
  if (autoEnabledState === null) return false;
  const pageUrl = await readTabPageUrl(tabId);
  await attachTabGraph(tabId);
  await saveTabState(tabId, autoEnabledState);
  await recordTabPageUrl(tabId, pageUrl);
  return true;
};

const sendOrCleanupOnMissingGraph = async (tabId: number, msg: Msg): Promise<void> => {
  try {
    await sendToOffscreen(msg);
  } catch (err) {
    if (!(err instanceof OffscreenNoGraphError)) throw err;
    await removeMonitoredTab(tabId);
  }
};

const turnOnTab = async (tabId: number, prev: TabState | undefined): Promise<void> => {
  const turningOn = prev?.enabled !== true;
  const pageUrl = turningOn ? await readTabPageUrl(tabId) : null;
  await attachTabGraph(tabId);
  await saveTabState(tabId, resolveTurnOnState());
  await clearTabAutoOff(tabId);
  await unmarkTabManuallyDisabled(tabId);
  if (turningOn) await recordTabPageUrl(tabId, pageUrl);
};

const tryDestroyGraph = async (tabId: number): Promise<boolean> => {
  if (!(await chrome.offscreen.hasDocument())) return true;
  try {
    await sendToOffscreen({ type: 'DESTROY_GRAPH', tabId });
    return true;
  } catch (err) {
    if (err instanceof OffscreenNoGraphError) return true;
    console.warn('[tab-volume-balancer] DESTROY_GRAPH failed', err);
    return false;
  }
};

const bestEffortDestroyGraph = async (tabId: number): Promise<void> => {
  await tryDestroyGraph(tabId);
};

// タブを OFF にし、キャプチャを解放する。popup・ショートカット・右クリックメニューの共通処理。
const turnOffTabAndReleaseCapture = async (tabId: number): Promise<void> => {
  if (!(await tryDestroyGraph(tabId))) {
    throw new Error('graph destroy failed on disable');
  }
  await removeMonitoredTab(tabId);
  await saveTabState(tabId, { enabled: false });
  await markTabManuallyDisabled(tabId);
};

const resetMixerRatioIfPageChanged = async (tabId: number): Promise<void> => {
  try {
    const settings = await loadMixerSettings();
    if (!settings.resetOnPageChange) return;
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    if (frame === null) return;
    const previousUrl = await loadTabPageUrl(tabId);
    if (!isPageChange({ previousUrl, nextUrl: frame.url })) return;
    await saveMixerRatioPercent(tabId, DEFAULT_MIXER_RATIO_PERCENT);
    await saveTabPageUrl(tabId, frame.url);
  } catch (err) {
    console.warn('[tab-volume-balancer] mixer ratio reset on auto-off failed', err);
  }
};

const demoteToOffAndCleanup = async (tabId: number): Promise<void> => {
  const destroyed = await tryDestroyGraph(tabId);
  if (!destroyed) return;
  await removeMonitoredTab(tabId);
  const prev = await loadTabState(tabId);
  if (prev !== undefined && prev.enabled) {
    await saveTabState(tabId, { enabled: false });
    await markTabAutoOff(tabId);
    await resetMixerRatioIfPageChanged(tabId);
  }
};

const reconcileLostCapture = async (
  tabId: number,
  state: TabState | undefined,
  probeLiveGraph: boolean,
): Promise<boolean> => {
  if (state?.enabled !== true) return false;
  await syncMonitoredTabsIfStale();
  if (await isMonitoredTab(tabId)) {
    if (!probeLiveGraph) return false;
    try {
      await sendToOffscreen({ type: 'PROBE_TAB_GRAPH', tabId });
      return false;
    } catch (err) {
      if (!(err instanceof OffscreenNoGraphError)) {
        console.warn('[tab-volume-balancer] live graph probe failed', err);
        return false;
      }
      await removeMonitoredTab(tabId);
    }
  }
  try {
    await attachTabGraph(tabId);
  } catch (err) {
    console.warn('[tab-volume-balancer] reattach after capture loss failed', err);
    await demoteToOffAndCleanup(tabId);
  }
  return true;
};

const refreshTabBadge = async (tabId: number, probeLiveGraph = false): Promise<void> => {
  try {
    const stored = await loadTabState(tabId);
    const reconciled = await reconcileLostCapture(tabId, stored, probeLiveGraph);
    const prev = reconciled ? await loadTabState(tabId) : stored;
    const [tab, autoOff] = await Promise.all([chrome.tabs.get(tabId), isTabAutoOff(tabId)]);
    const audible = tab.audible === true;
    const awaitingAutoEnable =
      audible &&
      prev === undefined &&
      (await loadAutoEnableStateForUntouchedTab(tabId, prev)) !== null;
    showTabBadge(tabId, decideTabBadge({
      enabled: prev?.enabled === true,
      autoOff,
      awaitingAutoEnable,
      audible,
    }));
  } catch (err) {
    console.warn('[tab-volume-balancer] tab badge refresh failed', err);
  }
};

const withBadgeRefresh = async <T>(tabId: number, fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } finally {
    await refreshTabBadge(tabId);
  }
};

const refreshTabBadgeWithLock = (tabId: number, probeLiveGraph = false): Promise<void> =>
  withTabLock(tabId, () => refreshTabBadge(tabId, probeLiveGraph));

const refreshAudibleTabBadges = async (): Promise<void> => {
  try {
    const tabs = await chrome.tabs.query({ audible: true });
    await Promise.all(
      tabs.flatMap((tab) => (tab.id === undefined ? [] : [refreshTabBadgeWithLock(tab.id)])),
    );
  } catch (err) {
    console.warn('[tab-volume-balancer] audible tab badge refresh failed', err);
  }
};

chrome.runtime.onMessage.addListener((raw, _sender, sendResponse) => {
  if (!isMsg(raw)) {
    sendResponse({ ok: false, error: 'invalid message' });
    return false;
  }

  const handle = async (): Promise<{ ok: boolean; error?: string }> => {
    try {
      if (raw.type === 'UPDATE_MIXER_SETTINGS') {
        if (await chrome.offscreen.hasDocument()) {
          await sendToOffscreen({ type: 'SET_MIXER_SETTINGS', settings: raw.settings });
        }
        return { ok: true };
      }
      if (!('tabId' in raw)) {
        return { ok: false, error: `unhandled type: ${raw.type}` };
      }
      if (raw.type === 'GRAPH_LOST') {
        await withTabLock(raw.tabId, () => withBadgeRefresh(raw.tabId, async () => {
          const prev = await loadTabState(raw.tabId);
          if (prev?.enabled !== true) return;
          try {
            await attachTabGraph(raw.tabId);
          } catch (err) {
            console.warn('[tab-volume-balancer] reattach after GRAPH_LOST failed', err);
            await demoteToOffAndCleanup(raw.tabId);
          }
        }));
        return { ok: true };
      }

      return await withTabLock(raw.tabId, async () => {
        await syncMonitoredTabsIfStale();
        switch (raw.type) {
          case 'ENABLE_TAB': {
            await withBadgeRefresh(raw.tabId, async () => {
              const prev = await loadTabState(raw.tabId);
              void recordTabTitle(raw.tabId);
              await turnOnTab(raw.tabId, prev);
            });
            return { ok: true };
          }
          case 'DISABLE_TAB': {
            await withBadgeRefresh(raw.tabId, () => turnOffTabAndReleaseCapture(raw.tabId));
            return { ok: true };
          }
          case 'UPDATE_MIXER_RATIO': {
            if (await isMonitoredTab(raw.tabId)) {
              await sendOrCleanupOnMissingGraph(raw.tabId, {
                type: 'UPDATE_MIXER_RATIO',
                tabId: raw.tabId,
                ratioPercent: await loadMixerRatioPercent(raw.tabId),
              });
            }
            return { ok: true };
          }
          case 'MONITOR_TAB': {
            await clearTabAutoOff(raw.tabId);
            await withBadgeRefresh(raw.tabId, async () => {
              const prev = await loadTabState(raw.tabId);
              void recordTabTitle(raw.tabId);
              if (await applyAutoEnableIfUntouched(raw.tabId, prev)) return;
              if (prev?.enabled === true) {
                await attachTabGraph(raw.tabId);
              }
            });
            return { ok: true };
          }
          case 'APPLY_AUTO_ENABLE': {
            await withBadgeRefresh(raw.tabId, async () => {
              const prev = await loadTabState(raw.tabId);
              await applyAutoEnableIfUntouched(raw.tabId, prev);
            });
            return { ok: true };
          }
          default:
            return { ok: false, error: `unhandled type: ${raw.type}` };
        }
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: message };
    }
  };

  handle().then(sendResponse).catch((err: unknown) => {
    sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
  });
  return true;
});

const handleEnabledTabNavigation = async (tabId: number, url: string): Promise<void> => {
  const state = await loadTabState(tabId);
  if (state?.enabled !== true) return;
  const previousUrl = await loadTabPageUrl(tabId);
  await saveTabPageUrl(tabId, url);
  const settings = await loadMixerSettings();
  if (!settings.resetOnPageChange) return;
  if (!isPageChange({ previousUrl, nextUrl: url })) return;
  await saveMixerRatioPercent(tabId, DEFAULT_MIXER_RATIO_PERCENT);
  await syncMonitoredTabsIfStale();
  if (await isMonitoredTab(tabId)) {
    await sendOrCleanupOnMissingGraph(tabId, { type: 'RESET_MIXER_TAB', tabId });
  }
};

const handleMainFrameNavigation = (
  details: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  refreshBadge: boolean,
): void => {
  if (details.frameType !== 'outermost_frame' || details.documentLifecycle !== 'active') return;
  void withTabLock(details.tabId, async () => {
    try {
      await handleEnabledTabNavigation(details.tabId, details.url);
    } finally {
      if (refreshBadge) await refreshTabBadge(details.tabId);
    }
  }).catch((err: unknown) => {
    console.warn('[tab-volume-balancer] mixer reset on page change failed', err);
  });
};

chrome.webNavigation.onCommitted.addListener((details) => {
  handleMainFrameNavigation(details, true);
});
chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  handleMainFrameNavigation(details, false);
});

chrome.webNavigation.onErrorOccurred.addListener((details) => {
  if (details.frameType !== 'outermost_frame' || details.documentLifecycle !== 'active') return;
  void refreshTabBadgeWithLock(details.tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.audible === undefined && changeInfo.status !== 'complete') return;
  void refreshTabBadgeWithLock(tabId);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (!(AUTO_ENABLE_SETTINGS_STORAGE_KEY in changes)) return;
  void refreshAudibleTabBadges();
});

// 保存されたタブごとの設定の上書きを、そのタブのコンプレッサーに反映する。storage の最新値を読んで送るので、
// 変化の通知が続けて届いても、最後に保存した値が残る。
const applyTabCompressorOverride = async (tabId: number): Promise<void> => {
  await syncMonitoredTabsIfStale();
  if (!(await isMonitoredTab(tabId))) return;
  await sendOrCleanupOnMissingGraph(tabId, {
    type: 'SET_TAB_COMPRESSOR_OVERRIDE',
    tabId,
    compressorOverride: await loadTabCompressorOverride(tabId),
  });
};

// 保存された全タブ共通の設定を、上書きが無いタブのコンプレッサーに反映する。
const applyCommonCompressorSettings = async (): Promise<void> => {
  if (!(await chrome.offscreen.hasDocument())) return;
  await sendToOffscreen({
    type: 'SET_COMMON_COMPRESSOR_SETTINGS',
    settings: await loadCommonCompressorSettings(),
  });
};

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !(COMMON_COMPRESSOR_SETTINGS_STORAGE_KEY in changes)) return;
  void applyCommonCompressorSettings().catch((err: unknown) => {
    console.warn('[tab-volume-balancer] apply common compressor settings failed', err);
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session') return;
  for (const [key, change] of Object.entries(changes)) {
    const tabId = parseTabCompressorOverrideStorageKey(key);
    // タブを閉じて上書きを削除したときは、グラフも破棄されるので何もしない
    if (tabId === null || change.newValue === undefined) continue;
    void withTabLock(tabId, () => applyTabCompressorOverride(tabId)).catch((err: unknown) => {
      console.warn('[tab-volume-balancer] apply tab compressor override failed', err);
    });
  }
});

const releaseCaptureAfterFailedTurnOn = async (tabId: number): Promise<void> => {
  try {
    const latest = await loadTabState(tabId);
    if (latest?.enabled === true) return;
    if (!(await isMonitoredTab(tabId))) return;
    if (await tryDestroyGraph(tabId)) await removeMonitoredTab(tabId);
  } catch (err) {
    console.warn('[tab-volume-balancer] release capture after failed turn on failed', err);
  }
};

const toggleTabState = async (tabId: number): Promise<void> => {
  const prev = await loadTabState(tabId);
  if (decideToggleAction(prev) === 'turn-off') {
    await turnOffTabAndReleaseCapture(tabId);
    return;
  }
  void recordTabTitle(tabId);
  try {
    await turnOnTab(tabId, prev);
  } catch (err) {
    await releaseCaptureAfterFailedTurnOn(tabId);
    throw err;
  }
};

const toggleTab = async (tabId: number): Promise<void> => {
  await withTabLock(tabId, async () => {
    clearTabErrorBadge(tabId);
    try {
      await syncMonitoredTabsIfStale();
      await withBadgeRefresh(tabId, () => toggleTabState(tabId));
    } catch (err) {
      console.warn('[tab-volume-balancer] toggle from shortcut or menu failed', err);
      showTabErrorBadge(tabId, () => {
        void refreshTabBadgeWithLock(tabId);
      });
    }
  });
};

registerToggleShortcutAndMenu((tabId) => {
  void toggleTab(tabId);
});

chrome.runtime.onInstalled.addListener(() => {
  createToggleContextMenu();
});

const BADGES_INITIALIZED_KEY = '__tab_badges_initialized__';

const refreshBadgesOncePerActivation = async (): Promise<void> => {
  try {
    const stored = await chrome.storage.session.get(BADGES_INITIALIZED_KEY);
    if (stored[BADGES_INITIALIZED_KEY] === true) return;
    await chrome.storage.session.set({ [BADGES_INITIALIZED_KEY]: true });
    await refreshAudibleTabBadges();
  } catch (err) {
    console.warn('[tab-volume-balancer] initial tab badge refresh failed', err);
  }
};

void refreshBadgesOncePerActivation();

chrome.tabs.onRemoved.addListener((tabId) => {
  void withTabLock(tabId, async () => {
    await chrome.storage.session.remove(tabStorageKey(tabId));
    await unmarkTabManuallyDisabled(tabId);
    await removeMonitoredTab(tabId);
    await bestEffortDestroyGraph(tabId);
    await chrome.storage.session.remove([
      mixerRatioStorageKey(tabId),
      mixerTitleStorageKey(tabId),
      mixerPageUrlStorageKey(tabId),
      tabCompressorOverrideStorageKey(tabId),
    ]);
    await clearTabAutoOff(tabId);
  });
});

chrome.runtime.onStartup.addListener(() => {
  createToggleContextMenu();
  void (async () => {
    await chrome.storage.session.clear();
    await clearManuallyDisabledTabs();
    await resetMonitoredTabs();
    await refreshBadgesOncePerActivation();
  })();
});

const tabCaptureStatusChanged: typeof chrome.tabCapture.onStatusChanged | undefined =
  chrome.tabCapture.onStatusChanged;
tabCaptureStatusChanged?.addListener((info) => {
  if (info.status !== 'stopped' && info.status !== 'error') return;
  void refreshTabBadgeWithLock(info.tabId, true);
});
