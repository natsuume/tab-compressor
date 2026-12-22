import type { TabChannelWorkletSnapshot } from './tab-level-processor-core';

// Offscreen から popup へ BroadcastChannel で配信する、ON のタブ 1 つ分のメーター値。
// AudioWorklet の計測値に、メインスレッドで読むコンプレッサーのゲインリダクションを加えたもの。
export type TabMeterSample = TabChannelWorkletSnapshot & {
  tabId: number;
  // コンプレッサーのゲインリダクション (dB、0 以下)
  reductionDb: number;
};

export type MeterBatch = {
  timestamp: number;
  samples: TabMeterSample[];
};
