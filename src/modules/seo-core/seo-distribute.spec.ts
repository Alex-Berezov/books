import type { Language, SeoIntent, SeoTarget, SeoVolumeTier } from '@prisma/client';
import { SEO_LEXICONS } from './lexicon';
import {
  compareSeoVolume,
  distributeSeoCore,
  intentForTarget,
  isQuoteSeoPhrase,
  placeSeoPhrase,
  SEO_META_LIMIT,
  seoRuleOf,
  type SeoDistributeContext,
  restIndices,
} from './seo-distribute';
import { normalizeSeoPhrase } from './seo-normalize';

interface Book {
  title: string;
  author: string;
  altTitles?: string[];
  entities: { id: string; forms: string[] }[];
}

function ctx(language: Language, book: Book, hasReader = true): SeoDistributeContext {
  return {
    lexicon: SEO_LEXICONS[language],
    title: normalizeSeoPhrase(book.title),
    altTitles: (book.altTitles ?? []).map(normalizeSeoPhrase),
    author: normalizeSeoPhrase(book.author),
    hasReader,
    entities: book.entities.map((e) => ({ id: e.id, forms: e.forms.map(normalizeSeoPhrase) })),
  };
}

const OBLOMOV: Book = {
  title: 'Обломов',
  author: 'Иван Гончаров',
  entities: [
    { id: 'oblomov', forms: ['Илья Ильич Обломов', 'Обломов'] },
    { id: 'stolz', forms: ['Андрей Штольц', 'Штольц'] },
  ],
};
const GATSBY: Book = {
  title: 'The Great Gatsby',
  author: 'F. Scott Fitzgerald',
  entities: [
    { id: 'gatsby', forms: ['Jay Gatsby', 'Gatsby'] },
    { id: 'daisy', forms: ['Daisy Buchanan', 'Daisy'] },
  ],
};
const SOLEDAD: Book = {
  title: 'Cien años de soledad',
  author: 'Gabriel García Márquez',
  entities: [{ id: 'ursula', forms: ['Úrsula Iguarán', 'Úrsula'] }],
};
const ETRANGER: Book = {
  title: "L'Étranger",
  author: 'Albert Camus',
  entities: [{ id: 'meursault', forms: ['Meursault'] }],
};
const CASMURRO: Book = {
  title: 'Dom Casmurro',
  author: 'Machado de Assis',
  entities: [{ id: 'capitu', forms: ['Capitu'] }],
};
const BOOK_THIEF: Book = { title: 'The Book Thief', author: 'Markus Zusak', entities: [] };

type Case = [
  rule: string,
  language: Language,
  book: Book,
  phrase: string,
  expected: {
    target: SeoTarget;
    intent?: SeoIntent;
    worldEntityId?: string;
    excludeReason?: string;
  },
  options?: { tier?: SeoVolumeTier; hasReader?: boolean },
];

