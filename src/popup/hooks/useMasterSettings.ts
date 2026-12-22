import { useCallback, useEffect, useRef, useState } from 'react';
import type { Msg } from '@/shared/messages';
import {
  DEFAULT_MASTER_SETTINGS,
  loadMasterSettings,
  MASTER_SETTINGS_STORAGE_KEY,
  nextMasterSettingsUpdatedAt,
  normalizeMasterSettings,
  saveMasterSettings,
  type MasterSettings,
  type MasterSettingsInput,
} from '@/shared/master-settings';

export type UseMasterSettingsResult = {
  settings: MasterSettings;
  isReady: boolean;
  update: (patch: Partial<MasterSettingsInput>) => Promise<void>;
};

// chrome.storage.local の全タブ共通マスター設定を読み込み、変更を購読・保存する。
export const useMasterSettings = (): UseMasterSettingsResult => {
  const [settings, setSettings] = useState<MasterSettings>(DEFAULT_MASTER_SETTINGS);
  const [isReady, setIsReady] = useState(false);
  const pendingSaveCountRef = useRef(0);

  useEffect(() => {
    let cancelled = false;

    loadMasterSettings().then((loaded) => {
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
      const change = changes[MASTER_SETTINGS_STORAGE_KEY];
      if (change === undefined) return;
      if (pendingSaveCountRef.current > 0) return;
      setSettings(normalizeMasterSettings(change.newValue));
    };
    chrome.storage.onChanged.addListener(onChanged);

    return () => {
      cancelled = true;
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, []);

  const updateQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const waitingSaveRef = useRef<{ patch: Partial<MasterSettingsInput>; done: Promise<void> } | null>(
    null,
  );

  const update = useCallback((patch: Partial<MasterSettingsInput>): Promise<void> => {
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
      const stored = await loadMasterSettings();
      const settingsToSave: MasterSettings = {
        ...stored,
        ...patchToSave,
        updatedAt: nextMasterSettingsUpdatedAt(stored.updatedAt, Date.now()),
      };
      await saveMasterSettings(settingsToSave);
      return settingsToSave;
    });
    updateQueueRef.current = saved.catch(() => undefined);
    void saved.catch(() => undefined).finally(() => {
      pendingSaveCountRef.current -= 1;
      if (pendingSaveCountRef.current === 0) {
        void loadMasterSettings().then((latest) => {
          if (pendingSaveCountRef.current === 0) {
            setSettings(latest);
          }
        }).catch(() => undefined);
      }
    });
    const done = saved.then(async (settingsToSave) => {
      const message: Msg = { type: 'UPDATE_MASTER_SETTINGS', settings: settingsToSave };
      await chrome.runtime.sendMessage(message);
    });
    waitingSaveRef.current = { patch, done };
    return done;
  }, []);

  return { settings, isReady, update };
};
