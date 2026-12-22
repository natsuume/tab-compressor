import { useEffect, useRef, useState } from 'react';
import { BROADCAST_CHANNEL_METERS, DB_FLOOR } from '@/shared/constants';
import type { MasterMeterSample, MeterBatch } from '@/shared/meter-sample';

export type MeterValues = MasterMeterSample;

const EMPTY_METERS: MeterValues = {
  inRmsDb: DB_FLOOR,
  inPeakDb: DB_FLOOR,
  outRmsDb: DB_FLOOR,
  outPeakDb: DB_FLOOR,
  reductionDb: 0,
  autoMakeupDb: null,
};

// Offscreen から配信されるマスターバスのメーター値を購読する。
export const useMeterStream = (): MeterValues => {
  const [values, setValues] = useState<MeterValues>(EMPTY_METERS);
  const latestRef = useRef<MeterValues>(EMPTY_METERS);

  useEffect(() => {
    const channel = new BroadcastChannel(BROADCAST_CHANNEL_METERS);
    let rafId: number | null = null;

    const onMessage = (event: MessageEvent<MeterBatch>): void => {
      latestRef.current = event.data.master;
    };

    channel.addEventListener('message', onMessage);

    const tick = (): void => {
      setValues(latestRef.current);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);

    return () => {
      channel.removeEventListener('message', onMessage);
      channel.close();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, []);

  return values;
};
