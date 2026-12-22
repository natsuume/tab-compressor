import { METER_INTERVAL_MS } from '@/shared/constants';
import { listEntries } from './graph-registry';
import { publishMeterBatch } from './meter-broadcaster';

let timerId: number | null = null;

// ON の各タブの最新の計測値をまとめ、popup 用のメーター値を配信する。
const tick = (): void => {
  publishMeterBatch({
    timestamp: Date.now(),
    samples: listEntries().map(({ tabId, graph, latestSnapshot }) => ({
      tabId,
      ...latestSnapshot,
      reductionDb: graph.compressor.reduction,
    })),
  });
};

export const startProcessingLoop = (): void => {
  if (timerId !== null) return;
  timerId = self.setInterval(tick, METER_INTERVAL_MS);
};
