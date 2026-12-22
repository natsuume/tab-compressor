import { isMsg, OFFSCREEN_NO_GRAPH_ERROR, OFFSCREEN_TARGET } from '@/shared/messages';
import { normalizeCommonCompressorSettings } from '@/shared/common-compressor-settings';
import { normalizeMixerSettings } from '@/shared/mixer-settings';
import { normalizeMixerRatioPercent } from '@/shared/tab-mixer';
import {
  applyCommonCompressorSettings,
  applyMixerSettings,
  hasTab,
  removeTab,
  resetTabMixer,
  setStreamForTab,
  setTabMixerRatio,
} from './graph-registry';
import { startProcessingLoop } from './processing-loop';

type TargetedEnvelope = { target?: unknown };

const hasOffscreenTarget = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null) return false;
  const target = (value as TargetedEnvelope).target;
  return target === OFFSCREEN_TARGET;
};

chrome.runtime.onMessage.addListener((raw, _sender, sendResponse) => {
  if (!hasOffscreenTarget(raw) || !isMsg(raw)) {
    return false;
  }

  const handle = async (): Promise<{ ok: boolean; error?: string }> => {
    try {
      switch (raw.type) {
        case 'SET_STREAM':
          applyCommonCompressorSettings(normalizeCommonCompressorSettings(raw.master));
          applyMixerSettings(normalizeMixerSettings(raw.mixerSettings));
          await setStreamForTab(
            raw.tabId,
            raw.streamId,
            normalizeMixerRatioPercent(raw.ratioPercent),
          );
          startProcessingLoop();
          return { ok: true };
        case 'SET_COMMON_COMPRESSOR_SETTINGS':
          applyCommonCompressorSettings(normalizeCommonCompressorSettings(raw.settings));
          return { ok: true };
        case 'PROBE_TAB_GRAPH':
          if (!hasTab(raw.tabId)) {
            return { ok: false, error: OFFSCREEN_NO_GRAPH_ERROR };
          }
          return { ok: true };
        case 'UPDATE_MIXER_RATIO':
          if (!setTabMixerRatio(raw.tabId, normalizeMixerRatioPercent(raw.ratioPercent))) {
            return { ok: false, error: OFFSCREEN_NO_GRAPH_ERROR };
          }
          return { ok: true };
        case 'SET_MIXER_SETTINGS':
          applyMixerSettings(normalizeMixerSettings(raw.settings));
          return { ok: true };
        case 'RESET_MIXER_TAB':
          if (!resetTabMixer(raw.tabId)) {
            return { ok: false, error: OFFSCREEN_NO_GRAPH_ERROR };
          }
          return { ok: true };
        case 'DESTROY_GRAPH':
          removeTab(raw.tabId);
          return { ok: true };
        case 'PING_OFFSCREEN':
          return { ok: true };
        default:
          return { ok: false, error: `unhandled: ${raw.type}` };
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  handle().then(sendResponse).catch((err: unknown) => {
    sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
  });
  return true;
});
