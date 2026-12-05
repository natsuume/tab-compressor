import { BROADCAST_CHANNEL_METER_REQUESTS, BROADCAST_CHANNEL_METERS } from '@/shared/constants';
import type { MeterBatch } from '@/shared/meter-sample';

let channel: BroadcastChannel | null = null;

// メーター値を popup へ配信する。BroadcastChannel は初回の配信時に作成する。
export const publishMeterBatch = (batch: MeterBatch): void => {
  channel ??= new BroadcastChannel(BROADCAST_CHANNEL_METERS);
  channel.postMessage(batch);
};

// popup からの配信の要求 (BROADCAST_CHANNEL_METER_REQUESTS) を受けるたびに onRequest を呼ぶ。
// 全タブが無音の間は Offscreen のタイマーが大きく間引かれることがあるが、BroadcastChannel のメッセージは
// 間引かれないので、popup を開いた直後に最初のメーター値を届けられる。
export const listenMeterRequests = (onRequest: () => void): void => {
  const requestChannel = new BroadcastChannel(BROADCAST_CHANNEL_METER_REQUESTS);
  requestChannel.addEventListener('message', onRequest);
};
