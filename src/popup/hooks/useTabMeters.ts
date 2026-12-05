import { useEffect, useRef, useState } from 'react';
import { BROADCAST_CHANNEL_METER_REQUESTS, BROADCAST_CHANNEL_METERS } from '@/shared/constants';
import type { MeterBatch } from '@/shared/meter-sample';
import type { MeterValues } from './useMeterStream';

const EMPTY_TAB_METERS: ReadonlyMap<number, MeterValues> = new Map();

// 最初のメーター値を待つ時間の上限 (ミリ秒)。Offscreen が計測しているタブが無いと配信が届かないため、
// この時間を過ぎたら、届いていなくても isReady を true にする。全タブが無音の間は Offscreen のタイマーが
// 1 秒に 1 回程度に間引かれることがあるので、最初の配信がそれだけ遅れても間に合う長さにする
// (Offscreen は、popup からの配信の要求を受けたときにも、タイマーを待たずに配信する)。
const FIRST_BATCH_TIMEOUT_MS = 3000;

export type UseTabMetersResult = {
  // tabId → 最新のメーター値。計測していないタブは含まない
  meters: ReadonlyMap<number, MeterValues>;
  // 最初のメーター値が meters に反映されたか、待つ時間の上限を過ぎたら true
  isReady: boolean;
};

// 計測中の全タブの最新のメーター値を、tabId → MeterValues の Map で返す。
// useMeterStream と同じく、BroadcastChannel で受けた最新の値を requestAnimationFrame ごとに画面へ反映する。
// isReady は meters と同じフレームで true にする。先に true にすると、空の meters で描画するフレームができ、
// ミキサーの一覧で休止中のタブが一瞬表示されるため。
export const useTabMeters = (): UseTabMetersResult => {
  const [meters, setMeters] = useState<ReadonlyMap<number, MeterValues>>(EMPTY_TAB_METERS);
  const [isReady, setIsReady] = useState(false);
  const latestRef = useRef<ReadonlyMap<number, MeterValues>>(EMPTY_TAB_METERS);
  const hasReceivedRef = useRef(false);

  useEffect(() => {
    const channel = new BroadcastChannel(BROADCAST_CHANNEL_METERS);
    let rafId: number | null = null;

    const onMessage = (event: MessageEvent<MeterBatch>): void => {
      const next = new Map<number, MeterValues>();
      for (const { tabId, ...values } of event.data.samples) {
        next.set(tabId, values);
      }
      latestRef.current = next;
      hasReceivedRef.current = true;
    };

    channel.addEventListener('message', onMessage);

    // 受信を始めてから、Offscreen に次のタイマーを待たずに配信するよう求める。Offscreen が無ければ誰も受けない。
    const requestChannel = new BroadcastChannel(BROADCAST_CHANNEL_METER_REQUESTS);
    requestChannel.postMessage(null);
    requestChannel.close();

    const tick = (): void => {
      setMeters(latestRef.current);
      if (hasReceivedRef.current) setIsReady(true);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);

    // 上限を過ぎたときも、受信済みの最新値を同じ更新で meters に入れ、古い meters で一覧を描かないようにする。
    const timeoutId = setTimeout(() => {
      setMeters(latestRef.current);
      setIsReady(true);
    }, FIRST_BATCH_TIMEOUT_MS);

    return () => {
      channel.removeEventListener('message', onMessage);
      channel.close();
      if (rafId !== null) cancelAnimationFrame(rafId);
      clearTimeout(timeoutId);
    };
  }, []);

  return { meters, isReady };
};