const CASES: Case[] = [
  // Правило 1: пиратское — на всех пяти языках.
  [
    '1 piracy',
    'ru',
    OBLOMOV,
    'Обломов скачать бесплатно fb2',
    { target: 'excluded', intent: 'offtopic', excludeReason: 'piracy' },
  ],
  [
    '1 piracy',
    'en',
    GATSBY,
    'the great gatsby pdf free download',
    { target: 'excluded', excludeReason: 'piracy' },
  ],
  [
    '1 piracy',
    'es',
    SOLEDAD,
    'cien años de soledad descargar epub',
    { target: 'excluded', excludeReason: 'piracy' },
  ],
  [
    '1 piracy',
    'fr',
    ETRANGER,
    "l'étranger télécharger gratuit",
    { target: 'excluded', excludeReason: 'piracy' },
  ],
  [
    '1 piracy',
    'pt',
    CASMURRO,
    'dom casmurro baixar pdf',
    { target: 'excluded', excludeReason: 'piracy' },
  ],
  // Правило 1, склейка алфавитов (`F09-9`, выгрузка владельца 13.12.2026): слово из кириллицы
  // и латиницы — нецелевой; латинское слово отдельно — не склейка, его судит модель.
  [
    '1 mixed script',
    'ru',
    OBLOMOV,
    'обломовpreface',
    { target: 'excluded', intent: 'offtopic', excludeReason: 'offtopic' },
  ],
  [
    '1 mixed script',
    'ru',
    OBLOMOV,
    'обломов opиентироваться',
    { target: 'excluded', excludeReason: 'offtopic' },
  ],
  ['1 mixed script', 'ru', OBLOMOV, 'обломов preface', { target: 'main_description' }],
  // Слово названия или имени героя со склейкой — так книга названа у нас, не мусор.
  [
    '1 mixed script',
    'ru',
    { title: 'Ultraфиолет', author: 'Иван Петров', entities: [] },
    'ultraфиолет краткое содержание',
    { target: 'summary' },
  ],
  [
    '1 mixed script',
    'ru',
    { title: 'Ночной город', author: 'Иван Петров', entities: [{ id: 'xmen', forms: ['Xмен'] }] },
    'xмен характеристика',
    { target: 'world_entity', worldEntityId: 'xmen' },
  ],
  [
    '1 mixed script',
    'ru',
    { title: 'Ночной город', author: 'Ivanов', entities: [] },
    'ночной город ivanов',
    { target: 'main_meta' },
  ],
  // Правило 2: имя + маркер характеристики; имя, которого нет в названии, — и без маркера.
  [
    '2 entity by marker',
    'ru',
    OBLOMOV,
    'Обломов характеристика',
    { target: 'world_entity', intent: 'character', worldEntityId: 'oblomov' },
  ],
  [
    '2 entity by own name',
    'ru',
    OBLOMOV,
    'Штольц',
    { target: 'world_entity', worldEntityId: 'stolz' },
  ],
  [
    '2 before 4',
    'ru',
    OBLOMOV,
    'Штольц сюжетная линия',
    { target: 'world_entity', worldEntityId: 'stolz' },
  ],
  [
    '2 before 5',
    'en',
    GATSBY,
    'Daisy Buchanan symbolism',
    { target: 'world_entity', worldEntityId: 'daisy' },
  ],
  [
    '2 longest form wins',
    'ru',
    OBLOMOV,
    'илья ильич обломов образ',
    { target: 'world_entity', worldEntityId: 'oblomov' },
  ],
  [
    '2 entity by marker',
    'en',
    GATSBY,
    'Gatsby character analysis',
    { target: 'world_entity', worldEntityId: 'gatsby' },
  ],
  [
    '2 entity by own name',
    'en',
    GATSBY,
    'Daisy Buchanan',
    { target: 'world_entity', worldEntityId: 'daisy' },
  ],
  [
    '2 entity',
    'es',
    SOLEDAD,
    'quién es Úrsula',
    { target: 'world_entity', worldEntityId: 'ursula' },
  ],
  [
    '2 entity',
    'fr',
    ETRANGER,
    'Meursault personnage',
    { target: 'world_entity', worldEntityId: 'meursault' },
  ],
  [
    '2 entity',
    'pt',
    CASMURRO,
    'quem é Capitu',
    { target: 'world_entity', worldEntityId: 'capitu' },
  ],
  // п.7: имя целиком из слов названия без маркера — не герой.
  [
    '2 title name is the book',
    'ru',
    OBLOMOV,
    'Обломов Гончаров',
    { target: 'main_meta', intent: 'find' },
  ],
  [
    '2 title name is the book',
    'ru',
    OBLOMOV,
    'обломов краткое содержание',
    { target: 'summary', intent: 'plot' },
  ],
  // Правило 3: герои без имени.
  ['3 world list', 'ru', OBLOMOV, 'обломов герои', { target: 'world', intent: 'character' }],
  [
    '3 world list',
    'en',
    GATSBY,
    'the great gatsby characters',
    { target: 'world', intent: 'character' },
  ],
  ['3 world list', 'es', SOLEDAD, 'cien años de soledad personajes', { target: 'world' }],
  // Правило 4: пересказ.
  [
    '4 summary',
    'ru',
    OBLOMOV,
    'обломов краткое содержание по главам',
    { target: 'summary', intent: 'plot' },
  ],
  [
    '4 summary',
    'en',
    GATSBY,
    'the great gatsby chapter summary',
    { target: 'summary', intent: 'plot' },
  ],
  ['4 summary', 'fr', ETRANGER, "l'étranger résumé par chapitre", { target: 'summary' }],
  // Маркеры пересказа круга 2 `F09-9` п.7a (решение арбитра 26.12.2026): намерение, а не слова текста.
  [
    '4 summary: overview',
    'en',
    GATSBY,
    'the great gatsby overview',
    { target: 'summary', intent: 'plot' },
  ],
  ['4 summary: book summary', 'en', GATSBY, 'the great gatsby book summary', { target: 'summary' }],
  [
    '4 summary: summary of the book',
    'en',
    BOOK_THIEF,
    'summary of the book the book thief',
    { target: 'summary' },
  ],
  [
    '4 summary: читательский дневник',
    'ru',
    OBLOMOV,
    'обломов читательский дневник',
    { target: 'summary', intent: 'plot' },
  ],
  // «в чем» - вопросительное начало (решение арбитра 26.12.2026, круг 3): FAQ без модели, раздел
  // называет модель (правило 8, тест `seoRuleOf` ниже).
  [
    '6 question: в чем',
    'ru',
    OBLOMOV,
    'обломов в чем суть',
    { target: 'main_faq', intent: 'question' },
  ],
  // «о чем» в вопросы не добавлен (решение 26.12.2026, уточнение A): остаётся мета и find.
  ['7 meta: о чем', 'ru', OBLOMOV, 'обломов о чем', { target: 'main_meta', intent: 'find' }],
  // «в чем» в вопросах не уводит «в чем смысл» из разбора: «смысл*» проверяется раньше вопроса.
  [
    '5 analysis: в чем смысл',
    'ru',
    OBLOMOV,
    'обломов в чем смысл',
    { target: 'analysis', intent: 'meaning' },
  ],
  ['4 summary', 'pt', CASMURRO, 'dom casmurro resumo', { target: 'summary' }],
  [
    '4 summary: title word is not a marker',
    'en',
    BOOK_THIEF,
    'the book thief summary',
    { target: 'summary' },
  ],
  // Правило 5: разбор и цитаты.
  [
    '5 analysis',
    'ru',
    OBLOMOV,
    'обломов смысл произведения',
    { target: 'analysis', intent: 'meaning' },
  ],
  ['5 quotes', 'ru', OBLOMOV, 'обломов цитаты', { target: 'analysis', intent: 'quote' }],
  [
    '5 analysis',
    'en',
    GATSBY,
    'the great gatsby themes',
    { target: 'analysis', intent: 'meaning' },
  ],
  ['5 quotes', 'en', GATSBY, 'the great gatsby quotes', { target: 'analysis', intent: 'quote' }],
  ['5 analysis', 'es', SOLEDAD, 'cien años de soledad análisis', { target: 'analysis' }],
  // п.8: «читать онлайн» без читалки — исключён; пересказ с «читать» остаётся пересказом.
  [
    '8 no reader',
    'ru',
    OBLOMOV,
    'обломов читать онлайн',
    { target: 'excluded', intent: 'read', excludeReason: 'no_reader' },
    { hasReader: false },
  ],
  [
    '8 no reader',
    'en',
    GATSBY,
    'the great gatsby read online',
    { target: 'excluded', excludeReason: 'no_reader' },
    { hasReader: false },
  ],
  [
    '8 summary stays',
    'ru',
    OBLOMOV,
    'читать краткое содержание обломов',
    { target: 'summary' },
    { hasReader: false },
  ],
  // Правило 6: вопрос; группа low — только при tier = low.
  [
    '6 question',
    'ru',
    OBLOMOV,
    'чем закончился обломов',
    { target: 'main_faq', intent: 'question' },
  ],
  [
    '6 question',
    'en',
    GATSBY,
    'how does the great gatsby end',
    { target: 'main_faq', intent: 'question' },
  ],
  ['6 question', 'es', SOLEDAD, 'cómo termina cien años de soledad', { target: 'main_faq' }],
  [
    '6 question',
    'fr',
    ETRANGER,
    "comment se termine l'étranger",
    { target: 'main_faq', intent: 'question' },
  ],
  [
    '6 question',
    'pt',
    CASMURRO,
    'como termina dom casmurro',
    { target: 'main_faq', intent: 'question' },
  ],
  ['2 before 6', 'fr', ETRANGER, "pourquoi meursault tue l'arabe", { target: 'world_entity' }],
  [
    '6 low tier',
    'ru',
    OBLOMOV,
    'обломов роман',
    { target: 'main_faq', intent: 'find' },
    { tier: 'low' },
  ],
  ['6 low tier', 'en', GATSBY, 'the great gatsby novel', { target: 'main_faq' }, { tier: 'low' }],
  // Правило 7: главная страница.
  ['7 title', 'ru', OBLOMOV, 'Обломов', { target: 'main_meta', intent: 'find' }],
  [
    '7 read online',
    'ru',
    OBLOMOV,
    'обломов читать онлайн',
    { target: 'main_meta', intent: 'read' },
  ],
  ['7 reviews', 'ru', OBLOMOV, 'обломов отзывы', { target: 'main_meta' }],
  [
    '7 title+author',
    'en',
    GATSBY,
    'the great gatsby f scott fitzgerald',
    { target: 'main_meta', intent: 'find' },
  ],
  ['7 about', 'en', GATSBY, 'what is the great gatsby about', { target: 'main_meta' }],
  ['7 book', 'en', BOOK_THIEF, 'the book thief', { target: 'main_meta' }],
  [
    '7 read online',
    'pt',
    CASMURRO,
    'dom casmurro ler online',
    { target: 'main_meta', intent: 'read' },
  ],
  // «бесплатно» — не пиратский маркер сам по себе (U4: пиратское — «скачать» и форматы файлов).
  [
    '1 free is not piracy',
    'ru',
    OBLOMOV,
    'обломов читать онлайн бесплатно',
    { target: 'main_meta', intent: 'read' },
  ],
  [
    '1 free is not piracy',
    'en',
    GATSBY,
    'the great gatsby read online free',
    { target: 'main_meta', intent: 'read' },
  ],
  [
    '1 free is not piracy',
    'es',
    SOLEDAD,
    'cien años de soledad leer gratis',
    { target: 'main_meta', intent: 'read' },
  ],
  [
    '1 free is not piracy',
    'fr',
    ETRANGER,
    "l'étranger lire gratuitement",
    { target: 'main_meta', intent: 'read' },
  ],
  [
    '1 free is not piracy',
    'pt',
    CASMURRO,
    'dom casmurro ler grátis',
    { target: 'main_meta', intent: 'read' },
  ],
  // Правило 8: название с другим словом — не один из шести видов правила 7.
  [
    '8 title + other word',
    'ru',
    OBLOMOV,
    'обломов экранизация',
    { target: 'main_description', intent: 'find' },
  ],
  ['8 title + other word', 'en', GATSBY, 'the great gatsby movie', { target: 'main_description' }],
  // п.9: не попавшее ни под одно правило.
  [
    '9 fallback',
    'ru',
    OBLOMOV,
    'гончаров биография',
    { target: 'main_description', intent: 'find' },
  ],
  ['9 fallback', 'en', GATSBY, 'jazz age', { target: 'main_description', intent: 'find' }],
];

