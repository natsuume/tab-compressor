import { useCallback, useEffect, useRef, useState } from 'react';
import type { Msg } from '@/shared/messages';
import {
  DEFAULT_MIXER_SETTINGS,
  loadMixerSettings,
  MIXER_SETTINGS_STORAGE_KEY,
  nextMixerSettingsUpdatedAt,
  normalizeMixerSettings,
  saveMixerSettings,
  type MixerSettings,
  type MixerSettingsInput,
} from '@/shared/mixer-settings';

export type UseMixerSettingsResult = {
  settings: MixerSettings;
  // storage からの初回読み込みが終わったか (失敗した場合も既定値で true になる)
  isReady: boolean;
  // update で始めた保存がすべて終わり、成功した保存の値が settings に届いているか。
  // 終わっていない保存があるか、最後に成功した保存の版数 (updatedAt) に settings の版数が届いていなければ false。
  // 失敗した保存は版数を記録しないので、保存がすべて終われば storage の値のまま true になる
  isSaveReflected: boolean;
  // 変えたい項目だけを渡す。渡さなかった項目は storage の最新値を残し、保存時刻 (updatedAt) は update が付ける
  update: (patch: Partial<MixerSettingsInput>) => Promise<void>;
};

// chrome.storage.local の全タブ共通のミキサー設定を読み込み、storage.onChanged で変更を購読する。
// update は版数 (updatedAt) を付けて storage へ保存してから、Offscreen へ反映するよう SW に
// UPDATE_MIXER_SETTINGS を送る。Offscreen は版数の新しい方だけを採るので、attach と
// 設定変更の順序が前後しても最新の設定が残る。画面への反映は storage.onChanged 経由で行う。
export const useMixerSettings = (): UseMixerSettingsResult => {
  const [settings, setSettings] = useState<MixerSettings>(DEFAULT_MIXER_SETTINGS);
  const [isReady, setIsReady] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  // 終わっていない保存の件数。isSaving は、この件数が 0 より大きいかを画面に伝えるための state
  const pendingSaveCountRef = useRef(0);
  // 成功した保存のうち、最も新しい版数 (updatedAt)。保存していなければ 0
  const [lastSavedUpdatedAt, setLastSavedUpdatedAt] = useState(0);

  useEffect(() => {
    let cancelled = false;

    loadMixerSettings().then((loaded) => {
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
      const change = changes[MIXER_SETTINGS_STORAGE_KEY];
      if (change === undefined) return;
      setSettings(normalizeMixerSettings(change.newValue));
    };
    chrome.storage.onChanged.addListener(onChanged);

    return () => {
      cancelled = true;
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, []);

  // update の読み込み→保存を 1 件ずつ順に行うための待ち行列。2 つの設定を続けて切り替えたときに、
  // 後の保存が先の保存の前に読んだ値で、先に変えた設定を上書きしないようにする。
  // 待ち行列に入れるのは保存までで、SW へのメッセージは保存の後に待ち行列の外で送る。メッセージの往復
  // (SW の起動と Offscreen への転送を含む) を待つと、その間に popup を閉じたときに後の保存が実行されない。
  // Offscreen は版数の新しい方だけを採るので、メッセージの届く順が前後しても最新の設定が残る。
  const updateQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  // 待ち行列に入っていて、まだ始まっていない保存 (多くても 1 件) と、その保存で書く変更。
  // 始まる前に update が続けて呼ばれたら (スライダーのドラッグなど)、新しい保存を積まずにこの変更に重ねる。
  // 待ち行列を実行中の 1 件と待機中の 1 件までに抑え、操作の直後に popup を閉じても、最後の変更の保存が
  // 待ち行列に残ったまま実行されない時間を短くする。
  const waitingSaveRef = useRef<{ patch: Partial<MixerSettingsInput>; done: Promise<void> } | null>(
    null,
  );

  const update = useCallback((patch: Partial<MixerSettingsInput>): Promise<void> => {
    const waiting = waitingSaveRef.current;
    if (waiting !== null) {
      waiting.patch = { ...waiting.patch, ...patch };
      return waiting.done;
    }

    pendingSaveCountRef.current += 1;
    setIsSaving(true);
    const saved = updateQueueRef.current.then(async () => {
      // 始まった時点で重ねた変更を取り出す。これより後の update は次の保存に入る
      const patchToSave = waitingSaveRef.current?.patch ?? patch;
      waitingSaveRef.current = null;
      // 変えない項目と版数は、画面の state ではなく storage の最新値から決める
      // (別の popup が先に保存している場合も、その値を残して版数をそれより大きくするため)。
      const stored = await loadMixerSettings();
      const settingsToSave: MixerSettings = {
        ...stored,
        ...patchToSave,
        updatedAt: nextMixerSettingsUpdatedAt(stored.updatedAt, Date.now()),
      };
      await saveMixerSettings(settingsToSave);
      setLastSavedUpdatedAt((previous) => Math.max(previous, settingsToSave.updatedAt));
      return settingsToSave;
    });
    updateQueueRef.current = saved.catch(() => undefined);
    void saved.catch(() => undefined).finally(() => {
      pendingSaveCountRef.current -= 1;
      if (pendingSaveCountRef.current === 0) setIsSaving(false);
    });
    const done = saved.then(async (settingsToSave) => {
      const message: Msg = { type: 'UPDATE_MIXER_SETTINGS', settings: settingsToSave };
      await chrome.runtime.sendMessage(message);
    });
    waitingSaveRef.current = { patch, done };
    return done;
  }, []);

  // storage.onChanged の通知と保存の完了は、どちらが先に届くか決まっていないため、両方を確かめる
  const isSaveReflected = !isSaving && settings.updatedAt >= lastSavedUpdatedAt;

  return { settings, isReady, isSaveReflected, update };
};
