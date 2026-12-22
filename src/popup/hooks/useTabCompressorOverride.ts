import { useCallback, useEffect, useRef, useState } from 'react';
import type { Msg } from '@/shared/messages';
import {
  loadTabCompressorOverride,
  normalizeTabCompressorOverride,
  saveTabCompressorOverride,
  tabCompressorOverrideStorageKey,
  type TabCompressorOverride,
} from '@/shared/tab-compressor-override';

export type UseTabCompressorOverrideResult = {
  // このタブの設定の上書き。無ければ null
  override: TabCompressorOverride | null;
  isReady: boolean;
  save: (next: TabCompressorOverride) => Promise<void>;
};

// chrome.storage.session にある、popup を開いているタブの設定の上書きを読み込み、変更を購読・保存する。
export const useTabCompressorOverride = (tabId: number | null): UseTabCompressorOverrideResult => {
  const [override, setOverride] = useState<TabCompressorOverride | null>(null);
  const [isReady, setIsReady] = useState(false);
  // 終わっていない保存の件数。0 より大きい間は手元の値の方が新しいので、storage の変更の通知を無視する
  const pendingSaveCountRef = useRef(0);

  useEffect(() => {
    if (tabId === null) return;
    const key = tabCompressorOverrideStorageKey(tabId);
    let cancelled = false;

    loadTabCompressorOverride(tabId).then((loaded) => {
      if (cancelled) return;
      setOverride(loaded);
      setIsReady(true);
    }).catch(() => {
      if (!cancelled) setIsReady(true);
    });

    const onChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ): void => {
      if (area !== 'session') return;
      const change = changes[key];
      if (change === undefined || pendingSaveCountRef.current > 0) return;
      setOverride(normalizeTabCompressorOverride(change.newValue));
    };
    chrome.storage.onChanged.addListener(onChanged);

    return () => {
      cancelled = true;
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, [tabId]);

  // 画面にはすぐ反映し、保存した後に SW へ反映を依頼する。SW は storage の最新値を読むので、
  // 依頼の届く順が前後しても最後に保存した値が残る。
  const save = useCallback(
    async (next: TabCompressorOverride): Promise<void> => {
      if (tabId === null) return;
      setOverride(next);
      pendingSaveCountRef.current += 1;
      try {
        await saveTabCompressorOverride(tabId, next);
      } finally {
        pendingSaveCountRef.current -= 1;
        // 保存に失敗したときも含めて、手元の値を保存済みの値に揃える
        if (pendingSaveCountRef.current === 0) {
          void loadTabCompressorOverride(tabId).then((latest) => {
            if (pendingSaveCountRef.current === 0) setOverride(latest);
          }).catch(() => undefined);
        }
      }
      const message: Msg = { type: 'UPDATE_TAB_COMPRESSOR_OVERRIDE', tabId };
      await chrome.runtime.sendMessage(message);
    },
    [tabId],
  );

  return { override, isReady, save };
};