describe('placeSeoPhrase: alternative titles and author words (F09-1, круг 3)', () => {
  const DOSTOEVSKY: Book = {
    title: 'Преступление и наказание',
    altTitles: ['Raskolnikov Story'],
    author: 'Fyodor Dostoevsky',
    entities: [{ id: 'fyodor', forms: ['Fyodor Pavlovich', 'Fyodor'] }],
  };
  const place = (phrase: string) =>
    placeSeoPhrase(normalizeSeoPhrase(phrase), null, ctx('en', DOSTOEVSKY));

  it('counts an alternative title as the title: «title + author» and bare title go to main_meta', () => {
    expect(place('Raskolnikov Story')).toMatchObject({ target: 'main_meta', intent: 'find' });
    expect(place('Raskolnikov Story Fyodor Dostoevsky')).toMatchObject({ target: 'main_meta' });
    expect(place('Raskolnikov Story random')).toMatchObject({ target: 'main_description' });
  });

  it('does not take a form made of author words for a hero', () => {
    const placed = place('Преступление и наказание Fyodor');
    expect(placed.target).toBe('main_meta');
    expect(placed.worldEntityId).toBeNull();
  });

  it('still takes the hero with a character marker', () => {
    expect(place('Fyodor Pavlovich character analysis')).toMatchObject({ target: 'world_entity' });
  });
});

describe('placeSeoPhrase: an alternative title containing the main one (F09-1, круг 6)', () => {
  const HAMLET: Book = {
    title: 'Гамлет',
    altTitles: ['Гамлет, принц датский'],
    author: 'Уильям Шекспир',
    entities: [],
  };
  const place = (phrase: string) =>
    placeSeoPhrase(normalizeSeoPhrase(phrase), null, ctx('ru', HAMLET));

  it('takes the longest matched title, so the rest of the alternative one is not extra words', () => {
    expect(place('Гамлет, принц датский')).toMatchObject({ target: 'main_meta', intent: 'find' });
    expect(place('Гамлет, принц датский Шекспир')).toMatchObject({ target: 'main_meta' });
    expect(place('Гамлет')).toMatchObject({ target: 'main_meta' });
  });
});

describe('placeSeoPhrase: product.md §4 (F09-1)', () => {
  it.each(CASES)('%s [%s] %s', (_rule, language, book, phrase, expected, options = {}) => {
    // Группа частоты в этих случаях — измеренная (правило 6 по low — только у неё).
    const placed = placeSeoPhrase(
      normalizeSeoPhrase(phrase),
      options.tier ?? null,
      ctx(language, book, options.hasReader ?? true),
      true,
    );
    expect(placed).toMatchObject(expected);
    if (expected.target !== 'world_entity') expect(placed.worldEntityId).toBeNull();
    if (expected.target !== 'excluded') expect(placed.excludeReason).toBeNull();
  });
});

describe('distributeSeoCore: the five of main_meta (F09-1, п.4)', () => {
  const rows = (phrases: [string, number | null, SeoVolumeTier | null][]) =>
    phrases.map(([phrase, volume, tier]) => ({
      normalized: normalizeSeoPhrase(phrase),
      volume,
      tier,
    }));

  it('without volume keeps the template order: title+author, title, read online, book, about', () => {
    const input = rows([
      ['обломов отзывы', null, null],
      ['обломов экранизация', null, null],
      ['обломов о чем', null, null],
      ['обломов книга', null, null],
      ['обломов читать онлайн', null, null],
      ['обломов', null, null],
      ['обломов иван гончаров', null, null],
    ]);
    const targets = distributeSeoCore(input, ctx('ru', OBLOMOV)).map((p) => p.target);
    expect(targets).toEqual([
      'main_description',
      'main_description',
      'main_meta',
      'main_meta',
      'main_meta',
      'main_meta',
      'main_meta',
    ]);
    expect(targets.filter((t) => t === 'main_meta')).toHaveLength(SEO_META_LIMIT);
  });

  it('measured volume outranks the template order, then the tier', () => {
    const input = rows([
      ['обломов', null, 'mid'],
      ['обломов отзывы', 900, null],
      ['обломов книга', null, 'high'],
      ['обломов о чем', 50, null],
      ['обломов экранизация', 10, null],
      ['обломов иван гончаров', null, null],
      ['обломов читать онлайн', null, null],
    ]);
    const targets = distributeSeoCore(input, ctx('ru', OBLOMOV)).map((p) => p.target);
    // «экранизация» — не один из шести видов правила 7: в пятёрку не идёт даже с частотой.
    expect(targets).toEqual([
      'main_meta',
      'main_meta',
      'main_meta',
      'main_meta',
      'main_description',
      'main_meta',
      'main_description',
    ]);
  });

  // Хвост F09-1 (ревью круга 5, books-tests): без частоты пятёрку решает группа оценки — high, mid,
  // low, затем без оценки; порядок шаблонов — только внутри одной группы.
  it('without volume the tier picks the five over the template order', () => {
    const input = rows([
      ['обломов', null, null],
      ['обломов иван гончаров', null, 'low'],
      ['обломов читать онлайн', null, 'mid'],
      ['обломов книга', null, 'high'],
      ['обломов о чем', null, 'high'],
      ['обломов отзывы', null, 'mid'],
      ['обломов роман', null, 'low'],
    ]);
    const targets = distributeSeoCore(input, ctx('ru', OBLOMOV)).map((p) => p.target);
    // «обломов» без оценки и «роман» (low, после «название + автор» по шаблону) — вне пятёрки
    expect(targets).toEqual([
      'main_description',
      'main_meta',
      'main_meta',
      'main_meta',
      'main_meta',
      'main_meta',
      'main_description',
    ]);
  });

  it('locked main_meta rows take places of the five', () => {
    const input = rows([
      ['обломов', null, null],
      ['обломов иван гончаров', null, null],
      ['обломов книга', null, null],
    ]);
    const targets = distributeSeoCore(input, ctx('ru', OBLOMOV), 3).map((p) => p.target);
    expect(targets).toEqual(['main_meta', 'main_meta', 'main_description']);
    expect(
      distributeSeoCore(input, ctx('ru', OBLOMOV), 9).every((p) => p.target === 'main_description'),
    ).toBe(true);
  });

  it('leaves other targets alone', () => {
    const placed = distributeSeoCore(
      rows([['обломов краткое содержание', 5000, 'high']]),
      ctx('ru', OBLOMOV),
    );
    expect(placed[0].target).toBe('summary');
  });
});

