import { estimateAutoMakeupCompensationDb } from '@/shared/compressor-curve';
import {
  MIXER_APPLY_SMOOTHING_SEC,
  MIXER_INAUDIBLE_OUTPUT_DB,
  MIXER_SILENT_APPLY_SMOOTHING_SEC,
} from '@/shared/constants';
import { meanSquareToDb } from '@/shared/level-math';
import { stepRiseHoldSec, stepTabActivity } from '@/shared/mixer-activity';
import {
  computeMixerGainDb,
  estimateBalanceLevelDb,
  INITIAL_TAB_LOUDNESS_STATE,
  isTabSounding,
  MIXER_CONFIG,
  stepAutoBalanceGain,
  stepTabLoudness,
} from '@/shared/mixer-balance';
import {
  DEFAULT_MIXER_SETTINGS,
  pickNewerMixerSettings,
  type MixerSettings,
} from '@/shared/mixer-settings';
import { setMixerGainDb } from './audio-graph';
import type { RegistryEntry } from './graph-registry';
import type { GraphLevels } from './level-sampler';

// 全タブ共通のミキサー設定 (自動追従の ON / OFF と目標の音量)。Offscreen は chrome.storage を読めないため、
// SW から SET_STREAM / SET_MIXER_SETTINGS で値を受け取る。attach と設定変更の順序が前後しても
// 最新の設定が残るよう、保存時刻 (updatedAt) の新しい方を採る。
let mixerSettings: MixerSettings = DEFAULT_MIXER_SETTINGS;

export const applyMixerSettings = (incoming: MixerSettings): void => {
  mixerSettings = pickNewerMixerSettings(mixerSettings, incoming);
};

export type MixerTickInput = {
  entry: RegistryEntry;
  levels: GraphLevels;
  // 同じ tick で算出した自動 Makeup のゲイン。動作していなければ null
  autoMakeupDb: number | null;
};

export type MixerTickResult = {
  // 自動追従による補正 (dB)。自動追従 OFF・bypass 中は null
  mixerAutoDb: number | null;
  // mixerGain に掛けている合計 (dB)。bypass 中は null
  mixerGainDb: number | null;
  // 完全な無音が続いた秒数。bypass 中は null
  fullSilenceSec: number | null;
};

const BYPASS_RESULT: MixerTickResult = { mixerAutoDb: null, mixerGainDb: null, fullSilenceSec: null };

// 1 ブロック分の入力の音量 (inputDb) で、タブの完全な無音の秒数を進めて記録する。休止中になったら、
// 音量の計測状態を初期化し、上げていた自動補正を 0 dB に戻し (下げていた補正は残す)、上げる向きの保留を掛ける。
// 処理ループの tick と、即時のメーター値の配信の両方から呼ぶ。どちらが先に 1 分を見つけても、休止中になった
// ときの処理を同じように行うため。上げていた補正は普段は tick が 3 秒を超える無音で 0 dB に戻すが、タイマーが
// 止まっていてその tick が無かった場合も、再開した音に古い補正を掛けないようにする。
// 足す経過秒は、前回この秒数を進めた (または 0 に戻した) 時刻から nowMs までの秒数。休止中になったら true を返す。
const observeTabActivity = (entry: RegistryEntry, inputDb: number, nowMs: number): boolean => {
  const dtSec = Math.max(0, (nowMs - entry.fullSilenceUpdatedAtMs) / 1000);
  const activity = stepTabActivity(entry.fullSilenceSec, inputDb, dtSec);
  entry.fullSilenceSec = activity.fullSilenceSec;
  entry.fullSilenceUpdatedAtMs = nowMs;
  if (activity.becameInactive) {
    entry.loudnessState = INITIAL_TAB_LOUDNESS_STATE;
    entry.autoBalanceGainDb = Math.min(entry.autoBalanceGainDb, 0);
  }
  // 休止中なら残り秒数を保留の秒数にする。計測していない扱い (measured = false) なので減らしはしない。
  entry.riseHoldSec = stepRiseHoldSec(entry.riseHoldSec, entry.fullSilenceSec, false, 0);
  return activity.becameInactive;
};

