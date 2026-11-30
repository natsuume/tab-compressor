// 拡張のアイコンの PNG を、どの SVG から何 px で作るかの定義と、変換前の SVG の組み立て。
// ファイルの読み書きと PNG への変換は generate-icons.ts が行い、ここには副作用のない処理だけを置く。

// どの SVG から作るか。
// - standard: assets/icons/icon.svg (32 / 48 / 128px 用。座標を 4 の倍数に揃えてある)
// - small: assets/icons/icon-16.svg (16px 用。1px の格子に合わせて描き直したもの)
export type IconSource = 'standard' | 'small';

export type IconSpec = {
  // PNG の一辺 (px)。manifest の icons のキーと同じ値
  size: number;
  source: IconSource;
  // 図柄を描く一辺 (px)。size より小さい場合は、残りを透明な余白として四辺に均等に付ける
  artSize: number;
};

// Chrome が使うサイズ: 16 (ツールバー・favicon)、32 (高解像度のツールバー・Windows)、
// 48 (拡張機能の管理画面)、128 (インストール時と Chrome ウェブストア)。
// Chrome ウェブストアの指針に従い、128px は図柄を 96px に収め、周囲に 16px の透明な余白を付ける。
// https://developer.chrome.com/docs/webstore/images
export const ICON_SPECS: readonly IconSpec[] = [
  { size: 16, source: 'small', artSize: 16 },
  { size: 32, source: 'standard', artSize: 32 },
  { size: 48, source: 'standard', artSize: 48 },
  { size: 128, source: 'standard', artSize: 96 },
];

// 出力する PNG のファイル名 (例: 16 → icon-16.png)。
export const iconFileName = (size: number): string => `icon-${size}.png`;

// ルート要素 (前後の空白は許容) の属性と中身を取り出す。中身は最後の </svg> の手前まで
const ROOT_SVG_PATTERN = /^\s*<svg\b([^>]*)>([\s\S]*)<\/svg>\s*$/;
const VIEW_BOX_PATTERN = /\bviewBox="([^"]+)"/;

// 図柄の SVG を、一辺 canvasSize の透明なキャンバスの中央に一辺 artSize で配置した SVG を返す。
// 返す SVG の width / height は canvasSize なので、そのまま canvasSize px の PNG に変換できる。
// 元の SVG のルート要素に viewBox が無い場合は、図柄の範囲が決まらないためエラーにする。
export const placeOnCanvas = (svg: string, canvasSize: number, artSize: number): string => {
  const root = ROOT_SVG_PATTERN.exec(svg);
  if (root === null) {
    throw new Error('SVG のルート要素 (<svg>...</svg>) が見つかりません');
  }
  const [, rootAttributes = '', content = ''] = root;
  const viewBox = VIEW_BOX_PATTERN.exec(rootAttributes)?.[1];
  if (viewBox === undefined) {
    throw new Error('SVG のルート要素に viewBox がありません');
  }
  const offset = (canvasSize - artSize) / 2;
  // 外側の svg がキャンバス、内側の svg が図柄の配置先。内側の viewBox で元の座標系を artSize に縮小する
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasSize}" height="${canvasSize}" viewBox="0 0 ${canvasSize} ${canvasSize}">`
    + `<svg x="${offset}" y="${offset}" width="${artSize}" height="${artSize}" viewBox="${viewBox}">${content}</svg></svg>`;
};