describe('intentForTarget: intent of a keyword the editor placed (F09-1)', () => {
  const c = ctx('ru', OBLOMOV);
  it.each([
    ['rules agree: quotes stay quote', 'обломов цитаты', 'analysis', 'quote'],
    ['restored from piracy is not offtopic', 'обломов скачать fb2', 'summary', 'plot'],
    ['moved to a hero', 'обломов диван', 'world_entity', 'character'],
    ['moved to FAQ', 'обломов отзывы', 'main_faq', 'question'],
    ['excluded keeps the rules intent', 'обломов скачать fb2', 'excluded', 'offtopic'],
  ] as const)('%s', (_case, phrase, target, intent) => {
    expect(intentForTarget(normalizeSeoPhrase(phrase), target, c)).toBe(intent);
  });
});

describe('compareSeoVolume (F09-1)', () => {
  it('orders measured volume, then high > mid > low, then no estimate', () => {
    const rows: { volume: number | null; tier: SeoVolumeTier | null }[] = [
      { volume: null, tier: null },
      { volume: null, tier: 'low' },
      { volume: 5, tier: null },
      { volume: null, tier: 'high' },
      { volume: 50, tier: 'low' },
      { volume: null, tier: 'mid' },
    ];
    expect([...rows].sort(compareSeoVolume)).toEqual([
      { volume: 50, tier: 'low' },
      { volume: 5, tier: null },
      { volume: null, tier: 'high' },
      { volume: null, tier: 'mid' },
      { volume: null, tier: 'low' },
      { volume: null, tier: null },
    ]);
  });
});

