import { analysisPage, entityPage, jsonTexts, pageText, summaryPages } from './seo-pages';

/**
 * Раскладка страниц для покрытия (F09-5 круг 1): одна на принятый текст и на черновик хода. Абзац —
 * отдельная строка (слова ключа из разных абзацев не в одном предложении), атрибуты тегов не текст,
 * служебные поля JSON не текст, а значения строк не разбираются.
 */
describe('seo-pages (F09-5)', () => {
  describe('pageText', () => {
    it('paragraphs of rich HTML become lines', () => {
      expect(pageText('<p>Oblomov sleeps</p><p>The sofa is old</p>')).toBe(
        'Oblomov sleeps\nThe sofa is old',
      );
      expect(pageText('<h2>Part one</h2><ul><li>Stolz</li><li>Olga</li></ul>')).toBe(
        'Part one\nStolz\nOlga',
      );
      expect(pageText('<blockquote>Quote</blockquote><div>Text<br/>more</div>')).toBe(
        'Quote\nText\nmore',
      );
    });

    it('inline tags are glued, entities decoded, attributes are not text', () => {
      expect(pageText('<p>Nick meets <a href="/en/gatsby">his <b>neigh</b>bour</a></p>')).toBe(
        'Nick meets his neighbour',
      );
      expect(pageText('<p>Tom &amp; Daisy&nbsp;Buchanan &#233;t&#xE9;</p>')).toBe(
        'Tom & Daisy Buchanan été',
      );
    });

    // Круг 3 (E): граница абзаца — любой тег, кроме строчного (`GLUED_TAGS`), а не свой список.
    it('every non-inline tag is a paragraph break: figcaption, pre, hr, img, unknown', () => {
      expect(
        pageText(
          '<figure><figcaption>Oblomov on the sofa</figcaption></figure><p>Oblomov on the sofa</p>',
        ),
      ).toBe('Oblomov on the sofa\nOblomov on the sofa');
      expect(pageText('<pre>code</pre><hr>after<img src="x.png" alt="pic">tail')).toBe(
        'code\nafter\ntail',
      );
      expect(pageText('one<section>two</section>')).toBe('one\ntwo');
      expect(pageText('<p>Ob<em>lo</em><span>mov</span></p>')).toBe('Oblomov');
    });

    it('plain text: line breaks split paragraphs, empty lines dropped', () => {
      expect(pageText('First line.\n\n  Second   line.\n')).toBe('First line.\nSecond line.');
      expect(pageText('')).toBe('');
      expect(pageText('<p></p>\n<p> </p>')).toBe('');
    });
  });

  describe('jsonTexts', () => {
    it('takes text leaves and skips service fields and suffixes', () => {
      expect(
        jsonTexts({
          title: 'Guilt',
          text: 'A long sentence.',
          key: 'raskolnikov_rodion',
          keys: ['a'],
          id: 'x1',
          slug: 's',
          type: 'theme',
          kind: 'k',
          url: 'https://x.y/z',
          href: '/en/z',
          path: '/p',
          imageBrief: 'a painting of the sofa',
          imageBriefFor: 'cover',
          sources: ['chapter 3'],
          source: 'chapter 1',
          countryCode: 'RU',
          language: 'en',
          lang: 'ru',
          entityKey: 'stolz',
          heroKeys: ['olga'],
          chapterId: 'c1',
          chapterIds: ['c2'],
          imageUrl: 'https://img',
          n: 3,
          flag: true,
          empty: '   ',
          items: [{ quote: 'Quoted words here', speakerKey: 'zakhar' }, null],
        }),
      ).toEqual(['Guilt', 'A long sentence.', 'Quoted words here']);
    });

    it('a value is never parsed: hyphens and apostrophes stay text', () => {
      expect(jsonTexts({ place: 'Санкт-Петербург', name: "D'Artagnan" })).toEqual([
        'Санкт-Петербург',
        "D'Artagnan",
      ]);
      expect(jsonTexts('plain')).toEqual(['plain']);
      expect(jsonTexts(null)).toEqual([]);
      expect(jsonTexts(42)).toEqual([]);
    });
  });

  describe('summaryPages', () => {
    it('main page (brief and full) first, then a page per section', () => {
      expect(
        summaryPages({
          brief: '<p>Very short.</p>',
          full: '<p>Full one.</p><p>Full two.</p>',
          sections: [
            { title: 'Part one', text: '<p>Section text.</p>' },
            { title: 'Part two', text: 'Plain text.' },
          ],
        }),
      ).toEqual([
        'Very short.\nFull one.\nFull two.',
        'Part one\nSection text.',
        'Part two\nPlain text.',
      ]);
    });

    it('no summary yet: an empty main page, sections still counted', () => {
      expect(summaryPages({ brief: null, full: null, sections: [] })).toEqual(['']);
      expect(
        summaryPages({ brief: null, full: 'Full.', sections: [{ title: 'T', text: 'x' }] }),
      ).toEqual(['Full.', 'T\nx']);
    });
  });

  it('analysisPage: texts of every analysis field as one page', () => {
    expect(
      analysisPage({
        themes: [{ title: 'Apathy', text: '<p>Oblomov lies.</p><p>Stolz acts.</p>', key: 'k' }],
        summary: 'Plain.',
      }),
    ).toBe('Apathy\nOblomov lies.\nStolz acts.\nPlain.');
    expect(analysisPage({})).toBe('');
  });

  it('entityPage: name, short and block texts, empty ones dropped', () => {
    expect(
      entityPage({
        name: 'Olga',
        short: null,
        blocks: [{ title: 'Song', text: '<p>Casta diva.</p>', entityKey: 'stolz' }],
      }),
    ).toBe('Olga\nSong\nCasta diva.');
    expect(entityPage({ name: 'Zakhar', short: 'Servant.', blocks: null })).toBe(
      'Zakhar\nServant.',
    );
    expect(entityPage({ name: 'Zakhar', blocks: null })).toBe('Zakhar');
  });

  // Круг 2: код роли героя (`main`/`secondary`/`minor`) не текст страницы - фронт показывает подпись.
  it('role is a code, not text: jsonTexts drops it at any depth', () => {
    expect(jsonTexts({ role: 'main', name: 'Oblomov' })).toEqual(['Oblomov']);
    expect(
      analysisPage({
        characters: [{ name: 'Oblomov', role: 'main', text: 'Lies on the sofa.' }],
      }),
    ).toBe('Oblomov\nLies on the sofa.');
    expect(entityPage({ name: 'Olga', blocks: [{ role: 'secondary', text: 'Sings.' }] })).toBe(
      'Olga\nSings.',
    );
  });
});
