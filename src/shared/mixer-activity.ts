import { MIXER_CONFIG } from './mixer-balance';

// ミキサーの一覧と自動補正の対象から、長く完全に無音のタブを外すための判定。
// 入力の RMS が MixerActivityConfig.fullSilenceDb 未満のブロックを「完全に無音」とみなし、続いた秒数
// (完全な無音の秒数) を数える。秒数はコンプレッサーを ON にした時点から数え始め、音が出たら 0 に戻す。
// 完全な無音が inactiveAfterSec 以上続いたタブを「休止中のタブ」とし、
// - popup のミキサーの一覧に表示しない (popup を開いているタブも同じ)
// - Offscreen は休止中になった時点で、そのタブの音量の計測状態を初期化する。音が戻ったら計測し直す。
//   下げていた自動補正は残し、計測し直した音量で決め直すまで掛け続ける (stepAutoBalanceGain は
//   未計測のタブの正の補正だけを 0 dB に戻す)。再開した直後に大きすぎる音を出さないため
// - 音が戻ってから riseHoldAfterResumeSec の間は、自動補正を上げる向きに進めない (stepRiseHoldSec)。
//   計測し直すと、小さくなる向きの保留 (MIXER_CONFIG.catchUpDropHoldSec) の基準になる前の音量が無くなる。
//   そのままでは、再開直後の静かな区間 (イントロなど) の音量に合わせて補正を上げ、本編が始まった直後に
//   大きすぎる音を出すため。下げる向きにはすぐ付いていく
// 一覧の並び順にも完全な無音の秒数を使う (popup/mixer-tab-order.ts)。
// 既存の TabLoudnessState.silentSec (ゲート -50 dBFS 未満の秒数) とは別に数える。silentSec は
// ON にした直後が未計測 (無限大) で、そのまま使うと ON にしたばかりのタブが休止中になるため。

export type MixerActivityConfig = {
  // 入力の RMS (dBFS) がこれ未満のブロックを完全に無音とみなす
  fullSilenceDb: number;
  // 完全な無音がこの秒数以上続いたタブを休止中とする
  inactiveAfterSec: number;
  // 一覧の並び順で、完全な無音の秒数がこれ未満のタブは「いま音が出ている」として同順に扱う
  recentSoundSec: number;
  // 休止中のタブで音が戻ってから、自動補正を上げる向きに進めない秒数
  riseHoldAfterResumeSec: number;
  // 音が出ていた直後の最初の静かなブロックで、完全な無音の秒数に足す秒数の上限。inactiveAfterSec より
  // 小さくし、休止中になるには静かなブロックが 2 回以上続く必要があるようにする
  maxFirstSilenceStepSec: number;
};

export const MIXER_ACTIVITY_CONFIG: MixerActivityConfig = {
  fullSilenceDb: -80,
  inactiveAfterSec: 60,
  recentSoundSec: 10,
  // 小さくなる向きの保留と同じ待ち時間にする
  riseHoldAfterResumeSec: MIXER_CONFIG.catchUpDropHoldSec,
  maxFirstSilenceStepSec: 30,
};

// 完全な無音の秒数が config.inactiveAfterSec 以上なら休止中 (true)。
export const isMixerTabInactive = (
  fullSilenceSec: number,
  config: MixerActivityConfig = MIXER_ACTIVITY_CONFIG,
): boolean => fullSilenceSec >= config.inactiveAfterSec;

export type TabActivityStep = {
  // 更新後の完全な無音の秒数
  fullSilenceSec: number;
  // この更新で休止中になったか (更新前は休止中でなく、更新後は休止中)
  becameInactive: boolean;
};

// 計測値 1 ブロック分で、完全な無音の秒数を更新する (引数は変更しない)。上から順に判定する。
// 1. inputDb が config.fullSilenceDb 以上なら 0 に戻す
// 2. fullSilenceSec が 0 (直前のブロックで音が出ていた、または ON にした直後) なら、dtSec を
//    config.maxFirstSilenceStepSec までに抑えて足す
// 3. それ以外 (直前のブロックも完全に無音) は dtSec をそのまま足す
// dtSec には、前回この秒数を進めた時刻 (0 に戻した直後は戻した時刻) からの実際の経過秒を渡す。
// 全タブが無音の間は Offscreen のタイマーが大きく間引かれることがあり、処理ループの経過秒の上限
// (1 tick 1.5 秒) で数えると、1 分に届くまでに実際の時間より長くかかるため。2 で上限を設けるのは、
// スリープからの復帰などで tick の間隔が大きく空いた直後の静かなブロック 1 つだけでは休止中にならない
// ようにするため。静かなブロックが続いたと確かめられた後は、実際の経過秒どおりに 1 分に届く。
export const stepTabActivity = (
  fullSilenceSec: number,
  inputDb: number,
  dtSec: number,
  config: MixerActivityConfig = MIXER_ACTIVITY_CONFIG,
): TabActivityStep => {
  const addSec = fullSilenceSec === 0 ? Math.min(dtSec, config.maxFirstSilenceStepSec) : dtSec;
  const nextFullSilenceSec = inputDb < config.fullSilenceDb ? fullSilenceSec + addSec : 0;
  return {
    fullSilenceSec: nextFullSilenceSec,
    becameInactive:
      !isMixerTabInactive(fullSilenceSec, config) && isMixerTabInactive(nextFullSilenceSec, config),
  };
};

// 休止中のタブで音が戻ってから、自動補正を上げる向きに進めない残り秒数を 1 tick 分進める。上から順に判定する。
// 1. fullSilenceSec (この tick で更新した後の完全な無音の秒数) が休止中なら config.riseHoldAfterResumeSec を返す
// 2. measured (この tick のブロックで音量を計測したか) が false なら riseHoldSec をそのまま返す
// 3. それ以外は riseHoldSec から dtSec を引いた値 (0 未満にはしない) を返す
// 休止中の間は残り秒数を保ち、音量を計測したブロックの分だけ減らす。小さくなる向きの保留
// (MIXER_CONFIG.catchUpDropHoldSec) と同じく、ゲート (-50 dBFS) 未満のブロックは数えない。音が出ているとみなす
// 時間 (soundingHoldSec) の間の無音を数えると、話し声の合間などで残り秒数を早く使い切るため。
// 残り秒数が 0 より大きい間、呼び出し側は stepAutoBalanceGain に riseHeld を渡す。
export const stepRiseHoldSec = (
  riseHoldSec: number,
  fullSilenceSec: number,
  measured: boolean,
  dtSec: number,
  config: MixerActivityConfig = MIXER_ACTIVITY_CONFIG,
): number => {
  if (isMixerTabInactive(fullSilenceSec, config)) return config.riseHoldAfterResumeSec;
  if (!measured) return riseHoldSec;
  return Math.max(0, riseHoldSec - dtSec);
};
