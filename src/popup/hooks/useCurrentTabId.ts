import { useEffect, useState } from 'react';

export type CurrentTabIdResult = {
  // popup を開いているタブの ID。取得できなければ null
  tabId: number | null;
  // 取得が終わったか (失敗した場合も true)。取得中と取得失敗は、どちらも tabId が null なので区別に使う
  isResolved: boolean;
};

export const useCurrentTabId = (): CurrentTabIdResult => {
  const [result, setResult] = useState<CurrentTabIdResult>({ tabId: null, isResolved: false });

  useEffect(() => {
    let cancelled = false;
    chrome.tabs.query({ active: true, currentWindow: true }).then((tabs) => {
      if (cancelled) return;
      const id = tabs[0]?.id ?? null;
      setResult({ tabId: id, isResolved: true });
    }).catch(() => {
      if (!cancelled) setResult({ tabId: null, isResolved: true });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return result;
};
