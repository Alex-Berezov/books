import { FAQ_ANSWER_MAX, FAQ_QUESTION_MAX, FAQ_SECTION_MAX } from './faq-write.constants';
import type { FaqCandidate } from './faq-write.data';
import { applyReview, checkWritten, normalizeQuestion, sentenceCount } from './faq-write.checks';
import { FAQ_QUESTION_TYPES, faqWriteRequest, type FaqWriteItem } from './faq-write.prompts';
import { clipSection, type FaqSource } from './faq-write.source';

/**
 * Проверки кода хода «Write FAQ» (`F09-7a`; решение `F09 | F09-7a` Q6, Q9; `product.md` §9): пара
 * без опоры, с главой вне пересказа, с цитатой не дословно, с несуществующим блоком анализа или
 * с числом вне текста и вне проверенных внешних блоков не пишется; сомнение проверяющей снимает пару.
 */
describe('faq-write checks (F09-7a)', () => {
  const SOURCE: FaqSource = {
    language: 'ru',
    title: 'Обломов',
    author: 'Иван Гончаров',
    keywords: [
      { ref: 'k1', id: 'kw-1', phrase: 'почему обломов не встает с дивана' },
      { ref: 'k2', id: 'kw-2', phrase: 'чем закончился обломов' },
    ],
    chapters: [
      {
        number: 1,
        title: 'Утро',
        text: 'Илья Ильич лежит на диване в халате.\n\nЗахар ворчит и не хочет убирать «пыль».',
      },
      { number: 2, title: 'Гости', text: 'К Обломову приходят гости, но он не встаёт.' },
    ],
    analysis: [
      { id: 'mainIdea', text: 'Обломовщина — лень как образ жизни.', external: false },
      {
        id: 'facts.writtenYears',
        text: 'Роман написан в 1847–1859 годах.',
        external: true,
      },
      { id: 'adaptations', text: 'Фильм Никиты Михалкова (1979).', external: true },
    ],
    toc: [
      { number: 1, title: 'Часть первая' },
      { number: 2, title: 'Часть вторая' },
      { number: 3, title: 'Часть третья' },
    ],
    answered: ['Кто такой Захар?'],
  };

  const item = (patch: Partial<FaqWriteItem> = {}): FaqWriteItem => ({
    question: 'Почему Обломов не встаёт с дивана?',
    answer: 'Потому что лень для него — образ жизни.',
    block: '',
    chapter: 1,
    quote: 'Илья Ильич лежит на диване в халате.',
    isSpoiler: false,
    keys: ['k1'],
    ...patch,
  });

  const reasonOf = (patch: Partial<FaqWriteItem>) => {
    const result = checkWritten([item(patch)], SOURCE);
    expect(result.candidates).toEqual([]);
    return result.dropped[0]?.reason;
  };

  describe('support (a)', () => {
    it('a pair with a chapter and a verbatim quote passes with the ids of its queries', () => {
      const result = checkWritten([item()], SOURCE);
      expect(result.dropped).toEqual([]);
      expect(result.candidates).toEqual([
        {
          question: 'Почему Обломов не встаёт с дивана?',
          answer: 'Потому что лень для него — образ жизни.',
          isSpoiler: false,
          keywordIds: ['kw-1'],
          support: { block: null, chapter: 1, quote: 'Илья Ильич лежит на диване в халате.' },
        },
      ]);
    });

    it('a quote with other spaces and quotation marks is still verbatim (quote-check normalization)', () => {
      const result = checkWritten(
        [item({ quote: 'Захар  ворчит и не хочет убирать "пыль".' })],
        SOURCE,
      );
      expect(result.candidates).toHaveLength(1);
    });

    it('a pair resting on an analysis block by its key passes', () => {
      const result = checkWritten(
        [item({ block: 'mainIdea', chapter: 0, quote: 'лень как образ жизни' })],
        SOURCE,
      );
      expect(result.candidates[0]?.support).toEqual({
        block: 'mainIdea',
        chapter: null,
        quote: 'лень как образ жизни',
      });
    });

    it('an answer without support is dropped: neither a chapter nor a block', () => {
      expect(reasonOf({ block: '', chapter: 0 })).toBe('NO_SUPPORT');
    });

    it('an answer with both a chapter and a block is dropped: the support is ambiguous', () => {
      expect(reasonOf({ block: 'mainIdea', chapter: 1 })).toBe('NO_SUPPORT');
    });

    it('an answer with an empty or too short quote is dropped', () => {
      expect(reasonOf({ quote: '' })).toBe('NO_SUPPORT');
      expect(reasonOf({ quote: 'диване' })).toBe('NO_SUPPORT');
    });

    it('a chapter outside the summary given to the model is dropped', () => {
      expect(reasonOf({ chapter: 7 })).toBe('CHAPTER_OUTSIDE');
    });

    it('a quote that is not verbatim in the chapter is dropped', () => {
      expect(reasonOf({ quote: 'Илья Ильич лежит на кровати в халате.' })).toBe(
        'QUOTE_NOT_VERBATIM',
      );
    });

    it('a quote from another chapter is dropped: it is checked in the chapter the pair names', () => {
      expect(reasonOf({ chapter: 2 })).toBe('QUOTE_NOT_VERBATIM');
    });

    it('a quote across two paragraphs is dropped (inside one paragraph only)', () => {
      expect(reasonOf({ quote: 'в халате. Захар ворчит' })).toBe('QUOTE_NOT_VERBATIM');
    });

    it('an analysis block that does not exist is dropped', () => {
      expect(
        reasonOf({ block: 'themes.laziness', chapter: 0, quote: 'лень как образ жизни' }),
      ).toBe('BLOCK_UNKNOWN');
    });
  });

  describe('facts outside the text (b)', () => {
    it('a year outside the text with no source is dropped', () => {
      expect(reasonOf({ answer: 'Обломов лежит на диване с 1850 года.' })).toBe('FACT_UNSUPPORTED');
    });

    it('a year that is in a verified external analysis block passes', () => {
      const result = checkWritten(
        [item({ answer: 'Роман закончен в 1859 году; герой всё время лежит на диване.' })],
        SOURCE,
      );
      expect(result.dropped).toEqual([]);
      expect(result.candidates).toHaveLength(1);
    });

    it('the same year in an analysis block that is not external is still dropped', () => {
      const source: FaqSource = {
        ...SOURCE,
        analysis: SOURCE.analysis.map((b) => ({ ...b, external: false })),
      };
      const result = checkWritten(
        [item({ answer: 'Роман закончен в 1859 году; герой всё время лежит на диване.' })],
        source,
      );
      expect(result.dropped).toEqual([
        { question: 'Почему Обломов не встаёт с дивана?', reason: 'FACT_UNSUPPORTED' },
      ]);
    });

    it('the number of the support chapter of the pair is not a fact outside the text', () => {
      const result = checkWritten(
        [
          item({
            answer: 'Об этом рассказано в главе 2.',
            chapter: 2,
            quote: 'К Обломову приходят гости, но он не встаёт.',
          }),
        ],
        SOURCE,
      );
      expect(result.dropped).toEqual([]);
      expect(result.candidates).toHaveLength(1);
    });

    it('a number of another chapter of the contents or the summary is not allowed (CR6)', () => {
      // Пара опирается на главу 1: номера 2 (глава пересказа) и 3 (глава оглавления) — не разрешение.
      expect(reasonOf({ answer: 'Об этом рассказано в главе 2.' })).toBe('FACT_UNSUPPORTED');
      expect(reasonOf({ answer: 'Гостей было 3.' })).toBe('FACT_UNSUPPORTED');
    });

    it('a number with separators is one number: 1,000 is not 1 and 000 (CR6)', () => {
      const source: FaqSource = {
        ...SOURCE,
        analysis: [
          ...SOURCE.analysis,
          { id: 'reception', text: 'Первый тираж — 1 и 000 экземпляров.', external: true },
        ],
      };
      const result = checkWritten(
        [item({ answer: 'Первый тираж романа — 1,000 экземпляров.' })],
        source,
      );
      expect(result.dropped).toEqual([
        { question: 'Почему Обломов не встаёт с дивана?', reason: 'FACT_UNSUPPORTED' },
      ]);
      const verified: FaqSource = {
        ...SOURCE,
        analysis: [
          ...SOURCE.analysis,
          { id: 'reception', text: 'Первый тираж — 1,000 экземпляров.', external: true },
        ],
      };
      expect(
        checkWritten([item({ answer: 'Первый тираж романа — 1,000 экземпляров.' })], verified)
          .candidates,
      ).toHaveLength(1);
    });

    it('the reviewer doubt drops the pair; the spoiler is the writer OR the reviewer', () => {
      const candidate = (question: string, isSpoiler: boolean): FaqCandidate => ({
        question,
        answer: 'Ответ.',
        isSpoiler,
        keywordIds: ['kw-1'],
        support: { block: 'mainIdea', chapter: null, quote: 'лень как образ жизни' },
      });
      const result = applyReview(
        [
          candidate('Q1', false),
          candidate('Q2', false),
          candidate('Q3', true),
          candidate('Q4', false),
        ],
        [
          { n: 1, verdict: 'ok', spoiler: false },
          { n: 2, verdict: 'doubt', spoiler: false },
          { n: 3, verdict: 'ok', spoiler: false },
          { n: 4, verdict: 'ok', spoiler: true },
        ],
      );
      expect(result.candidates.map((c) => [c.question, c.isSpoiler])).toEqual([
        ['Q1', false],
        ['Q3', true],
        ['Q4', true],
      ]);
      expect(result.dropped).toEqual([{ question: 'Q2', reason: 'REVIEW_DOUBT' }]);
    });

    it('a pair without a verdict is dropped: what is not reviewed is not written', () => {
      const result = applyReview(
        [
          {
            question: 'Q1',
            answer: 'A',
            isSpoiler: false,
            keywordIds: [],
            support: { block: 'mainIdea', chapter: null, quote: 'q' },
          },
        ],
        [],
      );
      expect(result.candidates).toEqual([]);
      expect(result.dropped).toEqual([{ question: 'Q1', reason: 'REVIEW_DOUBT' }]);
    });
  });

  describe('question, answer and queries', () => {
    it('an empty question or answer is dropped', () => {
      expect(reasonOf({ question: '  ' })).toBe('EMPTY');
      expect(reasonOf({ answer: '' })).toBe('EMPTY');
    });

    it('a too long question or answer is dropped', () => {
      expect(reasonOf({ question: 'в'.repeat(FAQ_QUESTION_MAX + 1) })).toBe('TOO_LONG');
      expect(reasonOf({ answer: 'о'.repeat(FAQ_ANSWER_MAX + 1) })).toBe('TOO_LONG');
    });

    it('references outside main_faq are dropped; a pair closing no query is not written', () => {
      const result = checkWritten([item({ keys: ['k9', 'k2', 'k2'] })], SOURCE);
      expect(result.candidates[0]?.keywordIds).toEqual(['kw-2']);
      expect(reasonOf({ keys: ['k9', 'kw-1'] })).toBe('NO_KEYWORDS');
    });
  });

  describe('language (P1)', () => {
    it('an answer in another language than the version is dropped as WRONG_LANGUAGE', () => {
      expect(
        reasonOf({
          answer: 'Because for him laziness is the way of his life and he does not want to get up.',
        }),
      ).toBe('WRONG_LANGUAGE');
    });

    it('a question in another language than the version is dropped as WRONG_LANGUAGE', () => {
      expect(reasonOf({ question: 'Why does he not get up from the sofa in the morning?' })).toBe(
        'WRONG_LANGUAGE',
      );
    });

    it('a short text the detector is not sure about passes; names of the book are not counted', () => {
      const source: FaqSource = {
        ...SOURCE,
        language: 'en',
        title: 'Oblomov',
        author: 'Goncharov',
      };
      const result = checkWritten(
        [
          item({
            question: 'Who is Oblomov?',
            answer: 'Oblomov is the hero of the novel and he lies on the sofa all day.',
            block: 'mainIdea',
            chapter: 0,
            quote: 'лень как образ жизни',
          }),
        ],
        {
          ...source,
          analysis: [
            { id: 'mainIdea', text: 'Обломовщина — лень как образ жизни.', external: false },
          ],
        },
      );
      expect(result.dropped).toEqual([]);
    });
  });

  describe('sentences (P2)', () => {
    it('an answer of more than four sentences is dropped as TOO_MANY_SENTENCES', () => {
      expect(
        reasonOf({ answer: 'Он лежит. Он спит. Он ест. Он думает. Он снова лежит на диване.' }),
      ).toBe('TOO_MANY_SENTENCES');
    });

    it('four sentences pass', () => {
      const result = checkWritten(
        [item({ answer: 'Он лежит. Он спит. Он ест. Он снова лежит на диване.' })],
        SOURCE,
      );
      expect(result.dropped).toEqual([]);
    });

    it('initials and abbreviations are not sentences', () => {
      expect(sentenceCount('И. А. Гончаров пишет о лени, т. е. об образе жизни.')).toBe(1);
    });
  });

  describe('duplicates (P3)', () => {
    it('a question already answered by a pair the run keeps is dropped as DUPLICATE', () => {
      expect(reasonOf({ question: 'кто такой захар' })).toBe('DUPLICATE');
    });

    it('the same question twice in one answer: the second is dropped as DUPLICATE', () => {
      const result = checkWritten(
        [item(), item({ question: 'Почему Обломов не встает с дивана' })],
        SOURCE,
      );
      expect(result.candidates).toHaveLength(1);
      expect(result.dropped).toEqual([
        { question: 'Почему Обломов не встает с дивана', reason: 'DUPLICATE' },
      ]);
    });

    it('normalization ignores case, ё, punctuation and spaces', () => {
      expect(normalizeQuestion('  Кто такой — Захар?! ')).toBe(
        normalizeQuestion('кто такой захар'),
      );
      expect(normalizeQuestion('Всё ли?')).toBe('все ли');
    });
  });

  describe('clipSection (CR7)', () => {
    it('a long chapter is cut at a paragraph boundary, never inside a paragraph', () => {
      const first = 'а'.repeat(FAQ_SECTION_MAX - 100);
      const second = 'б'.repeat(200);
      expect(clipSection(`${first}\n\n${second}`)).toBe(first);
    });

    it('a chapter that fits stays whole', () => {
      expect(clipSection('Первый абзац.\n\nВторой абзац.')).toBe('Первый абзац.\n\nВторой абзац.');
    });

    it('a first paragraph longer than the limit drops the chapter', () => {
      expect(clipSection('а'.repeat(FAQ_SECTION_MAX + 1))).toBe('');
    });
  });

  // Решение `F09 | F09-9 п.7b` 6б: предпочтительные типы вопросов; жанр и год — только при дословной опоре.
  it('the system prompt carries the preferred question types (6б)', () => {
    const system = faqWriteRequest(SOURCE).messages[0].content;
    expect(system).toContain(FAQ_QUESTION_TYPES);
    expect(system).toContain(
      'Ask about the genre or the year only when a source block states it word for word.',
    );
  });
});
