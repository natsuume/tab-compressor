import { useEffect, useRef, useState } from 'react';
import { BROADCAST_CHANNEL_METERS, DB_FLOOR } from '@/shared/constants';
import type { MeterBatch, TabMeterSample } from '@/shared/meter-sample';

export type TabMeterValues = Omit<TabMeterSample, 'tabId'>;

// メーター値が届いていないタブ (OFF のタブなど) の表示に使う値。
export const IDLE_TAB_METER: TabMeterValues = {
  inRmsDb: DB_FLOOR,
  inPeakDb: DB_FLOOR,
  outRmsDb: DB_FLOOR,
  outPeakDb: DB_FLOOR,
  reductionDb: 0,
  autoMakeupDb: null,
  mixerAutoDb: null,
  fullSilenceSec: 0,
};

const EMPTY_TAB_METERS: ReadonlyMap<number, TabMeterValues> = new Map();

const FIRST_BATCH_TIMEOUT_MS = 3000;

export type UseTabMetersResult = {
  meters: ReadonlyMap<number, TabMeterValues>;
  isReady: boolean;
};

export const useTabMeters = (): UseTabMetersResult => {
  const [meters, setMeters] = useState<ReadonlyMap<number, TabMeterValues>>(EMPTY_TAB_METERS);
  const [isReady, setIsReady] = useState(false);
  const latestRef = useRef<ReadonlyMap<number, TabMeterValues>>(EMPTY_TAB_METERS);
  const hasReceivedRef = useRef(false);

  useEffect(() => {
    const channel = new BroadcastChannel(BROADCAST_CHANNEL_METERS);
    let rafId: number | null = null;

    const onMessage = (event: MessageEvent<MeterBatch>): void => {
      const next = new Map<number, TabMeterValues>();
      for (const { tabId, ...values } of event.data.samples) {
        next.set(tabId, values);
      }
      latestRef.current = next;
      hasReceivedRef.current = true;
    };

    channel.addEventListener('message', onMessage);

    const tick = (): void => {
      setMeters(latestRef.current);
      if (hasReceivedRef.current) setIsReady(true);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);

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
