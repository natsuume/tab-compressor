import { useCallback, useEffect, useState } from 'react';
import type { Msg } from '@/shared/messages';
import { parseTabStorageKey } from '@/shared/tab-state';
import {
  mixerRatioStorageKey,
  mixerTitleStorageKey,
  normalizeMixerRatioPercent,
  saveMixerRatioPercent,
} from '@/shared/tab-mixer';

// ミキサーの一覧に並べる、ON のタブ 1 つ分の情報。
export type MixerTab = {
  tabId: number;
  title: string | null;
  ratioPercent: number;
};

export type MixerTabsStatus = 'loading' | 'ready' | 'error';

export type UseMixerTabsResult = {
  status: MixerTabsStatus;
  tabs: MixerTab[];
  setRatio: (tabId: number, ratioPercent: number) => Promise<void>;
};

const isEnabledTabState = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && 'enabled' in value && value.enabled === true;

const extractMixerTabs = (stored: Record<string, unknown>): MixerTab[] => {
  const tabs: MixerTab[] = [];
  for (const [key, value] of Object.entries(stored)) {
    const tabId = parseTabStorageKey(key);
    if (tabId === null || !isEnabledTabState(value)) continue;
    const title = stored[mixerTitleStorageKey(tabId)];
    tabs.push({
      tabId,
      title: typeof title === 'string' ? title : null,
      ratioPercent: normalizeMixerRatioPercent(stored[mixerRatioStorageKey(tabId)]),
    });
  }
  return tabs.sort((a, b) => a.tabId - b.tabId);
};

export const useMixerTabs = (): UseMixerTabsResult => {
  const [status, setStatus] = useState<MixerTabsStatus>('loading');
  const [tabs, setTabs] = useState<MixerTab[]>([]);

  useEffect(() => {
    let cancelled = false;
    let latestRequestId = 0;

    const reload = (): void => {
      latestRequestId += 1;
      const requestId = latestRequestId;
      chrome.storage.session.get(null).then((stored) => {
        if (cancelled || requestId !== latestRequestId) return;
        setTabs(extractMixerTabs(stored));
        setStatus('ready');
      }).catch(() => {
        if (cancelled || requestId !== latestRequestId) return;
        setStatus('error');
      });
    };

    reload();

    const onChanged = (
      _changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ): void => {
      if (area !== 'session') return;
      reload();
    };
    chrome.storage.onChanged.addListener(onChanged);

    return () => {
      cancelled = true;
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, []);

  const setRatio = useCallback(async (tabId: number, ratioPercent: number): Promise<void> => {
    const normalized = normalizeMixerRatioPercent(ratioPercent);
    await saveMixerRatioPercent(tabId, normalized);
    const message: Msg = { type: 'UPDATE_MIXER_RATIO', tabId, ratioPercent: normalized };
    await chrome.runtime.sendMessage(message);
  }, []);

  return { status, tabs, setRatio };
};
