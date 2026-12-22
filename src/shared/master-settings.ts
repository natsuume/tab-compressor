import { normalizeCompressorParams, type CompressorParams } from './compressor-params';
import { DEFAULT_PRESET, DEFAULT_PRESET_ID, isPresetId, type PresetId } from './presets';
import { isUserPresetId, type UserPresetId } from './user-presets';

export type ActivePresetRef = PresetId | UserPresetId | 'custom';

// 全タブ共通のマスター設定 (プリセット選択とコンプレッサー・Makeup の各パラメーター)。
// chrome.storage.local に保存し、ブラウザ再起動後も保持する。
export type MasterSettings = {
  presetId: ActivePresetRef;
  params: CompressorParams;
  // 保存のたびに増える版数 (nextMasterSettingsUpdatedAt で決める)。
  // 複数の経路で設定が届いたときに新しい方を採るために使う
  updatedAt: number;
};

export type MasterSettingsInput = Omit<MasterSettings, 'updatedAt'>;

export const MASTER_SETTINGS_STORAGE_KEY = 'master_settings';

export const DEFAULT_MASTER_SETTINGS: MasterSettings = {
  presetId: DEFAULT_PRESET_ID,
  params: DEFAULT_PRESET.params,
  updatedAt: 0,
};

const isActivePresetRef = (value: unknown): value is ActivePresetRef =>
  typeof value === 'string' && (value === 'custom' || isPresetId(value) || isUserPresetId(value));

export const normalizeMasterSettings = (raw: unknown): MasterSettings => {
  if (typeof raw !== 'object' || raw === null) return DEFAULT_MASTER_SETTINGS;
  const presetId = 'presetId' in raw ? raw.presetId : undefined;
  const params = 'params' in raw ? raw.params : undefined;
  const updatedAt = 'updatedAt' in raw ? raw.updatedAt : undefined;
  return {
    presetId: isActivePresetRef(presetId) ? presetId : DEFAULT_MASTER_SETTINGS.presetId,
    params: normalizeCompressorParams(params as Partial<CompressorParams> | undefined),
    updatedAt:
      typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt >= 0
        ? updatedAt
        : DEFAULT_MASTER_SETTINGS.updatedAt,
  };
};

export const pickNewerMasterSettings = (
  current: MasterSettings,
  incoming: MasterSettings,
): MasterSettings => (incoming.updatedAt >= current.updatedAt ? incoming : current);

export const nextMasterSettingsUpdatedAt = (previousUpdatedAt: number, nowMs: number): number =>
  Math.max(nowMs, previousUpdatedAt + 1);

export const loadMasterSettings = async (): Promise<MasterSettings> => {
  const result = await chrome.storage.local.get(MASTER_SETTINGS_STORAGE_KEY);
  return normalizeMasterSettings(result[MASTER_SETTINGS_STORAGE_KEY]);
};

export const saveMasterSettings = async (settings: MasterSettings): Promise<void> => {
  await chrome.storage.local.set({ [MASTER_SETTINGS_STORAGE_KEY]: settings });
};
