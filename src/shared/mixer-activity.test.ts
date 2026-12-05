import { describe, expect, it } from 'vitest';
import {
  isMixerTabInactive,
  MIXER_ACTIVITY_CONFIG,
  stepRiseHoldSec,
  stepTabActivity,
} from './mixer-activity';

describe('isMixerTabInactive', () => {
  it('完全な無音が 60 秒以上続いたら休止中', () => {
    expect(isMixerTabInactive(60)).toBe(true);
    expect(isMixerTabInactive(120)).toBe(true);
  });

  it('60 秒未満は休止中ではない', () => {
    expect(isMixerTabInactive(0)).toBe(false);
    expect(isMixerTabInactive(59.9)).toBe(false);
  });

  it('config の inactiveAfterSec で判定する', () => {
    const config = { ...MIXER_ACTIVITY_CONFIG, inactiveAfterSec: 10 };
    expect(isMixerTabInactive(10, config)).toBe(true);
    expect(isMixerTabInactive(9.9, config)).toBe(false);
  });
});

describe('stepTabActivity', () => {
  it('入力が -80 dBFS 未満なら、完全な無音の秒数に経過秒を足す', () => {
    expect(stepTabActivity(10, -100, 0.5).fullSilenceSec).toBe(10.5);
    expect(stepTabActivity(0, -80.1, 1.5).fullSilenceSec).toBe(1.5);
  });

  it('入力が -80 dBFS 以上なら、完全な無音の秒数を 0 に戻す', () => {
    expect(stepTabActivity(30, -80, 0.5).fullSilenceSec).toBe(0);
    expect(stepTabActivity(30, -20, 0.5).fullSilenceSec).toBe(0);
  });

  it('60 秒に届いた更新でだけ becameInactive が true になる', () => {
    expect(stepTabActivity(59.5, -100, 0.5)).toEqual({ fullSilenceSec: 60, becameInactive: true });
    expect(stepTabActivity(59, -100, 0.5)).toEqual({ fullSilenceSec: 59.5, becameInactive: false });
  });

  it('更新前から休止中なら、無音が続いても becameInactive は false', () => {
    expect(stepTabActivity(60, -100, 0.5)).toEqual({ fullSilenceSec: 60.5, becameInactive: false });
  });

  it('休止中のタブで音が出たら、休止中でなくなる', () => {
    const next = stepTabActivity(90, -40, 0.5);
    expect(next).toEqual({ fullSilenceSec: 0, becameInactive: false });
    expect(isMixerTabInactive(next.fullSilenceSec)).toBe(false);
  });

  it('音が出ていた直後の最初の静かなブロックでは、足す秒数を 30 秒までにする', () => {
    expect(stepTabActivity(0, -100, 100)).toEqual({ fullSilenceSec: 30, becameInactive: false });
    expect(stepTabActivity(0, -100, 0.5)).toEqual({ fullSilenceSec: 0.5, becameInactive: false });
  });

  it('直前のブロックも完全に無音なら、経過秒を上限なしで足す', () => {
    expect(stepTabActivity(30, -100, 100)).toEqual({ fullSilenceSec: 130, becameInactive: true });
    expect(stepTabActivity(0.5, -100, 70)).toEqual({ fullSilenceSec: 70.5, becameInactive: true });
  });

  it('config の fullSilenceDb と inactiveAfterSec で判定する', () => {
    const config = { ...MIXER_ACTIVITY_CONFIG, fullSilenceDb: -60, inactiveAfterSec: 5 };
    expect(stepTabActivity(4.5, -70, 0.5, config)).toEqual({ fullSilenceSec: 5, becameInactive: true });
    expect(stepTabActivity(4.5, -60, 0.5, config)).toEqual({ fullSilenceSec: 0, becameInactive: false });
  });
});

describe('stepRiseHoldSec', () => {
  it('上げる向きを止める秒数は 20 秒 (小さくなる向きの保留と同じ)', () => {
    expect(MIXER_ACTIVITY_CONFIG.riseHoldAfterResumeSec).toBe(20);
  });

  it('休止中の間は、残り秒数を 20 秒に保つ', () => {
    expect(stepRiseHoldSec(0, 60, false, 0.5)).toBe(20);
    expect(stepRiseHoldSec(12, 300, false, 0.5)).toBe(20);
  });

  it('休止中でなく、このブロックで音量を計測したなら、残り秒数から経過秒を引く', () => {
    expect(stepRiseHoldSec(20, 0, true, 0.5)).toBe(19.5);
    expect(stepRiseHoldSec(5, 30, true, 1.5)).toBe(3.5);
  });

  it('休止中でなくても、このブロックで音量を計測していなければ (ゲート未満など) 残り秒数を減らさない', () => {
    expect(stepRiseHoldSec(20, 0, false, 0.5)).toBe(20);
    expect(stepRiseHoldSec(7, 10, false, 1.5)).toBe(7);
  });

  it('残り秒数は 0 より小さくしない', () => {
    expect(stepRiseHoldSec(0.2, 0, true, 0.5)).toBe(0);
    expect(stepRiseHoldSec(0, 0, true, 0.5)).toBe(0);
  });

  it('config の inactiveAfterSec と riseHoldAfterResumeSec で判定する', () => {
    const config = { ...MIXER_ACTIVITY_CONFIG, inactiveAfterSec: 10, riseHoldAfterResumeSec: 5 };
    expect(stepRiseHoldSec(0, 10, false, 0.5, config)).toBe(5);
    expect(stepRiseHoldSec(5, 9.9, true, 0.5, config)).toBe(4.5);
  });
});
