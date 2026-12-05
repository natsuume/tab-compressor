import { METER_INTERVAL_MS } from '@/shared/constants';
import { linearToDb, meanSquareToDb } from '@/shared/level-math';
import type { MeterSample } from '@/shared/meter-sample';
import { peekAutoMakeupDb, runAutoMakeupTick } from './auto-makeup-controller';
import { listEntries, type RegistryEntry } from './graph-registry';
import { sampleGraphLevels, type GraphLevels } from './level-sampler';
import { publishMeterBatch } from './meter-broadcaster';
import {
  observeMixerForSnapshot,
  runMixerTick,
  type MixerTickInput,
  type MixerTickResult,
} from './mixer-controller';

// 1 tick で進める経過秒の上限。タイマーが間引かれて tick 間隔が空いたときに、
// 1 ブロックの計測値だけで自動 Makeup やミキサーの平均が決まってしまわないようにする。
const MAX_TICK_DT_SEC = 0.5;

// ミキサーが無音の経過秒として 1 tick で数える秒数の上限。MAX_TICK_DT_SEC より大きくし、タイマーが
// 1 秒に 1 回程度に間引かれても、無音が続いた時間を実際の時間どおりに数える。スリープからの復帰などで
// tick の間隔が大きく空いた直後に、静かなブロック 1 つだけで空いた時間すべてを無音と数えないよう上限を設ける
// (ミキサーの無音の保持時間 3 秒を超えるには、静かなブロックが 3 回以上続く必要がある)。
const MAX_TICK_SILENCE_DT_SEC = 1.5;

const NO_MIXER_RESULT: MixerTickResult = { mixerAutoDb: null, mixerGainDb: null, fullSilenceSec: null };

let timerId: number | null = null;
let lastTickMs: number | null = null;

// 前回 tick からの実際の経過秒。初回は tick 間隔の公称値を使う。
const computeElapsedSec = (nowMs: number): number => {
  if (lastTickMs === null) return METER_INTERVAL_MS / 1000;
  return (nowMs - lastTickMs) / 1000;
};

// 各タブのレベルを計測して自動 Makeup を更新し、全タブ分のミキサーを更新してから、
// メーター値をまとめて配信する。ミキサーは自動 Makeup の結果を使うので、その後に処理する。
const tick = (): void => {
  const nowMs = performance.now();
  const elapsedSec = computeElapsedSec(nowMs);
  const dtSec = Math.min(elapsedSec, MAX_TICK_DT_SEC);
  const silenceDtSec = Math.min(elapsedSec, MAX_TICK_SILENCE_DT_SEC);
  lastTickMs = nowMs;

  const mixerInputs: MixerTickInput[] = [];
  for (const entry of listEntries()) {
    const { graph } = entry;
    const levels = sampleGraphLevels(graph);
    const autoMakeupDb = runAutoMakeupTick(
      entry,
      levels,
      dtSec,
      graph.compressor.context.currentTime,
    );
    mixerInputs.push({ entry, levels, autoMakeupDb });
  }
  const mixerResults = runMixerTick(mixerInputs, dtSec, silenceDtSec, nowMs);

  const samples: MeterSample[] = mixerInputs.map(({ entry, levels, autoMakeupDb }) =>
    toMeterSample(entry, levels, autoMakeupDb, mixerResults.get(entry.tabId) ?? NO_MIXER_RESULT));
  publishSamples(samples);
};

// タブ 1 つ分の計測値と表示用の値から、配信するメーター値を作る。
const toMeterSample = (
  entry: RegistryEntry,
  levels: GraphLevels,
  autoMakeupDb: number | null,
  mixer: MixerTickResult,
): MeterSample => ({
  tabId: entry.tabId,
  inRmsDb: meanSquareToDb(levels.inputMeanSquare),
  inPeakDb: linearToDb(levels.inputPeak),
  outRmsDb: meanSquareToDb(levels.outputMeanSquare),
  outPeakDb: linearToDb(levels.outputPeak),
  reductionDb: entry.graph.compressor.reduction,
  autoMakeupDb,
  mixerAutoDb: mixer.mixerAutoDb,
  mixerGainDb: mixer.mixerGainDb,
  fullSilenceSec: mixer.fullSilenceSec,
});

const publishSamples = (samples: MeterSample[]): void => {
  if (samples.length > 0) {
    publishMeterBatch({ timestamp: Date.now(), samples });
  }
};

// METER_INTERVAL_MS 間隔の処理ループを開始する。既に動いていれば何もしない。
export const startProcessingLoop = (): void => {
  if (timerId !== null) return;
  timerId = self.setInterval(tick, METER_INTERVAL_MS);
};

// 次のタイマーを待たずに、いまの計測値と各タブの状態からメーター値を作って配信する。自動 Makeup と、
// ミキサーの音量の平均・自動補正は進めない。前回の tick からの経過秒で進めると、ON にした直後のタブで、
// 新しい音が流れる前に計測の準備時間 (warmup) を越えてしまうため。完全な無音の秒数だけは、tick と同じく
// 進めて記録する (observeMixerForSnapshot)。
// popup からの配信の要求を受けたときと、popup を開いたときに SW から届くメッセージ (SET_ENABLED / SET_STREAM) を
// 処理した後に呼ぶ。全タブが無音の間はタイマーが大きく間引かれることがあるが、メッセージの処理は間引かれない
// ので、popup が最初のメーター値をすぐ受け取れる (受け取るまでミキサーの一覧は読み込み中の表示になる)。
export const publishMeterSnapshot = (): void => {
  const nowMs = performance.now();
  const samples = listEntries().map((entry) => {
    const levels = sampleGraphLevels(entry.graph);
    return toMeterSample(entry, levels, peekAutoMakeupDb(entry), observeMixerForSnapshot(entry, levels, nowMs));
  });
  publishSamples(samples);
};
