import { useCallback, useEffect, useState } from 'react';
import type { Msg } from '@/shared/messages';
import { tabStorageKey, type TabState } from '@/shared/tab-state';

const DEFAULT_TAB_STATE: TabState = { enabled: false };

const normalizeTabState = (raw: TabState | undefined): TabState => ({
  enabled: raw?.enabled === true,
});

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
  applyAutoEnable: () => Promise<void>;
};

export const useTabState = (tabId: number | null): UseTabStateResult => {
  const [state, setStateLocal] = useState<TabState>(DEFAULT_TAB_STATE);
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
        setStateLocal(DEFAULT_TAB_STATE);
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
      setStateLocal(normalizeTabState(change.newValue as TabState | undefined));
    };
    chrome.storage.onChanged.addListener(onChanged);

    return () => {
      cancelled = true;
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, [tabId]);

  const enable = useCallback(async () => {
    if (tabId === null) return;
    await sendMessage({ type: 'ENABLE_TAB', tabId });
  }, [tabId]);

  const disable = useCallback(async () => {
    if (tabId === null) return;
    await sendMessage({ type: 'DISABLE_TAB', tabId });
  }, [tabId]);

  const applyAutoEnable = useCallback(async () => {
    if (tabId === null) return;
    await sendMessage({ type: 'APPLY_AUTO_ENABLE', tabId });
  }, [tabId]);

  return { state, isReady, enable, disable, applyAutoEnable };
};
