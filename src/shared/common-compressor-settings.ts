import { normalizeCompressorParams, type CompressorParams } from './compressor-params';
import { DEFAULT_PRESET, DEFAULT_PRESET_ID, isPresetId, type PresetId } from './presets';
import { isUserPresetId, type UserPresetId } from './user-presets';

export type ActivePresetRef = PresetId | UserPresetId | 'custom';

// コンプレッサーの設定 1 組 (プリセット選択と、コンプレッサー・Makeup の各パラメーター)。
export type CompressorSettings = {
  presetId: ActivePresetRef;
  params: CompressorParams;
};

// 全タブ共通のコンプレッサー設定。タブごとの上書き (tab-compressor-override.ts) が無いタブの
// コンプレッサーに使う。chrome.storage.local に保存し、ブラウザ再起動後も保持する。
export type CommonCompressorSettings = CompressorSettings & {
  // 保存のたびに増える版数 (nextCommonCompressorSettingsUpdatedAt で決める)。
  // 複数の経路で設定が届いたときに新しい方を採るために使う
  updatedAt: number;
};

// キーの名前は、0.10.0 で保存した設定を引き継ぐため変えない。
export const COMMON_COMPRESSOR_SETTINGS_STORAGE_KEY = 'master_settings';

export const DEFAULT_COMMON_COMPRESSOR_SETTINGS: CommonCompressorSettings = {
  presetId: DEFAULT_PRESET_ID,
  params: DEFAULT_PRESET.params,
  updatedAt: 0,
};

export const isActivePresetRef = (value: unknown): value is ActivePresetRef =>
  typeof value === 'string' && (value === 'custom' || isPresetId(value) || isUserPresetId(value));

export const normalizeCommonCompressorSettings = (raw: unknown): CommonCompressorSettings => {
  if (typeof raw !== 'object' || raw === null) return DEFAULT_COMMON_COMPRESSOR_SETTINGS;
  const presetId = 'presetId' in raw ? raw.presetId : undefined;
  const params = 'params' in raw ? raw.params : undefined;
  const updatedAt = 'updatedAt' in raw ? raw.updatedAt : undefined;
  return {
    presetId: isActivePresetRef(presetId) ? presetId : DEFAULT_COMMON_COMPRESSOR_SETTINGS.presetId,
    params: normalizeCompressorParams(params as Partial<CompressorParams> | undefined),
    updatedAt:
      typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt >= 0
        ? updatedAt
        : DEFAULT_COMMON_COMPRESSOR_SETTINGS.updatedAt,
  };
};

export const pickNewerCommonCompressorSettings = (
  current: CommonCompressorSettings,
  incoming: CommonCompressorSettings,
): CommonCompressorSettings => (incoming.updatedAt >= current.updatedAt ? incoming : current);

export const nextCommonCompressorSettingsUpdatedAt = (previousUpdatedAt: number, nowMs: number): number =>
  Math.max(nowMs, previousUpdatedAt + 1);

export const loadCommonCompressorSettings = async (): Promise<CommonCompressorSettings> => {
  const result = await chrome.storage.local.get(COMMON_COMPRESSOR_SETTINGS_STORAGE_KEY);
  return normalizeCommonCompressorSettings(result[COMMON_COMPRESSOR_SETTINGS_STORAGE_KEY]);
};

export const saveCommonCompressorSettings = async (settings: CommonCompressorSettings): Promise<void> => {
  await chrome.storage.local.set({ [COMMON_COMPRESSOR_SETTINGS_STORAGE_KEY]: settings });
};
