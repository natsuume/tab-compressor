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
      }),
    ).toBe(true);
  });

  it('URL が同じなら (同じページの再読み込みなど) false', () => {
    expect(
      isPageChange({
        previousUrl: 'https://www.youtube.com/watch?v=aaa',
        nextUrl: 'https://www.youtube.com/watch?v=aaa',
      }),
    ).toBe(false);
  });

  it('フラグメント (# 以降) だけが変わったときは false', () => {
    expect(
      isPageChange({
        previousUrl: 'https://example.com/article#intro',
        nextUrl: 'https://example.com/article#summary',
      }),
    ).toBe(false);
  });

  it('前回の URL が未記録なら、別ページへの移動と確かめられないので false', () => {
    expect(isPageChange({ previousUrl: null, nextUrl: 'https://example.com/a' })).toBe(false);
  });
});
