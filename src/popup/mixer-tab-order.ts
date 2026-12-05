import {
  isMixerTabInactive,
  MIXER_ACTIVITY_CONFIG,
  type MixerActivityConfig,
} from '@/shared/mixer-activity';

export type ArrangedMixerTabs<T> = {
  // 一覧に表示するタブ (表示順)
  visibleTabs: T[];
  // 休止中のため表示しないタブの数
  hiddenCount: number;
};

// タブごとの完全な無音の秒数。値が null、またはタブが Map に無いときは秒数が分からないものとして扱う。
export type FullSilenceSecByTabId = ReadonlyMap<number, { fullSilenceSec: number | null }>;

// 表示するタブ 1 つの順位を返す。popup を開いているタブは負の無限大 (先頭)、秒数が分からないタブは
// 正の無限大 (末尾)、秒数が config.recentSoundSec 未満のタブは 0、それ以外は秒数そのもの。
const rankOf = (
  isCurrent: boolean,
  fullSilenceSec: number | null,
  config: MixerActivityConfig,
): number => {
  if (isCurrent) return Number.NEGATIVE_INFINITY;
  if (fullSilenceSec === null) return Number.POSITIVE_INFINITY;
  return fullSilenceSec < config.recentSoundSec ? 0 : fullSilenceSec;
};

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
// 秒数が分かっているタブの中で一番下にあるため、消えても上の行の位置は変わらない
// (popup を開いているタブ自身が休止中になったときを除く)。
export const arrangeMixerTabs = <T extends { tabId: number }>(
  tabs: readonly T[],
  currentTabId: number | null,
  fullSilenceSecByTabId: FullSilenceSecByTabId,
  config: MixerActivityConfig = MIXER_ACTIVITY_CONFIG,
): ArrangedMixerTabs<T> => {
  // 並べ替えの順位。小さいほど上に置く
  const ranked: { tab: T; rank: number }[] = [];
  let hiddenCount = 0;
  for (const tab of tabs) {
    const fullSilenceSec = fullSilenceSecByTabId.get(tab.tabId)?.fullSilenceSec ?? null;
    if (fullSilenceSec !== null && isMixerTabInactive(fullSilenceSec, config)) {
      hiddenCount += 1;
      continue;
    }
    ranked.push({ tab, rank: rankOf(tab.tabId === currentTabId, fullSilenceSec, config) });
  }
  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank < b.rank ? -1 : 1;
    return a.tab.tabId - b.tab.tabId;
  });
  return { visibleTabs: ranked.map(({ tab }) => tab), hiddenCount };
};