describe('F09-3: rule 7 only with the title, hidden entities, the model verdict', () => {
  const book = ctx('ru', OBLOMOV);
  const place = (
    phrase: string,
    options: { tier?: SeoVolumeTier; hasReader?: boolean; measured?: boolean } = {},
  ) =>
    placeSeoPhrase(
      normalizeSeoPhrase(phrase),
      options.tier ?? null,
      ctx('ru', OBLOMOV, options.hasReader ?? true),
      options.measured ?? true,
    );

  // Решение `F09 | F09-3` Q4: маркер правила 7 без основного и альтернативного названия — правило 8.
  it.each([
    ['читать онлайн бесплатно', 'read'],
    ['книга про лень', 'find'],
    ['о чем роман про диван', 'find'],
    ['отзывы о романе', 'find'],
  ] as const)('«%s» without the title goes to main_description, intent %s', (phrase, intent) => {
    expect(place(phrase)).toMatchObject({ target: 'main_description', intent });
  });

  it.each(['обломов читать онлайн', 'обломов книга', 'обломов отзывы'])(
    '«%s» with the title stays a candidate of main_meta',
    (phrase) => {
      expect(place(phrase).target).toBe('main_meta');
    },
  );

  // Решение `F09 | F09-3 круг 1` R1: по low правило 6 не берёт название и «название + автор»;
  // вопрос с названием и голый low без названия — FAQ, как прежде.
  it.each([
    ['обломов', 'main_meta'],
    ['обломов гончаров', 'main_meta'],
    ['обломов читать онлайн', 'main_faq'],
    ['почему обломов', 'main_faq'],
    ['лень и диван', 'main_faq'],
  ] as const)('«%s» with tier low goes to %s', (phrase, target) => {
    expect(place(phrase, { tier: 'low' }).target).toBe(target);
  });

  // Решение `F09 | F09-3 живая проверка`: оценка модели low строку в FAQ не переводит — строка правила 8
  // получает раздел модели; измеренный low — FAQ, как прежде; вопрос — FAQ всегда.
  it('a model estimate low keeps the model section; a measured low goes to FAQ', () => {
    const verdict = {
      excludeReason: null,
      target: 'analysis' as const,
      intent: 'meaning' as const,
      worldEntityId: null,
      noPage: false,
    };
    const [estimated, measured, question] = distributeSeoCore(
      [
        { normalized: 'обломов модернизм', volume: null, tier: 'low', model: verdict },
        { normalized: 'обломов модернизм', volume: 10, tier: 'low', model: verdict },
        { normalized: 'почему обломов лежит', volume: null, tier: 'low', model: verdict },
      ],
      book,
    );
    expect(estimated).toMatchObject({ target: 'analysis', intent: 'meaning' });
    expect(measured.target).toBe('main_faq');
    expect(question.target).toBe('main_faq');
    expect(place('лень и диван', { tier: 'low', measured: false }).target).toBe('main_description');
  });

  // Решение `F09 | F09-3 круг 3`: вопрос о концовке или смерти на ru — FAQ правилом 6, как в других языках.
  it.each(['обломов как заканчивается', 'обломов чем все закончилось', 'как умер обломов'])(
    '«%s» is a question: main_faq',
    (phrase) => {
      expect(place(phrase, { measured: false }).target).toBe('main_faq');
    },
  );

  // Посадка порядка правил (Q10): пиратский маркер (1) главнее имени героя (2).
  it('rule 1 wins over rule 2: a piracy phrase with a hero name is excluded', () => {
    expect(place('штольц скачать')).toMatchObject({
      target: 'excluded',
      excludeReason: 'piracy',
      worldEntityId: null,
    });
  });

  // Посадка порядка правил (Q10): «читать онлайн» без читалки (5а) главнее вопроса и `low` (6).
  it('rule 5a wins over rule 6: read online without a reader is excluded, a question or low too', () => {
    for (const [phrase, tier] of [
      ['почему обломов читать онлайн', null],
      ['обломов читать онлайн', 'low'],
    ] as const) {
      expect(place(phrase, { tier: tier ?? undefined, hasReader: false })).toMatchObject({
        target: 'excluded',
        excludeReason: 'no_reader',
      });
    }
    expect(place('почему обломов лежит').target).toBe('main_faq');
  });

  // Q5: скрытая сущность — правило 2 к ней не привязывает, раздел `world` с «нет страницы».
  it('a hidden entity gives world with no page, a visible one world_entity', () => {
    const withHidden: SeoDistributeContext = {
      ...book,
      hiddenEntities: [{ id: 'zakhar', forms: ['захар'] }],
    };
    expect(placeSeoPhrase('захар характеристика', null, withHidden)).toMatchObject({
      target: 'world',
      worldEntityId: null,
      noPage: true,
    });
    expect(placeSeoPhrase('штольц характеристика', null, withHidden)).toMatchObject({
      target: 'world_entity',
      worldEntityId: 'stolz',
      noPage: false,
    });
  });

  // Q3: модель решает только строки правила 8; её исключение главнее правил 2–7, но не пиратского.
  const model = (over: Record<string, unknown>) => ({
    excludeReason: null,
    target: null,
    intent: null,
    worldEntityId: null,
    noPage: false,
    ...over,
  });
  const run = (rows: Array<[string, ReturnType<typeof model> | null]>, lockedMeta = 0) =>
    distributeSeoCore(
      rows.map(([phrase, verdict]) => ({
        normalized: normalizeSeoPhrase(phrase),
        volume: null,
        tier: null,
        model: verdict as never,
      })),
      book,
      lockedMeta,
    );

  it('the model places a rule 8 row and leaves rule 1-7 rows to the code', () => {
    const [fallback, summary, entity] = run([
      ['обломов экранизация', model({ target: 'world_entity', worldEntityId: 'stolz' })],
      ['обломов краткое содержание', model({ target: 'analysis' })],
      ['штольц характеристика', model({ target: 'main_faq' })],
    ]);
    expect(fallback).toMatchObject({
      target: 'world_entity',
      worldEntityId: 'stolz',
      intent: 'character',
    });
    expect(summary.target).toBe('summary');
    expect(entity).toMatchObject({ target: 'world_entity', worldEntityId: 'stolz' });
  });

  it('a model exclusion beats rules 2-7 but not the piracy marker', () => {
    const [foreign, piracy] = run([
      ['штольц характеристика', model({ excludeReason: 'foreign_work' })],
      ['обломов скачать', model({ excludeReason: 'offtopic' })],
    ]);
    expect(foreign).toMatchObject({ target: 'excluded', excludeReason: 'foreign_work' });
    expect(piracy).toMatchObject({ target: 'excluded', excludeReason: 'piracy' });
  });

  // `F09-9`, выгрузка владельца 13.12.2026: склейка алфавитов — правило кода, как пиратское: ни раздел,
  // ни исключение модели не меняют её место и причину.
  it('a model verdict does not change a mixed-script word', () => {
    const [byTarget, byExclusion] = run([
      ['обломовpreface', model({ target: 'analysis', intent: 'meaning' })],
      ['обломовpreface анализ', model({ excludeReason: 'foreign_work' })],
    ]);
    expect(byTarget).toMatchObject({ target: 'excluded', excludeReason: 'offtopic' });
    expect(byExclusion).toMatchObject({ target: 'excluded', excludeReason: 'offtopic' });
  });

  // Решение `F09 | F09-9` 13.12.2026: пять фраз, которые владелец вычистил руками. Склейку исключает
  // код и без модели; остальные четыре — зона модели: без её ответа код их не исключает, с ответом
  // Скрытый герой со склейкой в имени — так он назван у нас: «нет страницы», а не мусор.
  it('a hidden hero with a mixed-script name is not junk', () => {
    const [hidden] = distributeSeoCore(
      [
        {
          normalized: normalizeSeoPhrase('xмен характеристика'),
          volume: null,
          tier: null,
          model: null,
        },
      ],
      {
        ...ctx('ru', { title: 'Ночной город', author: 'Иван Петров', entities: [] }),
        hiddenEntities: [{ id: 'xmen', forms: ['xмен'] }],
      },
      0,
    );
    expect(hidden).toMatchObject({ target: 'world', noPage: true });
  });

  // «offtopic» — исключены.
  it('junk of the owner: the code excludes the glued word, the other four wait for the model verdict', () => {
    const dorian = (language: Language) =>
      ctx(language, {
        title: language === 'ru' ? 'Портрет Дориана Грея' : 'The Picture of Dorian Gray',
        author: language === 'ru' ? 'Оскар Уайльд' : 'Oscar Wilde',
        entities: [],
      });
    const place = (language: Language, phrase: string, verdict: ReturnType<typeof model> | null) =>
      distributeSeoCore(
        [
          {
            normalized: normalizeSeoPhrase(phrase),
            volume: null,
            tier: null,
            model: verdict as never,
          },
        ],
        dorian(language),
        0,
      )[0];
    expect(place('ru', 'портрет дориана греяpreface', null)).toMatchObject({
      target: 'excluded',
      excludeReason: 'offtopic',
    });
    const modelZone: Array<[Language, string]> = [
      ['ru', 'портрет дориана грея the picture of dorian gray'],
      ['ru', 'портрет дориана грея homosexual подтекст'],
      ['ru', 'портрет дориана грея цитаты basil'],
      ['en', 'the picture of dorian and gray'],
    ];
    for (const [language, phrase] of modelZone) {
      expect(place(language, phrase, null).target).not.toBe('excluded');
      expect(place(language, phrase, model({ excludeReason: 'offtopic' }))).toMatchObject({
        target: 'excluded',
        excludeReason: 'offtopic',
      });
    }
  });

  // `F09 | F09-9` Q2б (хвост `F09-5` R3): модель назвала строку героем без ключа — со страницы
  // сущности уходят только строки со словами сверх имени; голое имя, имя с маркером характеристики,
  // с названием или автором остаются за правилом 2.
  it('a hero without a key beats rule 2 only with words beyond the name', () => {
    const heart = ctx('ru', {
      title: 'Сердце тьмы',
      author: 'Джозеф Конрад',
      entities: [{ id: 'kurtz', forms: ['Курц', 'Курца'] }],
    });
    const hero = model({ target: 'world', noPage: true, heroWithoutKey: true });
    const [bride, bare, marker, titled, withPreposition, withSurname] = distributeSeoCore(
      [
        'невеста курца',
        'курц',
        'курц характеристика',
        'курц сердце тьмы',
        'курц в сердце тьмы',
        'курц конрад',
      ].map((phrase) => ({
        normalized: normalizeSeoPhrase(phrase),
        volume: null,
        tier: null,
        model: hero as never,
      })),
      heart,
    );
    expect(bride).toMatchObject({
      target: 'world',
      worldEntityId: null,
      noPage: true,
      intent: 'character',
    });
    // Число — сверх имени, буквенное слово короче трёх букв — служебное (ревью F09-9 круги 2-3); намерение — от модели.
    const [numbered] = distributeSeoCore(
      [
        {
          normalized: normalizeSeoPhrase('курц 18'),
          volume: null,
          tier: null,
          model: model({
            target: 'world',
            noPage: true,
            heroWithoutKey: true,
            intent: 'quote',
          }) as never,
        },
      ],
      heart,
    );
    expect(numbered).toMatchObject({ target: 'world', noPage: true, intent: 'quote' });
    for (const place of [bare, marker, titled, withPreposition, withSurname]) {
      expect(place).toMatchObject({ target: 'world_entity', worldEntityId: 'kurtz' });
    }
    // Ответ до `F09-9` (без признака) правило 2 не перебивает.
    const [hidden] = distributeSeoCore(
      [
        {
          normalized: normalizeSeoPhrase('невеста курца'),
          volume: null,
          tier: null,
          model: model({ target: 'world', noPage: true }) as never,
        },
      ],
      heart,
    );
    expect(hidden).toMatchObject({ target: 'world_entity', worldEntityId: 'kurtz' });
  });

  // Решение `F09 | F09-3 круг 2` R3: модель не даёт main_meta — `verdictOf` делает из него раздел
  // без места (`target: null`, ревью F09-4 круг 5), строка правила 8 идёт в main_description
  // с намерением модели, пятёрку собирает только правило 7.
  it('main_meta of the model goes to main_description; the five comes from rule 7 only', () => {
    const [film, read] = run([
      ['обломов экранизация', model({ target: null, intent: 'find' })],
      ['читать онлайн бесплатно', model({ target: null, intent: 'read' })],
    ]);
    expect(film).toMatchObject({ target: 'main_description', intent: 'find' });
    expect(read).toMatchObject({ target: 'main_description', intent: 'read' });
    const five = run([
      ['обломов', null],
      ['обломов гончаров', null],
      ['обломов экранизация', model({ target: null })],
    ]);
    expect(five.map((p) => p.target)).toEqual(['main_meta', 'main_meta', 'main_description']);
  });
});

