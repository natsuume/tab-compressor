import { computeMeanSquare, computePeak } from '@/shared/level-math';
import { OUTPUT_ANALYSER_FFT_SIZE, type MasterAudioBus } from './audio-graph';

export type OutputLevels = {
  outputMeanSquare: number;
  outputPeak: number;
};

// 出力アナライザーの fftSize と同じ長さ。計測ごとに上書きして使い回す。
const sampleBuffer = new Float32Array(OUTPUT_ANALYSER_FFT_SIZE);

export const sampleMasterOutputLevels = (bus: MasterAudioBus): OutputLevels => {
  bus.outputAnalyser.getFloatTimeDomainData(sampleBuffer);
  return {
    outputMeanSquare: computeMeanSquare(sampleBuffer),
    outputPeak: computePeak(sampleBuffer),
  };
};
