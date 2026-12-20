import { computeMeanSquare, computePeak } from '@/shared/level-math';
import type { MasterAudioBus } from './audio-graph';

export type OutputLevels = {
  outputMeanSquare: number;
  outputPeak: number;
};

const sampleBuffer = new Float32Array(1024);

export const sampleMasterOutputLevels = (bus: MasterAudioBus): OutputLevels => {
  bus.outputAnalyser.getFloatTimeDomainData(sampleBuffer);
  return {
    outputMeanSquare: computeMeanSquare(sampleBuffer),
    outputPeak: computePeak(sampleBuffer),
  };
};