// Калибровка по выгрузке «Портрета Дориана Грея» (решение `F09 | F09-9` 11.12.2026).
describe('F09-9: calibration by the Dorian Gray export', () => {
  const dorian = ctx('en', {
    title: 'The Picture of Dorian Gray',
    altTitles: ['Dorian Gray', 'The Portrait of Dorian Gray'],
    author: 'Oscar Wilde',
    entities: [{ id: 'sibyl', forms: ['Sibyl Vane', 'Sibyl'] }],
  });
  const en = (phrase: string) => placeSeoPhrase(normalizeSeoPhrase(phrase), null, dorian);

  it.each([
    ['lord henry character analysis', true],
    ['basil hallward character analysis', true],
    ['dorian gray character analysis', false],
    ['character analysis of the picture of dorian gray', false],
    ['the picture of dorian gray novel character analysis', false],
  ])('«%s» is the world section, no page: %s', (phrase, noPage) => {
    expect(en(phrase)).toMatchObject({ target: 'world', intent: 'character', noPage });
  });

  it('the character study keeps the entity, the theme, the summary and the plain analysis', () => {
    expect(en('sibyl vane character analysis')).toMatchObject({
      target: 'world_entity',
      worldEntityId: 'sibyl',
    });
    expect(en('dorian gray themes and character analysis').target).toBe('analysis');
    expect(en('dorian gray summary and character analysis').target).toBe('summary');
    expect(en('dorian gray theme of appearance versus reality').target).toBe('analysis');
    expect(en('the picture of dorian gray analysis').target).toBe('analysis');
  });

  // «overview» - пересказ, но уступает разбору и разбору героя (решение арбитра `F09 | F09-9 п.7a`
  // 26.12.2026, блокер круга 1, B): раскладка других намерений не меняется.
  it('«overview» is the summary only without an analysis or character study marker', () => {
    expect(en('the picture of dorian gray overview')).toMatchObject({
      target: 'summary',
      intent: 'plot',
    });
    expect(en('the picture of dorian gray themes overview')).toMatchObject({
      target: 'analysis',
      intent: 'meaning',
    });
    expect(en('the picture of dorian gray quotes overview')).toMatchObject({
      target: 'analysis',
      intent: 'quote',
    });
    expect(en('lord henry character analysis overview')).toMatchObject({
      target: 'world',
      intent: 'character',
      noPage: true,
    });
    // Сильный маркер пересказа по-прежнему главнее разбора героя.
    expect(en('dorian gray summary and character analysis').target).toBe('summary');
    // «book overview» - пересказ; вопрос, герой или лишнее слово - правила дальше, как без маркера
    // (решение арбитра 26.12.2026 после круга 2): тот же раздел и правило, что у фразы без «overview».
    expect(en('the picture of dorian gray book overview')).toMatchObject({
      target: 'summary',
      intent: 'plot',
    });
    for (const [withOverview, without] of [
      ['lord henry overview', 'lord henry'],
      ['the picture of dorian gray character overview', 'the picture of dorian gray character'],
      [
        'how does the picture of dorian gray end overview',
        'how does the picture of dorian gray end',
      ],
    ] as const) {
      expect(en(withOverview).target).not.toBe('summary');
      expect(en(withOverview).target).toBe(en(without).target);
    }
  });

  it('the Russian study marker: a hero without an entity has no page', () => {
    const ru = ctx('ru', {
      title: 'Портрет Дориана Грея',
      author: 'Оскар Уайльд',
      entities: [],
    });
    const at = (phrase: string) => placeSeoPhrase(normalizeSeoPhrase(phrase), null, ru);
    expect(at('бэзил холлуорд характеристика')).toMatchObject({ target: 'world', noPage: true });
    expect(at('портрет дориана грея характеристика')).toMatchObject({
      target: 'world',
      noPage: false,
    });
  });

  it('the model names the page of the studied hero; other sections do not take the phrase', () => {
    const ru = ctx('ru', {
      title: 'Портрет Дориана Грея',
      author: 'Оскар Уайльд',
      entities: [{ id: 'henry', forms: ['Лорд Генри'] }],
    });
    const [page, noPage, list, analysis, none] = distributeSeoCore(
      [
        { target: 'world_entity' as const, worldEntityId: 'henry' },
        { target: 'world' as const, noPage: true, heroWithoutKey: true },
        { target: 'world' as const },
        { target: 'analysis' as const, intent: 'meaning' as const },
        { target: null },
      ].map((model) => ({
        normalized: 'характеристика лорда генри',
        volume: null,
        tier: null,
        model: {
          excludeReason: null,
          intent: null,
          worldEntityId: null,
          noPage: false,
          ...model,
        },
        gscHint: { target: 'analysis' as const, worldEntityId: null },
      })),
      ru,
    );
    expect(page).toMatchObject({ target: 'world_entity', worldEntityId: 'henry' });
    expect(noPage).toMatchObject({ target: 'world', noPage: true });
    expect(list).toMatchObject({ target: 'world', noPage: false });
    expect(analysis).toMatchObject({ target: 'world', noPage: true, intent: 'meaning' });
    expect(none).toMatchObject({ target: 'world', noPage: true });
  });

  it('a study marker counts for the hero of the title', () => {
    const own = ctx('en', {
      title: 'The Picture of Dorian Gray',
      author: 'Oscar Wilde',
      entities: [{ id: 'dorian', forms: ['Dorian Gray'] }],
    });
    for (const phrase of ['dorian gray characterization', 'dorian gray character study']) {
      expect(placeSeoPhrase(phrase, null, own)).toMatchObject({ worldEntityId: 'dorian' });
    }
  });

  it.each([
    'what do critics say about dorian gray',
    'what is the yellow book about in dorian gray',
    'how long does it take to read the picture of dorian gray',
    "what's the best edition of the book dorian gray",
    'what book influences dorian gray',
    'what does the yellow book symbolize in dorian gray',
    'the picture of dorian gray what do reviews say',
  ])('a question with a meta word is a question, not the description: «%s»', (phrase) => {
    expect(en(phrase)).toMatchObject({ target: 'main_faq', intent: 'question' });
  });

  it.each([
    ['what is dorian gray about', 'main_meta'],
    ['where to read the picture of dorian gray online', 'main_meta'],
    ['the picture of dorian gray book', 'main_meta'],
    ['what dorian gray', 'main_faq'],
    ["what's dorian gray about", 'main_meta'],
    ['what is the book dorian gray about', 'main_meta'],
  ])('«%s» goes to %s', (phrase, target) => {
    expect(en(phrase).target).toBe(target);
  });

  it('a title that starts with a question word is not a question', () => {
    const maisie = ctx('en', { title: 'What Maisie Knew', author: 'Henry James', entities: [] });
    expect(placeSeoPhrase('what maisie knew book', null, maisie).target).toBe('main_meta');
    expect(placeSeoPhrase('what maisie book', null, maisie).target).toBe('main_description');
    // Полное название вырезано — его вопросительное слово вопросу не мешает.
    const chto = ctx('ru', { title: 'Что делать?', author: 'Николай Чернышевский', entities: [] });
    expect(placeSeoPhrase('что за книга что делать', null, chto).target).toBe('main_faq');
    // Артикль названия — не помеха вопросу: с полным названием и без него.
    const retrato = ctx('pt', {
      title: 'O Retrato de Dorian Gray',
      author: 'Oscar Wilde',
      entities: [],
    });
    for (const phrase of [
      'o que é o livro o retrato de dorian gray',
      'o que é o livro retrato dorian gray',
    ]) {
      expect(placeSeoPhrase(normalizeSeoPhrase(phrase), null, retrato).target).toBe('main_faq');
    }
  });

  it.each([
    ['ru', 'какого жанра книга портрет', 'лорд генри характеристика'],
    ['es', 'qué libro es portrait', 'lord henry análisis del personaje'],
    ['fr', "qu'est ce que le livre portrait", 'lord henry analyse du personnage'],
    ['pt', 'o que é o livro portrait', 'lord henry análise do personagem'],
  ] as const)('%s: a question is FAQ, a character study is the world', (lang, question, study) => {
    const book = ctx(lang, {
      title: lang === 'ru' ? 'Портрет' : 'Portrait',
      author: 'X Y',
      entities: [],
    });
    expect(placeSeoPhrase(normalizeSeoPhrase(question), null, book).target).toBe('main_faq');
    expect(placeSeoPhrase(normalizeSeoPhrase(study), null, book)).toMatchObject({
      target: 'world',
      noPage: true,
    });
  });

  it('neither the model nor the GSC hint puts such a question into the description', () => {
    const verdict = (target: 'main_description' | 'analysis' | null) => ({
      excludeReason: null,
      target,
      intent: null,
      worldEntityId: null,
      noPage: false,
    });
    const row = { normalized: 'what book influences dorian gray', volume: null, tier: null };
    const hint = { target: 'main_description' as const, worldEntityId: null };
    const targets = distributeSeoCore(
      [
        { ...row, model: verdict('main_description') },
        { ...row, model: verdict('analysis') },
        { ...row, model: verdict(null), gscHint: hint },
        { ...row, gscHint: { target: 'summary' as const, worldEntityId: null } },
      ],
      dorian,
    ).map((p) => p.target);
    expect(targets).toEqual(['main_faq', 'analysis', 'main_faq', 'summary']);
  });
});

