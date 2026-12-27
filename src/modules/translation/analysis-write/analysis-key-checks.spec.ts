import { quoteKeyRemarks, QuoteKeyInput } from './analysis-key-checks';
import { meaningKeys, quotePrimaries } from './analysis-write.prompts';
import { StepBlocks } from './analysis-write.data';

const base: QuoteKeyInput = {
  step: 2,
  language: 'en',
  bookTitle: 'The Picture of Dorian Gray',
  author: 'Oscar Wilde',
  seo: { primary: ['dorian gray quotes', 'dorian gray themes'], secondary: [] },
  blocks: {},
};
const KEY = 'Among the Dorian Gray quotes this one names beauty a genius.';
const quotes = (interpretation: string, text = 'Beauty is a form of genius.'): StepBlocks => ({
  keyQuotes: [{ text, interpretation }],
});
const codes = (input: QuoteKeyInput) => quoteKeyRemarks(input).map((r) => [r.code, r.where]);

describe('quoteKeyRemarks (F09-9 п.7a, решения арбитра 27.12.2026)', () => {
  it('step 2: the quote primary missing from the answer -> one remark naming the phrase and the place', () => {
    const r = quoteKeyRemarks({ ...base, blocks: quotes('Wilde mocks the cult of beauty.') });
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ code: 'QUOTE_KEY_MISSING', by: 'code', where: 'keyQuotes' });
    expect(r[0].note).toContain('"dorian gray quotes"');
    expect(r[0].note).toContain('the interpretation of the key quotation it fits best');
    expect(r[0].note).toContain('in the grammatical form the sentence needs');
  });

  it('step 2: the key in an interpretation, in the quotation text or in style counts; a non-quote primary is not checked', () => {
    expect(codes({ ...base, blocks: quotes(KEY) })).toEqual([]);
    expect(codes({ ...base, blocks: quotes('Wilde mocks beauty.', KEY) })).toEqual([]);
    const style: StepBlocks['style'] = [{ device: 'Epigram', explanation: KEY }];
    expect(codes({ ...base, blocks: { ...quotes('Wilde mocks beauty.'), style } })).toEqual([]);
    // style без ключа не засчитывает его.
    const plain: StepBlocks['style'] = [{ device: 'Epigram', explanation: 'Short and witty.' }];
    expect(codes({ ...base, blocks: { ...quotes('Wilde mocks beauty.'), style: plain } })).toEqual([
      ['QUOTE_KEY_MISSING', 'keyQuotes'],
    ]);
  });

  it('nothing to check: no own block, empty key quotes, no keys, other steps', () => {
    const blocks = quotes('Wilde mocks beauty.');
    expect(codes(base)).toEqual([]);
    expect(codes({ ...base, blocks: { keyQuotes: [] } })).toEqual([]);
    expect(codes({ ...base, blocks, seo: null })).toEqual([]);
    expect(codes({ ...base, blocks, seo: { primary: [], secondary: [] } })).toEqual([]);
    expect(codes({ ...base, blocks, step: 1 })).toEqual([]);
    expect(codes({ ...base, blocks, step: 4 })).toEqual([]);
  });

  it('two quote primaries, one placed: one remark for the other', () => {
    const seo = {
      primary: ['dorian gray quotes', 'picture of dorian gray aphorisms'],
      secondary: [],
    };
    const r = quoteKeyRemarks({ ...base, seo, blocks: quotes(KEY) });
    expect(r.map((x) => x.note)).toEqual([
      expect.stringContaining('"picture of dorian gray aphorisms"'),
    ]);
  });

  describe('step 3', () => {
    const three: QuoteKeyInput = { ...base, step: 3 };
    it('the primary left to it and absent from mainIdea, themes and symbols -> remark with its own place', () => {
      const r = quoteKeyRemarks({ ...three, blocks: { mainIdea: 'Beauty corrupts.' } });
      expect(r.map((x) => [x.code, x.where])).toEqual([['QUOTE_KEY_MISSING', 'mainIdea']]);
      expect(r[0].note).toContain('mainIdea or the title and the first sentence');
    });

    it('the key in mainIdea, in a theme or in a symbol counts', () => {
      expect(codes({ ...three, blocks: { mainIdea: KEY } })).toEqual([]);
      const themes: StepBlocks['themes'] = [
        { key: 'beauty', title: 'Beauty', interpretation: KEY },
      ];
      expect(codes({ ...three, blocks: { mainIdea: 'Beauty corrupts.', themes } })).toEqual([]);
      const symbols: StepBlocks['symbols'] = [{ title: 'The portrait', interpretation: KEY }];
      expect(codes({ ...three, blocks: { themes: [], symbols } })).toEqual([]);
    });

    it('a theme without the key does not count; no mainIdea, themes or symbols in the answer -> nothing to check', () => {
      const themes: StepBlocks['themes'] = [
        { key: 'beauty', title: 'Beauty', interpretation: 'Beauty corrupts.' },
      ];
      expect(codes({ ...three, blocks: { themes } })).toEqual([['QUOTE_KEY_MISSING', 'mainIdea']]);
      expect(codes({ ...three, blocks: { titleMeaning: 'x' } })).toEqual([]);
    });

    it('a key step 2 already placed in the visible key quotes is not demanded again; empty texts are not "placed"', () => {
      const blocks = { mainIdea: 'Beauty corrupts.' };
      expect(codes({ ...three, keyQuoteTexts: [KEY], blocks })).toEqual([]);
      expect(codes({ ...three, keyQuoteTexts: [], blocks })).toEqual([
        ['QUOTE_KEY_MISSING', 'mainIdea'],
      ]);
    });
  });
});

describe('quotePrimaries: one rule for the step 3 keys and the check (решение арбитра 27.12.2026, круг 3)', () => {
  const book = {
    language: 'en' as const,
    bookTitle: 'The Picture of Dorian Gray',
    author: 'Oscar Wilde',
    alternativeTitles: ['Dorian Gray'],
  };
  const seo = { primary: ['dorian gray quotes', 'dorian gray themes'], secondary: [] };
  const text = 'Among the Dorian Gray quotes this one names beauty a genius.';

  it('meaningKeys moves to SECONDARY exactly the quote primaries quotePrimaries finds; quoteKeyRemarks demands exactly the rest', () => {
    const found = quotePrimaries(seo.primary, book, text);
    expect(found).toEqual([{ phrase: 'dorian gray quotes', found: true }]);
    const keys = meaningKeys(seo, { ...book, keyQuoteTexts: [text] });
    expect(keys.secondary).toEqual(['dorian gray quotes']);
    expect(keys.primary).toEqual(['dorian gray themes']);
    // Тот же вход - проверка шага 3 ключ не требует; без текста цитат - требует.
    const three: QuoteKeyInput = { ...book, step: 3, seo, blocks: { mainIdea: 'Beauty.' } };
    expect(quoteKeyRemarks({ ...three, keyQuoteTexts: [text] })).toEqual([]);
    expect(quoteKeyRemarks(three).map((r) => r.code)).toEqual(['QUOTE_KEY_MISSING']);
  });

  it('empty text: every quote primary is not found; no quote primaries: empty list', () => {
    expect(quotePrimaries(seo.primary, book, '')).toEqual([
      { phrase: 'dorian gray quotes', found: false },
    ]);
    expect(quotePrimaries(['dorian gray themes'], book, text)).toEqual([]);
  });
});