// 1 tick 分の計測値で全タブのミキサーを更新して GainNode に反映し、tabId ごとの表示用の値を返す。
// 0. コンプレッサー ON の各タブで、完全な無音の秒数を進める (stepTabActivity)。完全な無音が 1 分続いて
//    休止中になった tick で、音量の計測状態を初期化し、音が戻ったら計測し直す。自動補正は初期化せず、
//    下げていた補正は計測し直した音量で決め直すまで残す (未計測のタブでは、2 が正の補正だけを 0 dB に戻す)。
//    音が戻ってから、音量を計測したブロックが合わせて 20 秒になるまでは、2 で補正を上げる向きに進めない
//    (stepRiseHoldSec)
// 1. コンプレッサー ON の各タブで、揃える音量 (バランス基準の音量) の平均を更新する
// 2. 自動追従 ON なら、各タブの自動補正を目標の音量に向けて 1 tick 分進める (stepAutoBalanceGain)。
//    補正はタブごとに独立して決まり、他のタブの音量には依らない
// 3. ON の各タブで、自動補正 (自動追従 ON のとき) + 手動オフセットを mixerGain に毎 tick 反映する
// 4. bypass のタブは自動補正を計算せず、表示用の値は null にする。ただし mixerGain は経路に無くても
//    手動オフセットだけの値に毎 tick 保つ。ON に戻したとき (自動補正は 0 から始め直す) に、
//    GainNode が古い補正の値から時定数をかけて移る間だけ意図しない音量になるのを防ぐため
// 自動追従 OFF の間も 1 は続け、ON に戻したときにすぐ補正を始められるようにする。2 は行わず、
// 自動補正を 0 dB に保つ。OFF の間も補正を進めておくと、ON にした時点で溜まった正の補正が
// 上げる向きの速さの上限を経ずに掛かるため。
// dtSec は平均の更新と補正の上げる速さに使う経過秒、silenceDtSec は無音が続いた時間を数えるための
// 経過秒 (処理ループが dtSec より大きい上限で抑えた実際の経過秒)、nowMs は tick の時刻
// (performance.now() のミリ秒)。完全な無音の秒数には、タブごとに前回進めた時刻から nowMs までの
// 経過秒を上限を設けずに足す (stepTabActivity のコメントを参照)。
export const runMixerTick = (
  inputs: readonly MixerTickInput[],
  dtSec: number,
  silenceDtSec: number,
  nowMs: number,
): Map<number, MixerTickResult> => {
  const { autoBalance, targetLevelDb } = mixerSettings;
  const enabledInputs = inputs.filter(({ entry }) => entry.graph.enabled);

  const results = new Map<number, MixerTickResult>();
  for (const { entry, levels, autoMakeupDb } of enabledInputs) {
    const inputDb = meanSquareToDb(levels.inputMeanSquare);
    observeTabActivity(entry, inputDb, nowMs);
    const balanceLevelDb = estimateBalanceLevelDb({
      compressedMeanSquare: levels.compressedMeanSquare,
      staticCompensationDb: estimateAutoMakeupCompensationDb(entry.params),
      autoMakeupDb,
    });
    entry.loudnessState = stepTabLoudness(entry.loudnessState, {
      inputDb,
      balanceLevelDb,
      dtSec,
      silenceDtSec,
    });
    const sounding = isTabSounding(entry.loudnessState);
    // このブロックで音量を計測したか (ゲート以上で、バランス基準の音量を計測でき、計測済みのタブ)。
    const measured =
      inputDb >= MIXER_CONFIG.gateDb
      && balanceLevelDb !== null
      && entry.loudnessState.loudnessDb !== null;
    entry.riseHoldSec = stepRiseHoldSec(
      entry.riseHoldSec,
      entry.fullSilenceSec,
      measured,
      silenceDtSec,
    );
    entry.autoBalanceGainDb = autoBalance
      ? stepAutoBalanceGain({
        gainDb: entry.autoBalanceGainDb,
        loudnessDb: entry.loudnessState.loudnessDb,
        sounding,
        targetLevelDb,
        dtSec,
        riseHeld: entry.riseHoldSec > 0,
      })
      : 0;
    const mixerGainDb = computeMixerGainDb(
      entry.autoBalanceGainDb,
      entry.mixerOffsetDb,
      autoBalance,
    );
    // 計測済みのタブで無音が続き、出力も実質的に無音の間は段差が聞こえないので、短い時定数で反映する。
    // 一時停止中に外した正の補正が、時定数の分だけ GainNode に残ったまま再開の音に掛からないようにする。
    // 未計測のタブ (ON にした直後や、別ページへの移動でリセットした直後) と、ゲートは下回っていても
    // 聞こえる音が出力されているタブは、通常の時定数のままにする。出力で判定するのは、入力が小さくても
    // Makeup・オフセット・自動補正を重ねると聞こえる大きさになりうるため。
    const inaudible =
      !sounding
      && entry.loudnessState.loudnessDb !== null
      && meanSquareToDb(levels.outputMeanSquare) < MIXER_INAUDIBLE_OUTPUT_DB;
    setMixerGainDb(
      entry.graph,
      mixerGainDb,
      entry.graph.compressor.context.currentTime,
      inaudible ? MIXER_SILENT_APPLY_SMOOTHING_SEC : MIXER_APPLY_SMOOTHING_SEC,
    );
    results.set(entry.tabId, {
      mixerAutoDb: autoBalance ? entry.autoBalanceGainDb : null,
      mixerGainDb,
      fullSilenceSec: entry.fullSilenceSec,
    });
  }

  for (const { entry } of inputs) {
    if (entry.graph.enabled) continue;
    setMixerGainDb(entry.graph, entry.mixerOffsetDb, entry.graph.compressor.context.currentTime);
    results.set(entry.tabId, BYPASS_RESULT);
  }
  return results;
};

