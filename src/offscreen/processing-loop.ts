import { DB_FLOOR, METER_INTERVAL_MS } from '@/shared/constants';
import { linearToDb, meanSquareToDb } from '@/shared/level-math';
import type { MasterMeterSample, MeterBatch, TabMeterSample } from '@/shared/meter-sample';
import { getLatestMasterSnapshot, getMasterBus, listEntries } from './graph-registry';
import { sampleMasterOutputLevels } from './level-sampler';
import { publishMeterBatch } from './meter-broadcaster';

const IDLE_MASTER_SAMPLE: MasterMeterSample = {
  inRmsDb: DB_FLOOR,
  inPeakDb: DB_FLOOR,
  outRmsDb: DB_FLOOR,
  outPeakDb: DB_FLOOR,
  reductionDb: 0,
  autoMakeupDb: null,
};

let timerId: number | null = null;

const buildMasterSample = (hasActiveTabs: boolean): MasterMeterSample => {
  const bus = getMasterBus();
  if (!hasActiveTabs || bus === null) return IDLE_MASTER_SAMPLE;

  const output = sampleMasterOutputLevels(bus);
  const masterWorklet = getLatestMasterSnapshot();
  return {
    inRmsDb: masterWorklet?.inRmsDb ?? DB_FLOOR,
    inPeakDb: masterWorklet?.inPeakDb ?? DB_FLOOR,
    outRmsDb: meanSquareToDb(output.outputMeanSquare),
    outPeakDb: linearToDb(output.outputPeak),
    reductionDb: bus.compressor.reduction,
    autoMakeupDb: masterWorklet?.autoMakeupDb ?? null,
  };
};

// マスターバスと各 ON タブの最新の計測値をまとめ、popup 用のメーター値を配信する。
const tick = (): void => {
  const entries = listEntries();
  const hasActiveTabs = entries.length > 0;
  const master = buildMasterSample(hasActiveTabs);
  const samples: TabMeterSample[] = entries.map((entry) => ({
    tabId: entry.tabId,
    outRmsDb: entry.latestSnapshot.outRmsDb,
    mixerAutoDb: entry.latestSnapshot.mixerAutoDb,
    fullSilenceSec: entry.latestSnapshot.fullSilenceSec,
  }));

  const batch: MeterBatch = {
    timestamp: Date.now(),
    master,
    samples,
  };
  publishMeterBatch(batch);
};

export const startProcessingLoop = (): void => {
  if (timerId !== null) return;
  timerId = self.setInterval(tick, METER_INTERVAL_MS);
};
