import {
  isMsg,
  OFFSCREEN_NO_GRAPH_ERROR,
  OFFSCREEN_TARGET,
  type MixerStreamState,
  type Msg,
} from '@/shared/messages';
import { MONITOR_PORT_PREFIX } from '@/shared/constants';
import { tabStorageKey, type TabState } from '@/shared/tab-state';
import { normalizeCompressorParams, type CompressorParams } from '@/shared/compressor-params';
import { DEFAULT_PRESET, DEFAULT_PRESET_ID } from '@/shared/presets';
import { loadUserPresets, USER_PRESETS_STORAGE_KEY } from '@/shared/user-presets';
import {
  AUTO_ENABLE_SETTINGS_STORAGE_KEY,
  decideAutoEnableState,
  loadAutoEnableSettings,
} from '@/shared/auto-enable-settings';
import { decideTabBadge } from '@/shared/tab-badge';
import { decideToggleAction, resolveTurnOnState } from '@/shared/tab-toggle';
import { DEFAULT_MIXER_SETTINGS, loadMixerSettings } from '@/shared/mixer-settings';
import { isPageChange } from '@/shared/page-change';
import {
  loadMixerOffsetDb,
  loadTabPageUrl,
  mixerOffsetStorageKey,
  mixerPageUrlStorageKey,
  mixerTitleStorageKey,
  removeTabPageUrl,
  saveMixerOffsetDb,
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

// MV3 の Service Worker はアイドルで終了しメモリが揮発するため、
// chrome.storage.session に永続化して SW 再起動を跨いで保持する。
// Offscreen が新規作成された (= 拡張リロード等で AudioGraph が消失した)
// タイミングではこの永続データもリセットする。
const MONITORED_TABS_KEY = '__monitored_tabs__';

let monitoredTabsCache: Set<number> | null = null;

// 並行ハンドラからの read-modify-write を直列化するための単一キュー。
// (例: SW 再起動直後に2件のメッセージが同時到着すると、それぞれが個別に
//  loadMonitoredTabs を実行して相互に上書きしてしまう、ようなレースを防ぐ)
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

// 同一 tabId への並行操作 (例: popup mount で MONITOR_TAB が飛び、
// ユーザーが直後に ON を押して ENABLE_TAB が飛ぶ) を直列化する。
// 直列化しないと SET_STREAM が二重発行され、後勝ちで意図しない enabled 状態
// (例: ENABLE 後に MONITOR の bypass で上書き) になりうる。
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

// 並行ハンドラが同じ Offscreen 作成サイクルを共有できるよう、
// in-flight Promise をキャッシュする。これにより
// ensureOffscreenDocument の "creating !== null" 待機者も
// 同じ reset 完了を待ってから先へ進む。
let syncInFlight: Promise<void> | null = null;

// Offscreen を必要に応じて作成し、新規作成だった場合は
// 永続化された monitoredTabs をクリアする。送信直前のみ呼ぶ。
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

// no-op で終わる可能性のあるハンドラ冒頭で、Offscreen を作成せずに整合性だけ取る。
// Offscreen が消えていれば cache は古いのでクリア。
const syncMonitoredTabsIfStale = async (): Promise<void> => {
  if (!(await chrome.offscreen.hasDocument())) await resetMonitoredTabs();
};

type OffscreenResponse = { ok: boolean; error?: string };

const isOffscreenResponse = (value: unknown): value is OffscreenResponse =>
  typeof value === 'object' && value !== null && 'ok' in value;

// Offscreen が「指定 tabId のグラフが存在しない」と返してきた状況を表す型付きエラー。
// transport 失敗等の他の例外と区別して、cache 不整合の修復に限定して扱うために使う。
class OffscreenNoGraphError extends Error {
  constructor(msgType: string) {
    super(`offscreen ${msgType} failed: ${OFFSCREEN_NO_GRAPH_ERROR}`);
    this.name = 'OffscreenNoGraphError';
  }
}

// Offscreen 側の getUserMedia 失敗や missing graph 等を呼び出し側に伝播させるため、
// response を検証する。silent ok 扱いにすると monitoredTabs と実グラフの不整合を生む。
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

// 自動有効化設定に従って ON にすべきかを判断する。
// ON にする場合は保存すべき TabState、しない場合は null を返す。
// TabState があるタブ (一度でも操作したタブ) は判定するまでもなく対象外なので、
// 手動 OFF の記録・設定・My Presets の読み込みを省く。
// 読み込みに失敗した場合は自動有効化しない扱いで null を返す。例外を投げると
// MONITOR_TAB のメーター用 attach まで止まってしまうため。
const loadAutoEnableStateForUntouchedTab = async (
  tabId: number,
  prev: TabState | undefined,
): Promise<TabState | null> => {
  if (prev !== undefined) return null;
  try {
    const [wasManuallyDisabled, settings, userPresets] = await Promise.all([
      isTabManuallyDisabled(tabId),
      loadAutoEnableSettings(),
      loadUserPresets(),
    ]);
    return decideAutoEnableState(prev, wasManuallyDisabled, settings, userPresets);
  } catch (err) {
    console.warn('[tab-volume-balancer] auto-enable settings load failed', err);
    return null;
  }
};

// SET_STREAM でグラフに渡すミキサーの状態 (タブの手動オフセットと全タブ共通の自動追従設定) を読む。
// 読み込みに失敗しても attach は止めず、オフセット 0・自動追従 OFF で始める。
const loadMixerStreamState = async (tabId: number): Promise<MixerStreamState> => {
  try {
    const [offsetDb, settings] = await Promise.all([
      loadMixerOffsetDb(tabId),
      loadMixerSettings(),
    ]);
    return { offsetDb, settings };
  } catch (err) {
    console.warn('[tab-volume-balancer] mixer state load failed', err);
    return { offsetDb: 0, settings: DEFAULT_MIXER_SETTINGS };
  }
};

// popup を開いた時点のタブのタイトルを、ミキサーの一覧に表示するために記録する。
// popup を開いている = activeTab が付与されているので、tabs 権限なしでタイトルを取得できる。
// シークレット ウィンドウのタブは記録しない。拡張の storage はシークレットと通常のウィンドウで
// 共有されるため、記録すると通常ウィンドウの popup の一覧にタイトルが出てしまう。
// 一覧の表示のためだけの記録なので、失敗してもログだけ出す。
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

// コンプレッサーを OFF から ON に切り替えるタブの現在の URL を、別ページへの移動の判定
// (handleEnabledTabNavigation) で比べる元として記録する。ON にした直後のタブでも、最初のナビゲーションで
// 比べる URL があるようにするため。ON のままのタブ (popup を開き直した・キャプチャを再取得した) では
// 記録し直さない。ロック待ちのナビゲーションより先に新しい URL を記録すると、そのナビゲーションが
// 自分の URL と比べることになり、別ページへの移動を見逃すため。ON の間の記録はナビゲーションの処理が更新する。
// 同じ理由で、URL は ON への切り替え (attachOrToggleGraph) の前に readTabPageUrl で取得しておき、
// 切り替えが成功した後に recordTabPageUrl で記録する。切り替えの間に確定したナビゲーションはロックを待つので、
// 切り替えの後に取得すると移動先の URL を記録してしまう。
// webNavigation.getFrame は popup が閉じている (activeTab が無い) ときも URL を返す。

// タブの表示中のページの URL を返す。取得できなければ (フレームが無い・失敗した) null。
const readTabPageUrl = async (tabId: number): Promise<string | null> => {
  try {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    return frame?.url ?? null;
  } catch (err) {
    console.warn('[tab-volume-balancer] tab page url read failed', err);
    return null;
  }
};

// readTabPageUrl で取得した URL を記録する。null (取得できなかった) なら、前に ON だった期間の記録を
// 削除する。古い記録が残ると、同じページでのナビゲーションを別ページへの移動と判定してしまうため
// (記録が無い間はリセットしない)。記録・削除に失敗しても ON への切り替えは止めず、ログだけ出す。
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

// 既存グラフがあれば経路切替のみ、なければタブキャプチャから構築。
// 同一 tabId 並行は withTabLock で防がれる前提。SET_ENABLED が "no graph" で
// 失敗した場合 (cache と実グラフの不整合) のみ cache を捨てて attach 経路にフォールバック。
// transport エラー等は素直に伝播させ、勝手にグラフを作り直さない。
const attachOrToggleGraph = async (
  tabId: number,
  params: CompressorParams,
  enabled: boolean,
): Promise<void> => {
  if (await isMonitoredTab(tabId)) {
    try {
      await sendToOffscreen({ type: 'SET_ENABLED', tabId, enabled, params });
      return;
    } catch (err) {
      if (!(err instanceof OffscreenNoGraphError)) throw err;
      await removeMonitoredTab(tabId);
    }
  }
  const streamId = await getTabMediaStreamId(tabId);
  // ミキサー設定は Offscreen を作り終えてから読む。UPDATE_MIXER_SETTINGS は Offscreen が無いと
  // 転送を見送るため、作成前に読むと「読んだ後・作成完了前」の設定変更がどこにも届かない。
  // 作成後に読めば、読む前の変更はこの読み込みに、読んだ後の変更は転送に必ず含まれる。
  await ensureOffscreenAndSync();
  const mixer = await loadMixerStreamState(tabId);
  await sendToOffscreen({ type: 'SET_STREAM', tabId, streamId, params, enabled, mixer });
  await addMonitoredTab(tabId);
};

// 未操作のタブ (TabState が無いタブ) を、自動有効化設定に従って ON にする。ON にしたら true。
// popup を開いた時点 (MONITOR_TAB) と、popup で設定を ON にした直後 (APPLY_AUTO_ENABLE) の
// 両方から呼ぶ。どちらも popup が開いている = activeTab が付与されているので tabCapture できる。
// ENABLE_TAB と同じく attach が成功してから storage を更新する。呼び出し側で withTabLock を取ること。
const applyAutoEnableIfUntouched = async (
  tabId: number,
  prev: TabState | undefined,
): Promise<boolean> => {
  const autoEnabledState = await loadAutoEnableStateForUntouchedTab(tabId, prev);
  if (autoEnabledState === null) return false;
  const pageUrl = await readTabPageUrl(tabId);
  await attachOrToggleGraph(tabId, autoEnabledState.params, true);
  await saveTabState(tabId, autoEnabledState);
  await recordTabPageUrl(tabId, pageUrl);
  return true;
};

// SET_ENABLED / UPDATE_PARAMS が "no graph" で失敗した場合のみ cache 不整合を解消する。
// transport 等の他のエラーで cache を消すと、生きているグラフを孤立させてしまう。
const sendOrCleanupOnMissingGraph = async (
  tabId: number,
  msg: Msg,
): Promise<void> => {
  try {
    await sendToOffscreen(msg);
  } catch (err) {
    if (!(err instanceof OffscreenNoGraphError)) throw err;
    await removeMonitoredTab(tabId);
  }
};

// タブを next の設定で ON にする。popup の ON (ENABLE_TAB) とショートカット・右クリックメニューの
// 切り替えの共通処理。呼び出し側で withTabLock を取ること。
// attach が成功してから storage を更新する (失敗時に UI=ON / 圧縮なし の不整合を起こさないため)。
// ON にしたら、手動 OFF の記録 (自動有効化の対象から外す記録) と自動 OFF の記録を消す。
const turnOnTab = async (
  tabId: number,
  prev: TabState | undefined,
  next: TabState,
): Promise<void> => {
  const turningOn = prev?.enabled !== true;
  const pageUrl = turningOn ? await readTabPageUrl(tabId) : null;
  await attachOrToggleGraph(tabId, next.params, true);
  await saveTabState(tabId, next);
  await clearTabAutoOff(tabId);
  await unmarkTabManuallyDisabled(tabId);
  if (turningOn) await recordTabPageUrl(tabId, pageUrl);
};

// タブを OFF にする。popup の OFF (DISABLE_TAB) とショートカット・右クリックメニューの
// 切り替えの共通処理。呼び出し側で withTabLock を取ること。
// グラフは popup のメーター用に bypass で残す (popup が閉じていれば呼び出し側が解放する)。
const turnOffTab = async (tabId: number): Promise<void> => {
  // graph 側の bypass 切替が成功してから storage を OFF にする。先に OFF を
  // 保存すると、SET_ENABLED が transport エラーで失敗したときに「UI=OFF だが
  // graph は圧縮中」となり、その後の popup クローズで stopMonitoringIfBypass が
  // enabled な graph を残したまま cache だけ消す orphan 経路になる。
  const prev = await loadTabState(tabId);
  const params = prev?.params ?? DEFAULT_PRESET.params;
  if (await isMonitoredTab(tabId)) {
    await sendOrCleanupOnMissingGraph(tabId, {
      type: 'SET_ENABLED',
      tabId,
      enabled: false,
      params,
    });
  }
  // 書き込みの直前に読み直した値へ enabled=false を重ねる。popup の presetId / params の保存
  // (SAVE_TAB_SETTINGS) は同じタブのロックの中で行うので、ここでは食い違わないが、
  // 保存済みの値をそのまま残すことを読み直しで明示する。
  const latest = await loadTabState(tabId);
  if (latest !== undefined) {
    await saveTabState(tabId, { ...latest, enabled: false });
  }
  // 拡張の更新・再読み込みで TabState が消えた後も、このタブを自動有効化の対象外にする。
  await markTabManuallyDisabled(tabId);
};

// 保存済みの状態が ON なのに、記録しているグラフが無いタブ (Offscreen Document がクラッシュなどで消え、
// GRAPH_LOST も届かずにキャプチャを失ったタブ) を、GRAPH_LOST と同じく再キャプチャし、失敗したら
// 自動 OFF に降格する。Offscreen Document が無ければ syncMonitoredTabsIfStale が記録を消すので、
// 記録の有無で判定できる。Offscreen Document の有無だけで判定すると、ON のタブが複数あるときに、
// 最初のタブの再キャプチャで作り直された Offscreen Document を見て、残りのタブを見逃す。
// ON にする処理は、グラフを記録してから状態を保存するので、ロックの外から ON の途中の状態は見えない。
// probeLiveGraph が true のとき (キャプチャの停止を受け取ったとき) は、記録があっても Offscreen に
// SET_ENABLED を送って、グラフが実際に残っているかを確かめる。Offscreen が生きたままグラフだけが消え、
// GRAPH_LOST が届かなかった場合は、記録が残っているため。SET_ENABLED は ON / OFF が変わらなければ
// 配線をつなぎ直さず params を適用し直すだけなので、音には影響しない。毎回の付け直しで確かめると
// Offscreen との往復が増えるので、キャプチャの停止のときだけにする。グラフが無い (no graph) とき以外の
// 失敗 (通信のエラーなど) では、残っているかもしれないグラフを捨てないよう、何もしない。
// state には呼び出し側が読んだ TabState を渡す。再キャプチャか降格を試みたら true (TabState が
// 変わっていることがあるので、呼び出し側は読み直す)。呼び出し側で withTabLock を取ること。
const reconcileLostCapture = async (
  tabId: number,
  state: TabState | undefined,
  probeLiveGraph: boolean,
): Promise<boolean> => {
  if (state?.enabled !== true) return false;
  await syncMonitoredTabsIfStale();
  const params = normalizeCompressorParams(state.params);
  if (await isMonitoredTab(tabId)) {
    if (!probeLiveGraph) return false;
    try {
      await sendToOffscreen({ type: 'SET_ENABLED', tabId, enabled: true, params });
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
    await attachOrToggleGraph(tabId, params, true);
  } catch (err) {
    console.warn('[tab-volume-balancer] reattach after capture loss failed', err);
    await demoteToOffAndCleanup(tabId);
  }
  return true;
};

// タブのツールバーのバッジを、保存済みの状態と音が出ているかから付け直す。
// 付け直す前に reconcileLostCapture でキャプチャの喪失を状態に反映し、圧縮されていないタブに「ON」を出さない。
// 呼び出し側で withTabLock を取ること。ON にする処理の途中で読んだ古い状態で、
// 処理の後に付けたバッジを上書きしないため。
// probeLiveGraph は reconcileLostCapture に渡す (キャプチャの停止を受け取ったときだけ true)。
// タブが閉じられた後などで失敗してもログだけ出す (例外は投げない)。
const refreshTabBadge = async (tabId: number, probeLiveGraph = false): Promise<void> => {
  try {
    const stored = await loadTabState(tabId);
    const reconciled = await reconcileLostCapture(tabId, stored, probeLiveGraph);
    const prev = reconciled ? await loadTabState(tabId) : stored;
    const [tab, autoOff] = await Promise.all([chrome.tabs.get(tabId), isTabAutoOff(tabId)]);
    const audible = tab.audible === true;
    // 「!」は音を出している未操作のタブにしか出ないので、それ以外のタブでは自動有効化の設定や
    // My Presets を読まない (ページの読み込みのたびに全タブで呼ばれるため)。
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

// fn を実行した後に、成否に関わらずバッジを付け直す。呼び出し側で withTabLock を取ること。
const withBadgeRefresh = async <T>(tabId: number, fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } finally {
    await refreshTabBadge(tabId);
  }
};

// popup のスライダー・プリセットの操作で、タブの presetId / params を保存し、ON ならグラフに反映する。
// popup は storage に直接書かず、このメッセージで SW に依頼する。ショートカット・右クリックメニューの切り替えや
// 自動 OFF への降格はタブのロックの中で enabled を変えるので、保存も同じロックの中で、直前に読んだ enabled と
// 合わせて行う (popup が読んでから書くまでの間に変わった enabled を、古い値で書き戻さないため)。
// グラフへの反映は ON のときだけ行う (OFF のタブは、ON にするときに保存済みの params で反映される)。
// 呼び出し側で withTabLock を取ること。
const saveTabSettings = async (
  tabId: number,
  presetId: TabState['presetId'],
  params: CompressorParams,
): Promise<void> => {
  const latest = await loadTabState(tabId);
  const next: TabState = { enabled: latest?.enabled === true, presetId, params };
  await saveTabState(tabId, next);
  // 未操作のタブで TabState ができると、自動有効化の対象から外れて「!」の対象でなくなる。
  if (latest === undefined) await refreshTabBadge(tabId);
  if (!next.enabled) return;
  // 反映のためだけに Offscreen は作成しない (整合性だけ取ってから、グラフがあれば送る)。
  await syncMonitoredTabsIfStale();
  if (await isMonitoredTab(tabId)) {
    await sendOrCleanupOnMissingGraph(tabId, { type: 'UPDATE_PARAMS', tabId, params });
  }
};

// タブの状態を変えない契機 (音の出始め・設定の変更など) でバッジを付け直す。
const refreshTabBadgeWithLock = (tabId: number, probeLiveGraph = false): Promise<void> =>
  withTabLock(tabId, () => refreshTabBadge(tabId, probeLiveGraph));

// 音が出ているタブのバッジをまとめて付け直す。「!」は音が出ているタブにしか出ないので、
// 自動有効化の設定や My Presets が変わったときはこれで足りる。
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

// graph を破棄する。戻り値は「graph が確実に消えたか」。
// - Offscreen 自体が無い: true (graph も論理的に存在しない)
// - DESTROY_GRAPH 成功: true
// - OffscreenNoGraphError: true (既に消えていた)
// - その他 transport エラー: false (生存可能性が残るので呼び出し側で cache/state を
//   触らない判断材料にする)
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

// onRemoved 等の「graph が残っていても困らない、最後の cleanup」用途。
// 戻り値を見ない fire-and-forget スタイル。
const bestEffortDestroyGraph = async (tabId: number): Promise<void> => {
  await tryDestroyGraph(tabId);
};

// GRAPH_LOST 後の再 attach に失敗した (= graph を維持できなくなった) 際の共通処理。
// graph 破棄 + monitoredTabs から除く + enabled=true なら enabled=false に降格 (auto-OFF)
// して自動 OFF の記録を残す。popup を閉じている間に絶叫対策が黙って解除されると気づけないため、
// 記録したタブにはツールバーアイコンに「OFF」のバッジを出す (付け直しは呼び出し側の refreshTabBadge)。
// 記録は popup を開く (MONITOR_TAB) か再度 ON にすると消える。popup を開けば storage.onChanged で OFF UI に切り替わり、
// ユーザーが再度 ON を押せば activeTab grant が付与されて確実に attach できる。
//
// graph 破棄が transport エラーで失敗した場合は graph 生存の可能性があるため cache や
// storage を触らない (orphan graph + UI=OFF の不整合を防ぐ)。次の popup 操作で
// 再試行される。
const demoteToOffAndCleanup = async (tabId: number): Promise<void> => {
  const destroyed = await tryDestroyGraph(tabId);
  if (!destroyed) return;
  await removeMonitoredTab(tabId);
  const prev = await loadTabState(tabId);
  if (prev !== undefined && prev.enabled) {
    await saveTabState(tabId, { ...prev, enabled: false });
    await markTabAutoOff(tabId);
    await resetMixerOffsetIfPageChanged(tabId);
  }
};

// 自動 OFF への降格は、別オリジンへの移動でキャプチャを失ったときに起きることが多い。その移動の
// webNavigation のイベントが降格より後に処理されると、タブが OFF なので handleEnabledTabNavigation は
// リセットを判定しない。そこで降格時にも、記録した URL と現在の URL を比べ、ミキサー設定の
// resetOnPageChange が ON で別ページへの移動なら、storage の手動オフセットを 0 dB にする
// (グラフは破棄済みなので Offscreen には送らない。次に ON にしたときの SET_STREAM が 0 dB で始まる)。
// 移動のイベントが先に処理された場合は記録が新しい URL になっているので、ここでは何もしない。
// 降格の後片付けを止めないよう、失敗はログだけ出す。
const resetMixerOffsetIfPageChanged = async (tabId: number): Promise<void> => {
  try {
    const settings = await loadMixerSettings();
    if (!settings.resetOnPageChange) return;
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    if (frame === null) return;
    const previousUrl = await loadTabPageUrl(tabId);
    if (!isPageChange({ previousUrl, nextUrl: frame.url })) return;
    await saveMixerOffsetDb(tabId, 0);
    await saveTabPageUrl(tabId, frame.url);
  } catch (err) {
    console.warn('[tab-volume-balancer] mixer offset reset on auto-off failed', err);
  }
};

const parseMonitorPortTabId = (name: string): number | null => {
  if (!name.startsWith(MONITOR_PORT_PREFIX)) return null;
  const id = Number.parseInt(name.slice(MONITOR_PORT_PREFIX.length), 10);
  return Number.isFinite(id) ? id : null;
};

// tabId ごとの生存中 monitor port。popup の document 破棄では React の cleanup が
// 走らず STOP_MONITOR メッセージが届かないため、port の切断を解放契機にする。
// SW 休止時は port ごと消えるが、popup 側が再接続して onConnect で再登録される。
const monitorPorts = new Map<number, Set<chrome.runtime.Port>>();

// popup が閉じた (= monitor port が切断された) 際の bypass グラフ解放。
// enabled のグラフは popup を閉じても維持する。STOP_MONITOR メッセージと
// port 切断の両方から呼ばれる共通処理。呼び出し側で withTabLock を取ること。
const stopMonitoringIfBypass = async (tabId: number): Promise<void> => {
  // 解放判断 (最終 port の切断) と lock 取得の間に新しい popup が開いている
  // ことがある (旧 popup クローズ直後の再オープン)。lock 内で port の生存を
  // 再確認し、生きた接続があれば新 popup の bypass グラフを巻き添えにしない。
  if (monitorPorts.has(tabId)) return;
  if (!(await isMonitoredTab(tabId))) return;
  const prev = await loadTabState(tabId);
  if (prev?.enabled === true) {
    // enabled の間は popup を閉じてもグラフは維持する。
    return;
  }
  // STOP_MONITOR は no-op 化された応答も返らないが、no-graph 応答だった
  // ケースだけ握りつぶす (transport エラーは伝播させる)。
  try {
    await sendToOffscreen({ type: 'STOP_MONITOR', tabId });
  } catch (err) {
    if (!(err instanceof OffscreenNoGraphError)) throw err;
  }
  await removeMonitoredTab(tabId);
};

chrome.runtime.onConnect.addListener((port) => {
  const tabId = parseMonitorPortTabId(port.name);
  if (tabId === null) return;

  let ports = monitorPorts.get(tabId);
  if (ports === undefined) {
    ports = new Set();
    monitorPorts.set(tabId, ports);
  }
  ports.add(port);

  port.onDisconnect.addListener(() => {
    const set = monitorPorts.get(tabId);
    set?.delete(port);
    if (set !== undefined && set.size === 0) monitorPorts.delete(tabId);
    // 再接続 (SW 休止からの復帰や StrictMode の再マウント) で別 port が
    // 既に生きている間は popup 生存とみなし、解放しない。
    if (monitorPorts.has(tabId)) return;
    void (async () => {
      await syncMonitoredTabsIfStale();
      await withTabLock(tabId, () => stopMonitoringIfBypass(tabId));
    })().catch((err: unknown) => {
      console.warn('[tab-volume-balancer] stop monitor on popup disconnect failed', err);
    });
  });
});

chrome.runtime.onMessage.addListener((raw, _sender, sendResponse) => {
  if (!isMsg(raw)) {
    sendResponse({ ok: false, error: 'invalid message' });
    return false;
  }

  const handle = async (): Promise<{ ok: boolean; error?: string }> => {
    try {
      // popup でミキサー設定を変えた直後に届く。storage への保存は送信元 (popup) が送信前に
      // 行う契約なので、ここでは Offscreen への反映のみ行う。
      // Offscreen が無いときは反映先のグラフも無いので何もしない (次の SET_STREAM で
      // 保存済みの設定が渡る)。設定を送るためだけに Offscreen を作らないよう、先に存在を確かめる。
      if (raw.type === 'UPDATE_MIXER_SETTINGS') {
        if (await chrome.offscreen.hasDocument()) {
          await sendToOffscreen({ type: 'SET_MIXER_SETTINGS', settings: raw.settings });
        }
        return { ok: true };
      }
      if (!('tabId' in raw)) {
        return { ok: false, error: `unhandled type: ${raw.type}` };
      }
      // ロックを取る前に await しない。スライダーを続けて動かしたときのメッセージが、届いた順に
      // ロックを取って保存されるようにするため (順番が入れ替わると古い params で上書きする)。
      if (raw.type === 'SAVE_TAB_SETTINGS') {
        await withTabLock(raw.tabId, () => saveTabSettings(raw.tabId, raw.presetId, raw.params));
        return { ok: true };
      }
      // Offscreen から「track が ended して graph を捨てた」通知。tabCapture のキャプチャは
      // タブ内のページ遷移を跨いで維持される仕様なので、ここに到達するのは動画停止・
      // デバイス切断・遷移に伴う Chrome 内部の音声経路変化等で track が ended した
      // ケース。
      // - enabled=true: UI と実体の乖離 (ON のまま graph 無し) を防ぐため再 attach を
      //   試行。activeTab (tabCapture) の per-tab grant は同一オリジン内の遷移では維持
      //   されるため、popup を閉じていても成功する。cross-origin 遷移後は grant が
      //   失効しているため失敗し、auto-OFF に降格して UI 側も OFF にする。
      // - enabled=false (bypass meter): popup 再オープンで復活するので no-op。
      //
      // attachOrToggleGraph は SET_ENABLED probe → no-graph → SET_STREAM フォール
      // バックを持つので、並行 ENABLE_TAB / MONITOR_TAB との順序が前後しても最終
      // 状態が整合する (graph 既存なら no-op、無ければ再構築)。
      if (raw.type === 'GRAPH_LOST') {
        await withTabLock(raw.tabId, () => withBadgeRefresh(raw.tabId, async () => {
          const prev = await loadTabState(raw.tabId);
          if (prev?.enabled !== true) return;
          try {
            await attachOrToggleGraph(raw.tabId, prev.params, true);
          } catch (err) {
            console.warn('[tab-volume-balancer] reattach after GRAPH_LOST failed', err);
            await demoteToOffAndCleanup(raw.tabId);
          }
        }));
        return { ok: true };
      }
      // ロックを取る前に await しない。ショートカット・右クリックメニューの切り替え (すぐにロックを取る) と
      // popup の ON / OFF が重なっても、届いた順に処理されるようにするため。
      return await withTabLock(raw.tabId, async () => {
        // no-op で終わる可能性があるので Offscreen は作成しない。送信直前で必要なら作る。
        await syncMonitoredTabsIfStale();
        switch (raw.type) {
          case 'ENABLE_TAB': {
            // TabState があるタブでは、raw.params ではなく保存済みの presetId / params で ON にする。
            // raw.params は popup が手元に持つ値で、次の場合に古いことがあり、保存済みの presetId と食い違うため。
            // - MONITOR_TAB の自動有効化が attach している間に ON ボタンを押し、ENABLE_TAB がロック待ちの後に
            //   届いたとき (raw.params は popup の既定値)
            // - popup の保存 (SAVE_TAB_SETTINGS) がロックに並んでいる間に ON ボタンを押したとき
            // 未操作のタブだけ raw.params (popup の既定のプリセット) を使う。
            await withBadgeRefresh(raw.tabId, async () => {
              const prev = await loadTabState(raw.tabId);
              const next: TabState = prev !== undefined
                ? resolveTurnOnState(prev, null)
                : { enabled: true, presetId: DEFAULT_PRESET_ID, params: raw.params };
              await turnOnTab(raw.tabId, prev, next);
            });
            return { ok: true };
          }
          case 'DISABLE_TAB': {
            await withBadgeRefresh(raw.tabId, () => turnOffTab(raw.tabId));
            return { ok: true };
          }
          case 'UPDATE_MIXER_OFFSET': {
            // storage への保存は送信元 (popup) が送信前に行う契約。
            // このハンドラの責務は Offscreen への反映のみ。
            // Offscreen にはメッセージの値ではなく、storage から読み直した値を送る。popup の保存と
            // このメッセージの到着の間に、別ページへの移動によるリセット (SW が 0 dB を保存) が
            // 挟まっても、storage と Offscreen のオフセットが最後に保存された値で揃うようにするため。
            if (await isMonitoredTab(raw.tabId)) {
              await sendOrCleanupOnMissingGraph(raw.tabId, {
                type: 'UPDATE_MIXER_OFFSET',
                tabId: raw.tabId,
                offsetDb: await loadMixerOffsetDb(raw.tabId),
              });
            }
            return { ok: true };
          }
          case 'MONITOR_TAB': {
            // popup を開いた = auto-OFF に気づける状態なので、自動 OFF の記録は役目を終える。
            // attach の成否に依存させないため先に消す (バッジは attach が失敗しても付け直す)。
            await clearTabAutoOff(raw.tabId);
            await withBadgeRefresh(raw.tabId, async () => {
              const prev = await loadTabState(raw.tabId);
              // タイトルの記録は attach と無関係なので、完了を待たずに始める。
              void recordTabTitle(raw.tabId);
              // 一度も操作していないタブは、自動有効化設定が ON なら指定プリセットで ON にする。
              if (await applyAutoEnableIfUntouched(raw.tabId, prev)) return;
              const params = normalizeCompressorParams(prev?.params ?? raw.params);
              const enabled = prev?.enabled === true;
              // attachOrToggleGraph は「graph があれば SET_ENABLED で再確認 → missing なら
              // cache を破棄して新規 attach」というセルフヒーリングを持つ。
              // GRAPH_LOST 通知が popup 側より遅れて届くケース (Offscreen → popup → SW の経路で
              // MONITOR_TAB が先に SW へ届く) でも、ここで死んだ graph を検出して再キャプチャできる。
              await attachOrToggleGraph(raw.tabId, params, enabled);
            });
            return { ok: true };
          }
          case 'APPLY_AUTO_ENABLE': {
            // popup で自動有効化設定を ON にした直後に届く。popup を開いた時点 (MONITOR_TAB) では
            // まだ設定が OFF だったタブも、未操作ならここで ON にする。
            await withBadgeRefresh(raw.tabId, async () => {
              const prev = await loadTabState(raw.tabId);
              await applyAutoEnableIfUntouched(raw.tabId, prev);
            });
            return { ok: true };
          }
          case 'STOP_MONITOR': {
            await stopMonitoringIfBypass(raw.tabId);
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

// コンプレッサー ON のタブのナビゲーションごとに URL を記録し直し、ミキサー設定の resetOnPageChange が
// ON で別ページへの移動なら、そのタブの手動オフセットと自動補正をリセットする。
// 呼び出し側で withTabLock を取ること。
// 1. コンプレッサー OFF のタブはミキサーの対象外なので何もしない (URL も記録しない)
// 2. 前回記録した URL を読み、今回の URL を記録し直す。設定が OFF の間も記録し、設定を ON にした後の
//    最初のナビゲーションで古い URL と比べないようにする
// 3. 設定が OFF、または isPageChange が false (再読み込みのように URL が変わらない場合を含む) なら終える
// 4. storage の手動オフセットを 0 dB にしてから、グラフがあれば Offscreen にリセットを依頼する。
//    リセットのためだけに Offscreen は作らない (グラフが無ければ、次の SET_STREAM が storage の
//    0 dB で始まり、音量の計測も初期状態から始まる)
const handleEnabledTabNavigation = async (tabId: number, url: string): Promise<void> => {
  const state = await loadTabState(tabId);
  if (state?.enabled !== true) return;
  const previousUrl = await loadTabPageUrl(tabId);
  await saveTabPageUrl(tabId, url);
  const settings = await loadMixerSettings();
  if (!settings.resetOnPageChange) return;
  if (!isPageChange({ previousUrl, nextUrl: url })) return;
  await saveMixerOffsetDb(tabId, 0);
  // Offscreen は作成しない (メッセージのハンドラと同じく、整合性だけ取ってから送る)。
  await syncMonitoredTabsIfStale();
  if (await isMonitoredTab(tabId)) {
    await sendOrCleanupOnMissingGraph(tabId, { type: 'RESET_MIXER_TAB', tabId });
  }
};

// webNavigation の、表示中のページの最上位フレームのナビゲーション (通常の遷移の onCommitted と、
// pushState によるページ内遷移の onHistoryStateUpdated) を受け取る。全タブのナビゲーションで SW が
// 起きるため、それ以外のフレームのイベントは storage を読まずに捨てる。ミキサーのリセットの判定は、
// コンプレッサー OFF のタブでは TabState の読み込み 1 回で終える。
// 最上位フレームかは、Chrome の開発者ブログ (Extending API to support Instant Navigation) が勧める
// frameType と documentLifecycle で判定する。プリレンダリング済みページの有効化と bfcache からの復元でも
// documentLifecycle が active の onCommitted が発火するので、この判定で検知できる。プリレンダリング中
// (documentLifecycle が prerender) のイベントは、まだ表示されていないので除く。
// 別の document へのナビゲーション (onCommitted) では、ツールバーのバッジも付け直す。
// 最上位フレームで別の document へのナビゲーションが確定すると、Chromium がタブ固有のバッジ
// (文字と色) を消す (ExtensionActionRunner が ClearAllValuesForTab を呼ぶ) ので、「ON」などを出し直す。
// pushState によるページ内遷移 (onHistoryStateUpdated) ではバッジは消えないので付け直さない。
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

// 最上位フレームのナビゲーションがエラーページで確定したときは、onCommitted ではなく onErrorOccurred が届く。
// エラーページへの移動でもタブ固有のバッジが消えうるので付け直す。確定しなかったナビゲーション
// (中断など) でも届くが、付け直すだけなので害はない。
chrome.webNavigation.onErrorOccurred.addListener((details) => {
  if (details.frameType !== 'outermost_frame' || details.documentLifecycle !== 'active') return;
  void refreshTabBadgeWithLock(details.tabId);
});

// タブの音が出始めた・止まったときに、「!」のバッジを付け直す。audible と status は tabs 権限なしで受け取れる
// (tabs 権限で制限されるのは url・pendingUrl・title・favIconUrl)。
// ページの読み込みが終わったとき (status が complete) にも付け直す。webNavigation のイベントが届かない
// ナビゲーションでブラウザがバッジを消した場合の補いにする。
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.audible === undefined && changeInfo.status !== 'complete') return;
  void refreshTabBadgeWithLock(tabId);
});

// 自動有効化の設定と My Presets が変わると、「!」を出すタブ (自動有効化の対象のタブ) が変わる。
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (!(AUTO_ENABLE_SETTINGS_STORAGE_KEY in changes) && !(USER_PRESETS_STORAGE_KEY in changes)) return;
  void refreshAudibleTabBadges();
});

// ショートカット・右クリックメニューからの ON / OFF の切り替え。popup を開いていないので、
// 結果はバッジ (ON のタブの「ON」) で知らせ、失敗したら (キャプチャを始められなかったときなど)
// 「ERR」を数秒出す。
// popup が開いていないタブを OFF にする。popup のメーター用に bypass のグラフを残す必要が無いので、
// グラフを破棄してキャプチャを解放する。破棄が確実に済んでから storage を OFF にする
// (破棄に失敗したまま OFF を保存すると、OFF なのにキャプチャが残り、解放し直す契機も無くなるため)。
// 破棄に失敗したら状態を変えずに例外を投げる (呼び出し側が「ERR」を出す)。呼び出し側で withTabLock を取ること。
const turnOffTabAndReleaseCapture = async (tabId: number): Promise<void> => {
  if (!(await tryDestroyGraph(tabId))) {
    throw new Error('graph destroy failed on toggle off');
  }
  await removeMonitoredTab(tabId);
  const latest = await loadTabState(tabId);
  if (latest !== undefined) {
    await saveTabState(tabId, { ...latest, enabled: false });
  }
  // popup の OFF (turnOffTab) と同じく、このタブを自動有効化の対象外にする。
  await markTabManuallyDisabled(tabId);
};

// 呼び出し側で withTabLock を取ること。失敗したら例外を投げる。
const toggleTabState = async (tabId: number): Promise<void> => {
  const prev = await loadTabState(tabId);
  if (decideToggleAction(prev) === 'turn-off') {
    // popup が開いていれば、popup の OFF と同じくメーター用に bypass のグラフを残す
    // (popup を閉じたときに port の切断で解放される)。
    if (monitorPorts.has(tabId)) {
      await turnOffTab(tabId);
    } else {
      await turnOffTabAndReleaseCapture(tabId);
    }
    return;
  }
  // popup を開いたとき (MONITOR_TAB) と同じく、ミキサーの一覧に出すタブ名を記録する。
  // ショートカット・右クリックメニューの操作で activeTab が付与されているので、タイトルを取得できる。
  void recordTabTitle(tabId);
  const autoEnableState = await loadAutoEnableStateForUntouchedTab(tabId, prev);
  try {
    await turnOnTab(tabId, prev, resolveTurnOnState(prev, autoEnableState));
  } catch (err) {
    await releaseCaptureAfterFailedTurnOn(tabId);
    throw err;
  }
};

// ショートカット・右クリックメニューで ON にする途中で失敗したときに、始めたキャプチャを解放する。
// turnOnTab は状態を保存する前にキャプチャを始めるので、保存に失敗すると、状態は OFF のまま圧縮だけが続く。
// popup が開いているときは、popup のメーターがグラフを使っているので解放しない。ただし、この場合に
// グラフが ON のまま残ると、popup を閉じても解放されない (port の切断で呼ぶ STOP_MONITOR は、
// Offscreen の stopMonitoringTab が ON のグラフを残すため)。storage への書き込みの失敗が前提の、
// 既知の制限として残している (popup の ON の失敗でも同じことが起きる)。
// 状態が ON になっている (保存より後の処理で失敗した) ときも解放しない。
// 元の失敗を呼び出し側に返すため、解放の失敗はログだけ出す。呼び出し側で withTabLock を取ること。
const releaseCaptureAfterFailedTurnOn = async (tabId: number): Promise<void> => {
  if (monitorPorts.has(tabId)) return;
  try {
    const latest = await loadTabState(tabId);
    if (latest?.enabled === true) return;
    if (!(await isMonitoredTab(tabId))) return;
    if (await tryDestroyGraph(tabId)) await removeMonitoredTab(tabId);
  } catch (err) {
    console.warn('[tab-volume-balancer] release capture after failed turn on failed', err);
  }
};

// 「ERR」の打ち切りと表示は、どちらもタブのロックの中で行う。同じタブの切り替えが重なっても、
// ロックを取った順に結果のバッジが出るようにするため (後の切り替えの結果が、先の失敗の「ERR」に隠れない)。
const toggleTab = async (tabId: number): Promise<void> => {
  await withTabLock(tabId, async () => {
    // 前の切り替えの「ERR」を表示中でも、今回の結果のバッジをすぐに出す。
    clearTabErrorBadge(tabId);
    try {
      // no-op で終わる可能性があるので Offscreen は作成しない (メッセージのハンドラと同じ)。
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

// 拡張が有効になった後 (インストール・更新・再読み込み・無効からの再有効化・ブラウザの起動) に 1 回だけ、
// 音が出ているタブのバッジを付け直す。この時点で TabState は無いので、「!」の対象になりうるのは
// 音が出ているタブだけ。無効からの再有効化では onInstalled も onStartup も発火しないため、
// chrome.storage.session (拡張の無効化・更新・再読み込みとブラウザの終了で消える) の印で 1 回目かを判定し、
// Service Worker が起きるたびに全タブを調べ直さないようにする。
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
      mixerOffsetStorageKey(tabId),
      mixerTitleStorageKey(tabId),
      mixerPageUrlStorageKey(tabId),
    ]);
    await clearTabAutoOff(tabId);
  });
});

chrome.runtime.onStartup.addListener(() => {
  // 右クリックメニューの項目はブラウザの再起動を跨いで残る想定だが、残っていなかった場合に備えて作り直す。
  createToggleContextMenu();
  void (async () => {
    await chrome.storage.session.clear();
    // タブ ID の一意性はブラウザセッション内でしか保証されないため、前回のセッションの
    // 手動 OFF の記録は捨てる。
    await clearManuallyDisabledTabs();
    await resetMonitoredTabs();
    // session を消すと付け直し済みの印も消えるので、改めて 1 回だけ付け直す。
    await refreshBadgesOncePerActivation();
  })();
});

// タブのキャプチャが止まったときにバッジを付け直す。付け直しの前の reconcileLostCapture が、
// Offscreen Document がクラッシュなどで消えて GRAPH_LOST が届かなかったタブを見つけ、再キャプチャするか
// 自動 OFF に降格する。グラフを破棄したとき (OFF への切り替えなど) にも届くが、付け直すだけなので害はない。
// この構成 (getMediaStreamId で得た ID を Offscreen Document で使う) でこのイベントが届くか、また
// Service Worker でこのイベントを使えるかは確かめていない。届かなくても、音の変化やナビゲーションなどの
// ほかの契機で付け直すときに同じ突き合わせを行う。使えない環境で登録が例外を投げて、ほかのリスナーの
// 登録を止めないよう、イベントがあるときだけ、モジュールの最後で登録する。
// 型定義ではイベントは常にあることになっているので、実行時の有無を確かめるために undefined を含む型で受ける。
const tabCaptureStatusChanged: typeof chrome.tabCapture.onStatusChanged | undefined =
  chrome.tabCapture.onStatusChanged;
tabCaptureStatusChanged?.addListener((info) => {
  if (info.status !== 'stopped' && info.status !== 'error') return;
  void refreshTabBadgeWithLock(info.tabId, true);
});
