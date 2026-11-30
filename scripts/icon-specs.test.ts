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

  it('外側の SVG をキャンバスの大きさにする', () => {
    const placed = placeOnCanvas(source, 128, 96);
    expect(placed).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="128" height="128" viewBox="0 0 128 128">/);
  });

  it('図柄を元の viewBox のまま、中央に artSize の大きさで置く', () => {
    const placed = placeOnCanvas(source, 128, 96);
    expect(placed).toContain('<svg x="16" y="16" width="96" height="96" viewBox="0 0 128 128">');
  });

  it('元の SVG の中身をそのまま含める', () => {
    const placed = placeOnCanvas(source, 32, 32);
    expect(placed).toContain('<svg x="0" y="0" width="32" height="32" viewBox="0 0 128 128"><rect width="128" height="128"/></svg></svg>');
  });

  it('元の viewBox が 16px 用の大きさでも、その viewBox を引き継ぐ', () => {
    const small = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>';
    expect(placeOnCanvas(small, 16, 16)).toContain('viewBox="0 0 16 16"><rect width="16" height="16"/>');
  });

  it('ルート要素の前後の改行や空白を許容する', () => {
    const placed = placeOnCanvas(`\n${source}\n`, 48, 48);
    expect(placed).toContain('<rect width="128" height="128"/></svg></svg>');
  });

  it('配置のために決め直す属性以外のルートの属性を、内側の svg に引き継ぐ', () => {
    const withAttributes = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 128 128" width="512" height="512" fill="none"><rect/></svg>';
    const placed = placeOnCanvas(withAttributes, 128, 96);
    expect(placed).toContain('<svg x="16" y="16" width="96" height="96" viewBox="0 0 128 128" xmlns:xlink="http://www.w3.org/1999/xlink" fill="none"><rect/>');
    expect(placed).not.toContain('512');
  });

  it('単一引用符で書いた viewBox も読み取る', () => {
    const singleQuoted = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><rect/></svg>";
    expect(placeOnCanvas(singleQuoted, 16, 16)).toContain('<svg x="0" y="0" width="16" height="16" viewBox="0 0 16 16"><rect/>');
  });

  it('viewBox が空の場合はエラーにする', () => {
    expect(() => placeOnCanvas('<svg xmlns="http://www.w3.org/2000/svg" viewBox=""><rect/></svg>', 128, 96)).toThrow('viewBox');
  });

  it('ルート要素に viewBox が無い場合はエラーにする', () => {
    const withoutViewBox = '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect/></svg>';
    expect(() => placeOnCanvas(withoutViewBox, 128, 96)).toThrow('viewBox');
  });

  it('svg 要素で始まらない文字列はエラーにする', () => {
    expect(() => placeOnCanvas('<g/>', 128, 96)).toThrow();
  });
});
