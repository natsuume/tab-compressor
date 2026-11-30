import { useCallback, useEffect, useState } from 'react';
import type { Msg } from '@/shared/messages';
import { normalizeCompressorParams } from '@/shared/compressor-params';
import { DEFAULT_PRESET, DEFAULT_PRESET_ID } from '@/shared/presets';
import { tabStorageKey, type TabState } from '@/shared/tab-state';

const createDefaultState = (): TabState => ({
  enabled: false,
  presetId: DEFAULT_PRESET_ID,
  params: DEFAULT_PRESET.params,
});

const normalizeTabState = (raw: TabState | undefined): TabState => {
  if (raw === undefined) return createDefaultState();
  return { ...raw, params: normalizeCompressorParams(raw.params) };
};

const sendMessage = async (msg: Msg): Promise<{ ok: boolean; error?: string }> => {
  const response = (await chrome.runtime.sendMessage(msg)) as
    | { ok: boolean; error?: string }
    | undefined;
  return response ?? { ok: false, error: 'no response' };
};

export type UseTabStateResult = {
  state: TabState;
  isReady: boolean;
  enable: () => Promise<void>;
  disable: () => Promise<void>;
  // 未操作のタブなら、自動有効化設定に従って ON にするよう SW に依頼する
  applyAutoEnable: () => Promise<void>;
  setState: (next: TabState) => Promise<void>;
};

export const useTabState = (tabId: number | null): UseTabStateResult => {
  const [state, setStateLocal] = useState<TabState>(() => createDefaultState());
  const [isReady, setIsReady] = useState(false);

  useEffect(() => {
    if (tabId === null) return;
    const key = tabStorageKey(tabId);
    let cancelled = false;

    chrome.storage.session.get(key).then((stored) => {
      if (cancelled) return;
      const loaded = stored[key] as TabState | undefined;
      setStateLocal(normalizeTabState(loaded));
      setIsReady(true);
    }).catch(() => {
      if (!cancelled) {
        setStateLocal(createDefaultState());
        setIsReady(true);
      }
    });

    const onChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ): void => {
      if (area !== 'session') return;
      const change = changes[key];
      if (change === undefined) return;
      const newValue = change.newValue as TabState | undefined;
      setStateLocal(normalizeTabState(newValue));
    };
    chrome.storage.onChanged.addListener(onChanged);

    return () => {
      cancelled = true;
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, [tabId]);

  const enable = useCallback(async () => {
    if (tabId === null) return;
    await sendMessage({ type: 'ENABLE_TAB', tabId, params: state.params });
  }, [tabId, state.params]);

  const disable = useCallback(async () => {
    if (tabId === null) return;
    await sendMessage({ type: 'DISABLE_TAB', tabId });
  }, [tabId]);

  const applyAutoEnable = useCallback(async () => {
    if (tabId === null) return;
    await sendMessage({ type: 'APPLY_AUTO_ENABLE', tabId });
  }, [tabId]);

  // presetId / params の保存とグラフへの反映は SW に依頼する (SAVE_TAB_SETTINGS)。popup は storage に直接書かない。
  // SW の ON / OFF の処理 (ショートカット・右クリックメニューの切り替え、GRAPH_LOST 後の自動 OFF への降格) は
  // タブのロックの中で enabled を変えるので、popup が storage を読んでから書くまでの間に enabled が変わると、
  // 古い enabled で書き戻してしまう。SW が同じロックの中で、保存の直前に読んだ enabled と合わせて保存する。
  // next.enabled は使わない (enabled を変えるのは ENABLE_TAB / DISABLE_TAB などの ON / OFF の処理だけ)。
  // 手元の presetId / params は、SW の保存を待たずにすぐ更新する。storage の変更の通知はロックに並んだ保存の
  // 後に届くので、それを待つと、続けて別のパラメーターを変えたときに古い params を元に組み立てて、
  // 先の変更を古い値で戻してしまうため。
  const setState = useCallback(
    async (next: TabState) => {
      if (tabId === null) return;
      setStateLocal((current) => ({ ...current, presetId: next.presetId, params: next.params }));
      await sendMessage({
        type: 'SAVE_TAB_SETTINGS',
        tabId,
        presetId: next.presetId,
        params: next.params,
      });
    },
    [tabId],
  );

  return { state, isReady, enable, disable, applyAutoEnable, setState };
};
