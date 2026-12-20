// Offscreen から popup へ BroadcastChannel で配信する、マスターバスと各タブのメーター値。

export type MasterMeterSample = {
  inRmsDb: number;
  inPeakDb: number;
  outRmsDb: number;
  outPeakDb: number;
  reductionDb: number;
  // マスターの自動 Makeup ゲイン (dB)。autoMakeup OFF または ON のタブが無いときは null
  autoMakeupDb: number | null;
};

export type TabMeterSample = {
  tabId: number;
  // ミキサーのゲイン・比率を掛けた後 (マスターバスへ入る時点) の RMS レベル (dBFS)
  outRmsDb: number;
  // ミキサーの自動追従による補正 (単体の音量補正 + 複数タブ配分、dB)。自動追従 OFF または比率 0% のときは null
  mixerAutoDb: number | null;
  // ミキサーが数えている完全な無音 (入力の RMS が -80 dBFS 未満) の秒数。一覧の表示有無と並び順に使う
  fullSilenceSec: number;
};

export type MeterBatch = {
  timestamp: number;
  master: MasterMeterSample;
  samples: TabMeterSample[];
};
