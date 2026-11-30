import { describe, expect, it } from 'vitest';
import { ICON_SPECS, iconFileName, placeOnCanvas } from './icon-specs.ts';

describe('ICON_SPECS', () => {
  it('Chrome が使う 16 / 32 / 48 / 128px をこの順に 1 つずつ定義する', () => {
    expect(ICON_SPECS.map((spec) => spec.size)).toEqual([16, 32, 48, 128]);
  });

  it('16px だけを 16px 用の SVG から作る', () => {
    const smallSizes = ICON_SPECS.filter((spec) => spec.source === 'small').map((spec) => spec.size);
    expect(smallSizes).toEqual([16]);
  });

  it('128px は図柄を 96px に収め、16 / 32 / 48px は余白を付けない', () => {
    const artSizes = Object.fromEntries(ICON_SPECS.map((spec) => [spec.size, spec.artSize]));
    expect(artSizes).toEqual({ 16: 16, 32: 32, 48: 48, 128: 96 });
  });
});

describe('iconFileName', () => {
  it('サイズを含むファイル名を返す', () => {
    expect(iconFileName(16)).toBe('icon-16.png');
    expect(iconFileName(128)).toBe('icon-128.png');
  });
});

describe('placeOnCanvas', () => {
  const source = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128"/></svg>';

  // image 要素の href に埋め込んだ SVG を取り出す
  const embeddedSvg = (placed: string): string => {
    const href = /href="data:image\/svg\+xml,([^"]*)"/.exec(placed)?.[1];
    if (href === undefined) throw new Error('image 要素の href が見つかりません');
    return decodeURIComponent(href);
  };

  it('外側の SVG をキャンバスの大きさにする', () => {
    const placed = placeOnCanvas(source, 128, 96);
    expect(placed).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="128" height="128" viewBox="0 0 128 128">/);
  });

  it('図柄を中央に artSize の大きさで置く', () => {
    expect(placeOnCanvas(source, 128, 96)).toContain('<image x="16" y="16" width="96" height="96" href="data:image/svg+xml,');
  });

  it('キャンバスと図柄が同じ大きさなら余白を付けない', () => {
    expect(placeOnCanvas(source, 32, 32)).toContain('<image x="0" y="0" width="32" height="32" href=');
  });

  it('元の SVG を書き換えずにそのまま埋め込む', () => {
    expect(embeddedSvg(placeOnCanvas(source, 128, 96))).toBe(source);
  });

  it('XML 宣言やコメント、ルート要素の属性、日本語を含む SVG もそのまま埋め込む', () => {
    const exported = '<?xml version="1.0" encoding="UTF-8"?>\n<!-- 書き出し -->\n<svg xmlns="http://www.w3.org/2000/svg" data-note="a > b" viewBox="0 0 16 16" fill="#ff0000"><rect/></svg>';
    expect(embeddedSvg(placeOnCanvas(exported, 16, 16))).toBe(exported);
  });

  it('埋め込んだ SVG の引用符と山括弧を属性値の中で使える形にする', () => {
    const href = /href="([^"]*)"/.exec(placeOnCanvas(source, 128, 96))?.[1] ?? '';
    expect(href).not.toMatch(/[<>"]/);
  });
});
