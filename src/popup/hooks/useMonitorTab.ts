import { useEffect } from 'react';
import type { Msg } from '@/shared/messages';

// popup マウント時に MONITOR_TAB を service-worker へ送り、
// 自動 OFF バッジの解除・タイトル記録・未操作タブの自動有効化・既存 ON タブの生存確認を行う。
export const useMonitorTab = (tabId: number | null): void => {
  useEffect(() => {
    if (tabId === null) return;
    const message: Msg = { type: 'MONITOR_TAB', tabId };
    void chrome.runtime.sendMessage(message);
  }, [tabId]);
};
