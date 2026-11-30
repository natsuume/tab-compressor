import { clampDb } from './level-math';

// 全タブ共通のミキサー設定。chrome.storage.local に保存し、ブラウザ再起動後も保持する。
// autoBalance=true のとき、コンプレッサー ON の各タブの音量を、目標の音量 (targetLevelDb) に
// 自動で寄せる。false のときは各タブの手動オフセットだけを掛ける。
// resetOnPageChange=true のとき、コンプレッサー ON のタブが別ページへ移動したら (再読み込みは除く)、
// そのタブの手動オフセットを 0 dB に戻し、自動補正の音量の計測を始め直す。
export type MixerSettings = {
  autoBalance: boolean;
  resetOnPageChange: boolean;
  // 自動補正で各タブを寄せる目標の音量 (dBFS)。バランス基準の音量 (手動 Makeup を含めない音量) で表す
  targetLevelDb: number;
  // 保存のたびに増える版数 (nextMixerSettingsUpdatedAt で決める)。同じ設定の値が複数の経路で
  // 届いたときに、新しい方を採るために使う
  updatedAt: number;
};

// 画面から設定を変えるときに渡す値。保存時刻 (updatedAt) は保存する側が付ける。
export type MixerSettingsInput = Omit<MixerSettings, 'updatedAt'>;

export const MIXER_SETTINGS_STORAGE_KEY = 'mixer_settings';

// 目標の音量のスライダーの範囲。
export const MIXER_TARGET_LEVEL_RANGE = { min: -40, max: -10, step: 1, unit: 'dB' } as const;

export const DEFAULT_MIXER_SETTINGS: MixerSettings = {
  autoBalance: false,
  resetOnPageChange: false,
  targetLevelDb: -24,
  updatedAt: 0,
};

// storage から読んだ値を MixerSettings に整える。
// - object でなければ DEFAULT_MIXER_SETTINGS を返す
// - autoBalance・resetOnPageChange が boolean でなければ、DEFAULT_MIXER_SETTINGS の同じ項目の値を使う
//   (resetOnPageChange が加わる前に保存された設定にはこの項目が無い)
// - targetLevelDb が有限の number なら MIXER_TARGET_LEVEL_RANGE の min / max の範囲に収める。
//   それ以外 (targetLevelDb が加わる前に保存された設定・NaN・文字列など) は DEFAULT_MIXER_SETTINGS の値を使う
// - updatedAt が有限かつ 0 以上の number でなければ 0 を使う
export const normalizeMixerSettings = (raw: unknown): MixerSettings => {
  if (typeof raw !== 'object' || raw === null) return DEFAULT_MIXER_SETTINGS;
  const autoBalance = 'autoBalance' in raw ? raw.autoBalance : undefined;
  const resetOnPageChange = 'resetOnPageChange' in raw ? raw.resetOnPageChange : undefined;
  const targetLevelDb = 'targetLevelDb' in raw ? raw.targetLevelDb : undefined;
  const updatedAt = 'updatedAt' in raw ? raw.updatedAt : undefined;
  return {
    autoBalance:
      typeof autoBalance === 'boolean' ? autoBalance : DEFAULT_MIXER_SETTINGS.autoBalance,
    resetOnPageChange:
      typeof resetOnPageChange === 'boolean'
        ? resetOnPageChange
        : DEFAULT_MIXER_SETTINGS.resetOnPageChange,
    targetLevelDb:
      typeof targetLevelDb === 'number' && Number.isFinite(targetLevelDb)
        ? clampDb(targetLevelDb, MIXER_TARGET_LEVEL_RANGE.min, MIXER_TARGET_LEVEL_RANGE.max)
        : DEFAULT_MIXER_SETTINGS.targetLevelDb,
    updatedAt:
      typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt >= 0
        ? updatedAt
        : DEFAULT_MIXER_SETTINGS.updatedAt,
  };
};

// 手元の設定 current と、届いた設定 incoming のうち、保存時刻が新しい方を返す。
// 保存時刻が同じなら incoming を採る。
export const pickNewerMixerSettings = (
  current: MixerSettings,
  incoming: MixerSettings,
): MixerSettings => (incoming.updatedAt >= current.updatedAt ? incoming : current);

// 次に保存する設定の updatedAt を返す。基本は現在時刻 nowMs だが、保存済みの値 previousUpdatedAt
// 以下にはしない (前回 + 1 以上にする)。システムの時計が過去に戻っても、新しい保存が
// pickNewerMixerSettings で古い値として捨てられないようにするため。
export const nextMixerSettingsUpdatedAt = (previousUpdatedAt: number, nowMs: number): number =>
  Math.max(nowMs, previousUpdatedAt + 1);

// chrome.storage.local から設定を読み込む。未保存なら DEFAULT_MIXER_SETTINGS。
export const loadMixerSettings = async (): Promise<MixerSettings> => {
  const result = await chrome.storage.local.get(MIXER_SETTINGS_STORAGE_KEY);
  return normalizeMixerSettings(result[MIXER_SETTINGS_STORAGE_KEY]);
};

// chrome.storage.local に設定を保存する。
export const saveMixerSettings = async (settings: MixerSettings): Promise<void> => {
  await chrome.storage.local.set({ [MIXER_SETTINGS_STORAGE_KEY]: settings });
};
