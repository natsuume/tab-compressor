import { describe, expect, it } from 'vitest';
import { isPageChange, stripUrlFragment } from './page-change';

describe('stripUrlFragment', () => {
  it('# 以降を取り除く', () => {
    expect(stripUrlFragment('https://example.com/a?x=1#section')).toBe('https://example.com/a?x=1');
  });

  it('# が複数あっても、最初の # 以降をすべて取り除く', () => {
    expect(stripUrlFragment('https://example.com/a#b#c')).toBe('https://example.com/a');
  });

  it('# を含まなければそのまま返す', () => {
    expect(stripUrlFragment('https://example.com/a?x=1')).toBe('https://example.com/a?x=1');
  });
});

describe('isPageChange', () => {
  it('URL が変わったら (YouTube で別の動画へ移動したときなど) true', () => {
    expect(
      isPageChange({
        previousUrl: 'https://www.youtube.com/watch?v=aaa',
        nextUrl: 'https://www.youtube.com/watch?v=bbb',
        isReload: false,
      }),
    ).toBe(true);
  });

  it('URL が同じなら false', () => {
    expect(
      isPageChange({
        previousUrl: 'https://www.youtube.com/watch?v=aaa',
        nextUrl: 'https://www.youtube.com/watch?v=aaa',
        isReload: false,
      }),
    ).toBe(false);
  });

  it('フラグメント (# 以降) だけが変わったときは false', () => {
    expect(
      isPageChange({
        previousUrl: 'https://example.com/article#intro',
        nextUrl: 'https://example.com/article#summary',
        isReload: false,
      }),
    ).toBe(false);
  });

  it('再読み込みなら、URL が変わっていても false', () => {
    expect(
      isPageChange({
        previousUrl: 'https://example.com/a',
        nextUrl: 'https://example.com/b',
        isReload: true,
      }),
    ).toBe(false);
  });

  it('前回の URL が未記録なら、再読み込み以外は true', () => {
    expect(
      isPageChange({ previousUrl: null, nextUrl: 'https://example.com/a', isReload: false }),
    ).toBe(true);
  });

  it('前回の URL が未記録でも、再読み込みなら false', () => {
    expect(
      isPageChange({ previousUrl: null, nextUrl: 'https://example.com/a', isReload: true }),
    ).toBe(false);
  });
});
