// ミキサーの「別ページへ移動したらリセットする」設定で使う、ページ移動の判定。
// SW が webNavigation のイベント (通常の遷移と、YouTube の次の動画のような pushState による
// ページ内遷移) ごとに、前回記録したそのタブの URL と比べて判定する。

export type PageNavigation = {
  // 前回記録したそのタブの URL。未記録なら null
  previousUrl: string | null;
  // 今回のナビゲーションの URL
  nextUrl: string;
  // 再読み込みか (webNavigation の transitionType が 'reload')
  isReload: boolean;
};

// URL から `#` 以降 (フラグメント) を取り除いた文字列を返す。`#` を含まなければそのまま返す。
// ページ内のアンカーへの移動を別ページとして扱わないため。
export const stripUrlFragment = (url: string): string => {
  const fragmentStart = url.indexOf('#');
  return fragmentStart === -1 ? url : url.slice(0, fragmentStart);
};

// 別ページへの移動かを返す。上から順に判定する。
// 1. isReload なら false (同じページの再読み込みはリセットしない)
// 2. previousUrl が null なら false (比べる URL が無いので、別ページへの移動と確かめられない。
//    同じ URL のままの history.replaceState などで、設定したばかりのオフセットを消さないため)
// 3. フラグメントを除いた previousUrl と nextUrl が異なれば true、同じなら false
export const isPageChange = (navigation: PageNavigation): boolean => {
  if (navigation.isReload) return false;
  if (navigation.previousUrl === null) return false;
  return stripUrlFragment(navigation.previousUrl) !== stripUrlFragment(navigation.nextUrl);
};
