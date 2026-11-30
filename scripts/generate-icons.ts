// assets/icons/ の SVG から、拡張のアイコンの PNG (public/icons/icon-<size>.png) を作り直す。
// 実行: pnpm icons (SVG を直したときに実行し、出力された PNG もコミットする)
//
// 入力: assets/icons/icon.svg (32 / 48 / 128px 用)、assets/icons/icon-16.svg (16px 用)
// 出力: public/icons/icon-16.png, icon-32.png, icon-48.png, icon-128.png (既存のファイルは上書き)
// どのサイズをどの SVG から作るかは icon-specs.ts の ICON_SPECS が決める。

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import { ICON_SPECS, iconFileName, placeOnCanvas, type IconSource } from './icon-specs.ts';

const projectRoot = join(import.meta.dirname, '..');
const sourcePaths: Record<IconSource, string> = {
  standard: join(projectRoot, 'assets/icons/icon.svg'),
  small: join(projectRoot, 'assets/icons/icon-16.svg'),
};
const outputDirectory = join(projectRoot, 'public/icons');

mkdirSync(outputDirectory, { recursive: true });
for (const spec of ICON_SPECS) {
  const svg = placeOnCanvas(readFileSync(sourcePaths[spec.source], 'utf8'), spec.size, spec.artSize);
  // アイコンに文字は無いので、システムのフォントは読み込まない (出力が環境に左右されないようにする)
  const png = new Resvg(svg, { font: { loadSystemFonts: false } }).render().asPng();
  const outputPath = join(outputDirectory, iconFileName(spec.size));
  writeFileSync(outputPath, png);
  console.log(`${relative(projectRoot, outputPath)} (${spec.size}px)`);
}
