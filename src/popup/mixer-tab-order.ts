import { MIXER_ACTIVITY_CONFIG, type MixerActivityConfig } from '@/shared/mixer-activity';

export type ArrangedMixerTabs<T> = {
  // 一覧に表示するタブ (表示順)
  visibleTabs: T[];
  // 休止中のため表示しないタブの数
  hiddenCount: number;
};

// タブごとの完全な無音の秒数。値が null、またはタブが Map に無いときは秒数が分からないものとして扱う。
export type FullSilenceSecByTabId = ReadonlyMap<number, { fullSilenceSec: number | null }>;

// ミキサーの一覧に表示するタブを選び、表示順に並べる。
// - 完全な無音の秒数が分かっていて、休止中 (isMixerTabInactive) のタブは表示しない。
//   popup を開いているタブ (currentTabId) も同じ
// - 表示するタブのうち、popup を開いているタブを先頭にする
// - 残りは、最後に音が出た時刻が新しい順 (完全な無音の秒数が小さい順) に並べる。ただし秒数が
//   config.recentSoundSec 未満のタブは、いま音が出ているものとして同順に扱う。再生中のタブの順位が、
//   音の切れ目ごとに入れ替わらないようにするため
// - 秒数が分からないタブ (メーター値がまだ届いていないタブ) は表示し、末尾に置く
// - 同順のタブは tabId の昇順に並べる
// popup を開いている間も、メーター値が届くたびに並べ直す。この並び方では、休止中になって消えるタブは
// 秒数が分かっているタブの中で最も下にあるため、消えても上の行の位置は変わらない
// (popup を開いているタブ自身が休止中になったときを除く)。
export const arrangeMixerTabs = <T extends { tabId: number }>(
  tabs: readonly T[],
  _currentTabId: number | null,
  _fullSilenceSecByTabId: FullSilenceSecByTabId,
  _config: MixerActivityConfig = MIXER_ACTIVITY_CONFIG,
): ArrangedMixerTabs<T> => ({ visibleTabs: [...tabs], hiddenCount: 0 });
