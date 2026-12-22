import { useCallback, useEffect, useRef, useState } from 'react';
import type { Msg } from '@/shared/messages';
import {
  DEFAULT_COMMON_COMPRESSOR_SETTINGS,
  loadCommonCompressorSettings,
  COMMON_COMPRESSOR_SETTINGS_STORAGE_KEY,
  nextCommonCompressorSettingsUpdatedAt,
  normalizeCommonCompressorSettings,
  saveCommonCompressorSettings,
  type CommonCompressorSettings,
  type CompressorSettings,
} from '@/shared/common-compressor-settings';

export type UseCommonCompressorSettingsResult = {
  settings: CommonCompressorSettings;
  isReady: boolean;
  update: (patch: Partial<CompressorSettings>) => Promise<void>;
};

// chrome.storage.local の全タブ共通のコンプレッサー設定を読み込み、変更を購読・保存する。
export const useCommonCompressorSettings = (): UseCommonCompressorSettingsResult => {
  const [settings, setSettings] = useState<CommonCompressorSettings>(DEFAULT_COMMON_COMPRESSOR_SETTINGS);
  const [isReady, setIsReady] = useState(false);
  const pendingSaveCountRef = useRef(0);

  useEffect(() => {
    let cancelled = false;

    loadCommonCompressorSettings().then((loaded) => {
      if (cancelled) return;
      setSettings(loaded);
      setIsReady(true);
    }).catch(() => {
      if (!cancelled) setIsReady(true);
    });

    const onChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ): void => {
      if (area !== 'local') return;
      const change = changes[COMMON_COMPRESSOR_SETTINGS_STORAGE_KEY];
      if (change === undefined) return;
      if (pendingSaveCountRef.current > 0) return;
      setSettings(normalizeCommonCompressorSettings(change.newValue));
    };
    chrome.storage.onChanged.addListener(onChanged);

    return () => {
      cancelled = true;
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, []);

  const updateQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const waitingSaveRef = useRef<{ patch: Partial<CompressorSettings>; done: Promise<void> } | null>(
    null,
  );

  const update = useCallback((patch: Partial<CompressorSettings>): Promise<void> => {
    setSettings((current) => ({ ...current, ...patch }));

    const waiting = waitingSaveRef.current;
    if (waiting !== null) {
      waiting.patch = { ...waiting.patch, ...patch };
      return waiting.done;
    }

    pendingSaveCountRef.current += 1;
    const saved = updateQueueRef.current.then(async () => {
      const patchToSave = waitingSaveRef.current?.patch ?? patch;
      waitingSaveRef.current = null;
      const stored = await loadCommonCompressorSettings();
      const settingsToSave: CommonCompressorSettings = {
        ...stored,
        ...patchToSave,
        updatedAt: nextCommonCompressorSettingsUpdatedAt(stored.updatedAt, Date.now()),
      };
      await saveCommonCompressorSettings(settingsToSave);
      return settingsToSave;
    });
    updateQueueRef.current = saved.catch(() => undefined);
    void saved.catch(() => undefined).finally(() => {
      pendingSaveCountRef.current -= 1;
      if (pendingSaveCountRef.current === 0) {
        void loadCommonCompressorSettings().then((latest) => {
          if (pendingSaveCountRef.current === 0) {
            setSettings(latest);
          }
        }).catch(() => undefined);
      }
    });
    const done = saved.then(async (settingsToSave) => {
      const message: Msg = { type: 'UPDATE_COMMON_COMPRESSOR_SETTINGS', settings: settingsToSave };
      await chrome.runtime.sendMessage(message);
    });
    waitingSaveRef.current = { patch, done };
    return done;
  }, []);

  return { settings, isReady, update };
};