describe('F09-4: the GSC hint and the measured rule', () => {
  const c = ctx('ru', OBLOMOV);
  const verdict = (target: SeoTarget | null) => ({
    excludeReason: null,
    target: target as Exclude<SeoTarget, 'excluded' | 'main_meta'> | null,
    intent: null,
    worldEntityId: null,
    noPage: false,
  });
  const place = (row: Parameters<typeof distributeSeoCore>[0][number]) =>
    distributeSeoCore([row], c)[0];

  it('a rule-8 row without a model target takes the GSC hint', () => {
    const row = { normalized: 'обломов и ольга', volume: null, tier: null };
    expect(place({ ...row, gscHint: { target: 'summary', worldEntityId: null } })).toMatchObject({
      target: 'summary',
      intent: 'plot',
    });
    expect(
      place({
        ...row,
        model: verdict(null),
        gscHint: { target: 'world_entity', worldEntityId: 'stolz' },
      }),
    ).toMatchObject({ target: 'world_entity', worldEntityId: 'stolz' });
    expect(place(row).target).toBe('main_description');
  });

  it('the model target wins over the hint; rules 2-7 and exclusions are not overridden', () => {
    const hint = { target: 'summary' as const, worldEntityId: null };
    expect(
      place({
        normalized: 'обломов и ольга',
        volume: null,
        tier: null,
        model: verdict('analysis'),
        gscHint: hint,
      }).target,
    ).toBe('analysis');
    // правило 2: имя героя
    expect(place({ normalized: 'штольц', volume: null, tier: null, gscHint: hint }).target).toBe(
      'world_entity',
    );
    // правило 7: название — мета, подсказка главной не переводит в описание
    expect(place({ normalized: 'обломов', volume: null, tier: null, gscHint: hint }).target).toBe(
      'main_meta',
    );
    // пиратский маркер и исключение модели
    expect(
      place({ normalized: 'обломов скачать бесплатно', volume: null, tier: null, gscHint: hint })
        .target,
    ).toBe('excluded');
    expect(
      place({
        normalized: 'обломов и ольга',
        volume: null,
        tier: null,
        model: { ...verdict(null), excludeReason: 'offtopic' },
        gscHint: hint,
      }).target,
    ).toBe('excluded');
  });

  // Ревью круг 5: неизвестный раздел модели (`target: null`) не теряет её намерение — ни на месте
  // по правилам, ни на подсказке GSC.
  it('a verdict without a target keeps the model intent, with or without the GSC hint', () => {
    const row = { normalized: 'обломов и ольга', volume: null, tier: null };
    const quote = { ...verdict(null), intent: 'quote' as const };
    expect(place({ ...row, model: quote })).toMatchObject({
      target: 'main_description',
      intent: 'quote',
    });
    expect(
      place({ ...row, model: quote, gscHint: { target: 'summary', worldEntityId: null } }),
    ).toMatchObject({ target: 'summary', intent: 'quote' });
    expect(place({ ...row, model: verdict(null) }).intent).toBe(place(row).intent);
  });

  // Решение арбитра 26.12.2026, круг 4: признак цитатного ключа шага 3 анализа - `quoteLike` вне
  // названия и автора, на всех языках; раскладка по нему намерение не меняет.
  it.each<[Language, Book, string, string]>([
    ['en', GATSBY, 'the great gatsby quotes', 'the great gatsby aphorisms'],
    ['ru', OBLOMOV, 'обломов цитаты', 'обломов афоризмы'],
    ['es', SOLEDAD, 'cien años de soledad frases', 'cien años de soledad aforismos'],
    ['fr', ETRANGER, "l'étranger citations", "l'étranger aphorismes"],
    ['pt', CASMURRO, 'dom casmurro citações', 'dom casmurro aforismos'],
  ])('%s: isQuoteSeoPhrase sees quotes and aphorisms outside the title', (language, b, q, a) => {
    const c = ctx(language, b);
    expect(isQuoteSeoPhrase(normalizeSeoPhrase(q), c)).toBe(true);
    expect(isQuoteSeoPhrase(normalizeSeoPhrase(a), c)).toBe(true);
    expect(isQuoteSeoPhrase(normalizeSeoPhrase(b.title), c)).toBe(false);
    expect(isQuoteSeoPhrase(normalizeSeoPhrase(`${b.title} analysis`), c)).toBe(false);
  });

  // Решение арбитра `F09 | F09-12` В3: «высказывания» на пяти языках; точные формы там, где префикс
  // ловит глагол или другое значение («what is gatsby saying», «ha dicho», «ditado» - диктант).
  it.each<[Language, Book, string, readonly string[]]>([
    [
      'en',
      GATSBY,
      'the great gatsby sayings',
      ['what is gatsby saying', 'the great gatsby saying'],
    ],
    ['ru', OBLOMOV, 'обломов высказывания', ['обломов высказывает']],
    ['es', SOLEDAD, 'cien años de soledad dichos', ['que ha dicho cien años de soledad']],
    ['fr', ETRANGER, "l'étranger maximes", ["l'étranger maxi", "l'étranger maxime"]],
    ['pt', CASMURRO, 'dom casmurro ditados', ['dom casmurro ditado']],
  ])('%s: isQuoteSeoPhrase sees sayings, not the verb', (language, b, yes, nos) => {
    const c = ctx(language, b);
    expect(isQuoteSeoPhrase(normalizeSeoPhrase(yes), c)).toBe(true);
    for (const no of nos) expect(isQuoteSeoPhrase(normalizeSeoPhrase(no), c)).toBe(false);
  });

  // Раскладка `quoteLike` не читает: новые маркеры намерение не меняют (тело `LEGACY-522`, круг 5).
  it.each<[Language, Book, string, string]>([
    ['ru', OBLOMOV, 'обломов высказывания', 'обломов поговорки'],
    ['es', SOLEDAD, 'cien años de soledad dichos', 'cien años de soledad refranes'],
    ['fr', ETRANGER, "l'étranger maximes", "l'étranger proverbes"],
    ['pt', CASMURRO, 'dom casmurro ditados', 'dom casmurro provérbios'],
    ['en', GATSBY, 'the great gatsby sayings', 'the great gatsby proverbs'],
  ])('%s: new quoteLike markers do not change the placement', (language, b, marked, plain) => {
    const c = ctx(language, b);
    expect(seoRuleOf(marked, null, c)).toBe(seoRuleOf(plain, null, c));
    expect(placeSeoPhrase(marked, null, c)).toEqual(placeSeoPhrase(plain, null, c));
  });

  it('quoteLike does not change the placement: aphorisms without a quote marker stay as before', () => {
    const ru = ctx('ru', OBLOMOV);
    expect(seoRuleOf('обломов афоризмы', null, ru)).toBe(seoRuleOf('обломов поговорки', null, ru));
  });

  // «в чем» в начале вопроса не мешает правилу «отзывы» и «книга» (книги-вопросы - правило 8).
  it.each(['обломов в чем суть отзывы', 'обломов в чем суть книга'])(
    'seoRuleOf: «%s» stays an open question for the model',
    (phrase) => {
      expect(seoRuleOf(phrase, null, ctx('ru', OBLOMOV))).toBe('fallback');
    },
  );

  // Решение арбитра 26.12.2026, круг 3: «<t> в чем конфликт» - открытый вопрос правила 8, а не
  // запертый FAQ правила 6: раздел называет модель, как до калибровки.
  it('seoRuleOf: «в чем» opens a question for the model, not a locked FAQ', () => {
    const ru = ctx('ru', OBLOMOV);
    for (const phrase of ['обломов в чем конфликт', 'обломов в чем суть']) {
      expect(seoRuleOf(phrase, null, ru)).toBe('fallback');
      expect(placeSeoPhrase(phrase, null, ru)).toMatchObject({
        target: 'main_faq',
        intent: 'question',
      });
    }
    expect(seoRuleOf('обломов в чем смысл', null, ru)).toBe('analysis');
  });

  it('seoRuleOf: measured low is rule 6 (FAQ), estimated low stays rule 8', () => {
    expect(seoRuleOf('обломов и ольга', 'low', c, true)).toBe('faq');
    expect(seoRuleOf('обломов и ольга', 'low', c)).toBe('fallback');
  });
});

// Решение `F09 | F09-5 круг 7`: слова вне названия и автора для покрытия — те же, что `rest` раскладки.
describe('restIndices (F09-5, круг 7)', () => {
  const words = (phrase: string) => phrase.split(' ');
  it.each([
    ['the plot against america summary', 'the plot against america', 'philip roth', [4]],
    ['иван обломов гончаров', 'обломов', 'иван гончаров', []],
    ['обломов гончаров анализ', 'обломов', 'иван гончаров', [1, 2]],
    ['сердце тьмы джозеф конрад смысл', 'сердце тьмы', 'джозеф конрад', [4]],
    ['heart of darkness summary', 'сердце тьмы', 'джозеф конрад', [0, 1, 2, 3]],
  ] as Array<[string, string, string, number[]]>)(
    '«%s» of «%s» by «%s» → %j',
    (phrase, title, author, rest) => {
      expect(restIndices(words(phrase), { title, author })).toEqual(rest);
    },
  );

  it('the longest matched title wins, an alternative one too', () => {
    const book = { title: 'гамлет', altTitles: ['гамлет принц датский'], author: 'шекспир' };
    expect(restIndices(words('гамлет принц датский анализ'), book)).toEqual([3]);
  });
});