// 即時のメーター値の配信用に、tabId ごとの表示用の値を返す (runMixerTick の戻り値と同じ形)。
// 完全な無音の秒数だけは、levels (この時点で計測した値) と nowMs で runMixerTick と同じように進めて記録する
// (observeTabActivity)。前回の tick の値をそのまま返すと、タイマーが間引かれている間に、もう 1 分を超えた
// タブを表示したり、音が戻ったタブを非表示のままにしたりするため。音量の平均と自動補正は進めない。
// ここで休止中になったときは、0 dB に戻した補正をすぐ GainNode に反映する。入力は完全に無音なので、
// 段差が聞こえない短い時定数を使う。
export const observeMixerForSnapshot = (
  entry: RegistryEntry,
  levels: GraphLevels,
  nowMs: number,
): MixerTickResult => {
  if (!entry.graph.enabled) return BYPASS_RESULT;
  const { autoBalance } = mixerSettings;
  const becameInactive = observeTabActivity(entry, meanSquareToDb(levels.inputMeanSquare), nowMs);
  const mixerGainDb = computeMixerGainDb(entry.autoBalanceGainDb, entry.mixerOffsetDb, autoBalance);
  if (becameInactive) {
    setMixerGainDb(
      entry.graph,
      mixerGainDb,
      entry.graph.compressor.context.currentTime,
      MIXER_SILENT_APPLY_SMOOTHING_SEC,
    );
  }
  return {
    mixerAutoDb: autoBalance ? entry.autoBalanceGainDb : null,
    mixerGainDb,
    fullSilenceSec: entry.fullSilenceSec,
  };
};
