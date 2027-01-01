import { Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { EMPTY_BOOK_ANALYSIS } from '../../book-analysis/book-analysis-data';
import type { StageCallEstimator } from '../../llm/llm.service';
import { LlmChatMessage } from '../../llm/openrouter.client';
import { batchKeyOf } from '../../llm/openrouter-batch';
import { reversedKeys } from '../../../common/testing/reversed-keys';
import {
  asSecondary,
  keywordBlock,
  seoKeywordRule,
  SeoPromptKeywords,
} from '../../seo-core/prompt-keywords';
import { FENCE_RULE } from '../fenced-data';
import { ANALYSIS_TARGETS, EMPTY_DRAFT, emptyAnalysisData, StepDraft } from './analysis-write.data';
import { pageKeyBlocks } from './analysis-write.fields';
import { ANALYSIS_REVIEW_STAGE } from './analysis-write.constants';
import {
  ANALYSIS_KEY_PLACES,
  meaningKeys,
  QUOTE_PRIMARY_RULE,
  QUOTES_KEY_PLACES,
  StepRedo,
  StepRegen,
} from './analysis-write.prompts';
import {
  AnalysisEstimators,
  analysisPipelineUsd,
  bookFor,
  StepContext,
  stepInput,
} from './analysis-write.steps';

/**
 * Снимок запросов автора шагов анализа без SEO-ключей (`F09-5`): хеши сняты на коде до ключей,
 * запрос без ключей обязан остаться прежним байт в байт - и шаги 1-5, и перегенерация блока, и
 * переделка.
 */

const context = (): StepContext => withPage(baseContext());

const baseContext = (): Omit<StepContext, 'keyPage'> => ({
  language: 'en',
  dossier: {
    characters: [{ name: 'Ann' }],
    chapters: [
      { number: 1, title: 'C1', summary: 'Ann leaves home.' },
      { number: 2, title: 'C2', summary: 'Ann comes back.' },
    ],
  },
  glossary: null,
  bookTitle: 'Book',
  author: 'Ann Author',
  stored: {
    ...EMPTY_BOOK_ANALYSIS,
    themes: [{ key: 'home', title: 'Home', interpretation: 'Home as a question.' }],
    characters: [{ key: 'ann', name: 'Ann', role: 'main', description: 'Ann wants to go.' }],
  },
  merged: {
    characters: [{ key: 'ann', name: 'Ann', role: 'main', quote: { text: 'Line 1.', chapter: 1 } }],
    keyQuotes: [{ text: 'Line 2.', chapter: 2, interpretation: 'The return.' }],
    mainIdea: 'A book about home.',
  },
  chapters: [
    { number: 1, title: 'C1', content: '<p>Line 1.</p>' },
    { number: 2, title: 'C2', content: '<p>Line 2.</p>' },
  ],
  otherKeys: 'theme road - Road',
  originalLanguage: 'ru',
});

/** Страница ключей хода без пунктов тем же правилом, что у хода (`pageKeyBlocks`). */
const pageOf = (ctx: Pick<StepContext, 'merged' | 'stored'>): StepContext['keyPage'] =>
  pageKeyBlocks({ ...emptyAnalysisData({}, {}), merged: ctx.merged }, ctx.stored);
const withPage = (ctx: Omit<StepContext, 'keyPage'>): StepContext => ({
  ...ctx,
  keyPage: pageOf(ctx),
});

const redoOf = (blocks: StepDraft['blocks']): StepRedo => ({
  previous: { ...EMPTY_DRAFT, blocks },
  remarks: [{ code: 'GENERIC', where: 'mainIdea', note: 'Say what is special.', by: 'model' }],
});

const REGEN_THEMES: StepRegen = {
  target: 'themes',
  current: [{ key: 'home', title: 'Home' }],
  remark: 'Deeper.',
};
const REGEN_CONTEXT: StepRegen = { target: 'context', current: 'Old context.', remark: null };

/** Хеш запроса автора: sha256 от `JSON.stringify(messages)`. */
function authorHash(
  step: 1 | 2 | 3 | 4 | 5,
  ctx: StepContext,
  regen: StepRegen | null = null,
  redo: StepRedo | null = null,
): string {
  const input = stepInput(step, ctx, bookFor(step, ctx), new Map(), regen);
  const messages: LlmChatMessage[] = input.author(redo).messages;
  return createHash('sha256').update(JSON.stringify(messages)).digest('hex');
}

/**
 * Представительные запросы и их хеши на коде до `F09-5`. Шаги 3 и 4 сняты заново на правилах
 * подачи `F09-9` п.7a (темы «как ищут», герои и связь темы, ошибки понимания - главный вклад;
 * решение `F09 | F09-9 п.7a` C, урок L-022); прежние: step 3 f8e03e74…, step 4 c1607499…,
 * regen themes cab5a551…, redo of a regen be3f24c8….
 */
const CASES: Array<[name: string, hash: () => string, expected: string]> = [
  [
    'step 1',
    () => authorHash(1, context()),
    '1d7411e2553f4a58affcab7e2a9666b93a2d4e9206135a640fd7787363efd346',
  ],
  [
    'step 2',
    () => authorHash(2, context()),
    '04f1667653d50ec799a0ec0533a7016c46611361afea7a858a52e553f240136a',
  ],
  [
    'step 3',
    () => authorHash(3, context()),
    '47b2e4620a21ddc91dd2dbdb56acd354a809d5074176485bf356b232549d4302',
  ],
  [
    'step 4 (chapter summaries)',
    () => authorHash(4, context()),
    '8efc7a63ef102469e9806fe25c93a412ceb5bcfcc76ea2bcb7627c8d47acaf6e',
  ],
  [
    'step 5 (external)',
    () => authorHash(5, context()),
    'bbe18151fe21664b859613ed756263b201c28b487bbdd6de7b6a3274ba36b551',
  ],
  [
    'regen of themes, step 3',
    () => authorHash(3, context(), REGEN_THEMES),
    // Пересъёмка `T251`: CHARACTERS перегенерации - сохранённые герои (здесь с описанием), не итог хода.
    '5748bfdf7e5dc4a68058b27b21249c5a268df473daab2234eb23ad74e2ea8af4',
  ],
  [
    'regen of context, step 5',
    () => authorHash(5, context(), REGEN_CONTEXT),
    '32e4512f30bb54ba51e6eeaad91595ff6930c46864d67479191ac17877dc84e3',
  ],
  [
    'redo of step 2',
    () => authorHash(2, context(), null, redoOf({ keyQuotes: [{ text: 'Line 2.' }] })),
    'e824b59d8f1bc2d765407b63d031617dc8e028518bd61b856066cca8f30d988c',
  ],
  [
    'redo of step 5',
    () => authorHash(5, context(), null, redoOf({ context: 'An epoch.' })),
    // Пересъёмка `T247`: PREVIOUS_ANSWER шага 5 - ключи по алфавиту (`stableJson`), прочее прежнее.
    '2bb0eae4e7c74c92d18a1688d68f74145920566cc0961c9771825d5747f9324b',
  ],
  [
    'redo of a regen, step 3',
    () => authorHash(3, context(), REGEN_THEMES, redoOf({ themes: [] })),
    // Пересъёмка `T251`: как у перегенерации тем выше.
    '2b76a04a359547eb2b7fbb85fa010b8767942ca630173ec5fdc8b3a42d0b8fc7',
  ],
];

describe('author requests without SEO keywords stay byte for byte (F09-5)', () => {
  it.each(CASES)('%s', (_name, hash, expected) => {
    expect(hash()).toBe(expected);
  });
});

const SEO: SeoPromptKeywords = {
  primary: ['book analysis', 'book meaning'],
  secondary: ['book themes'],
};
const withSeo = (over: Partial<StepContext> = {}): StepContext => {
  const ctx = { ...context(), seo: SEO, ...over };
  return { ...ctx, keyPage: over.keyPage ?? pageOf(ctx) };
};
const author = (
  step: 1 | 2 | 3 | 4 | 5,
  ctx: StepContext,
  regen: StepRegen | null = null,
  redo: StepRedo | null = null,
) => stepInput(step, ctx, bookFor(step, ctx), new Map(), regen).author(redo).messages;
/** Ведущая фраза пользовательского сообщения - до первого блока. */
const leadOf = (messages: LlmChatMessage[]) => messages[1].content.split('\n\n<<<', 1)[0];

describe('SEO keywords in the author requests of the analysis (F09-5)', () => {
  // Шаг цитат (2) получает PRIMARY «по месту»: без «главный в заголовке или первом абзаце», с правилом
  // цитатного главного (круг 2 `F09-9` п.7a, решение арбитра 26.12.2026); шаги 1 и 4 - как прежде.
  it.each([
    [1, asSecondary(SEO), false, false],
    [2, SEO, false, true],
    [3, SEO, true, false],
    [4, asSecondary(SEO), false, false],
  ] as const)(
    'step %i: the SEO_KEYWORDS block and the rule right before the fence rule (top PRIMARY only at step 3, D7)',
    (step, keys, top, quotes) => {
      const [system, user] = author(step, withSeo());
      expect(user.content).toContain(`<<<SEO_KEYWORDS\n${keywordBlock(keys)[1]}\nSEO_KEYWORDS>>>`);
      expect(user.content.includes('PRIMARY:')).toBe(top || quotes);
      // Пустая строка после правил качества, сразу перед правилом ограды; за ним - только форма
      // ответа (`withAnswerForm`).
      // За правилом ключей - карта мест ключа на странице анализа (`F09-9` п.7a).
      const keyRule = seoKeywordRule('SEO_KEYWORDS', top || quotes, false, quotes);
      // Шаг цитат - карта без запасного правила «→ mainIdea» и с цитатным главным (решение арбитра
      // 26.12.2026 после круга 2).
      const places = quotes ? QUOTES_KEY_PLACES : ANALYSIS_KEY_PLACES;
      const rule = `${keyRule} ${places}`;
      expect(system.content).toContain(`.\n\n${rule}\n\n${FENCE_RULE}\n\n`);
      expect(system.content.includes('PRIMARY keyword in the title')).toBe(top);
      expect(system.content.split(FENCE_RULE)[1]).not.toContain('Search keywords:');
      // Правило ключей - после правил качества.
      expect(system.content.indexOf('Every interpretive text passes the quality bar')).toBeLessThan(
        system.content.indexOf('Search keywords:'),
      );
    },
  );

  // Круг 2 `F09-9` п.7a (решение арбитра 26.12.2026): цитатный главный не пропускается и пишется всеми
  // словами; фразы ядра - только в ограде блока, системное сообщение их не повторяет (code-review).
  it('the quotes step and the regen of keyQuotes get PRIMARY by place; other steps and the regen of style do not', () => {
    expect(QUOTE_PRIMARY_RULE).toContain('about quotations, sayings or aphorisms is never skipped');
    expect(QUOTE_PRIMARY_RULE).toContain('with all its words');
    const placed = seoKeywordRule('SEO_KEYWORDS', true, false, true);
    expect(placed).toContain('where the rule on keyword places below puts it');
    expect(placed).not.toContain('in the title or the first paragraph');
    for (const regen of [null, { target: 'keyQuotes' as const, current: [], remark: null }]) {
      const [system, user] = author(2, withSeo(), regen);
      expect(system.content).toContain(QUOTE_PRIMARY_RULE);
      expect(system.content).toContain(placed);
      expect(user.content).toContain('<<<SEO_KEYWORDS\nPRIMARY:');
      // Фразы ядра в системное сообщение не копируются.
      for (const phrase of SEO.primary) expect(system.content).not.toContain(phrase);
    }
    // Запасное правило «главный → mainIdea или тема» шагу цитат не даётся: этих блоков у него нет.
    const fallback = 'A PRIMARY keyword is never skipped: when its place';
    expect(ANALYSIS_KEY_PLACES).toContain(fallback);
    expect(QUOTES_KEY_PLACES).not.toContain(fallback);
    expect(author(2, withSeo())[0].content).not.toContain(fallback);
    // Цитатный главный ставит шаг цитат: шагу 3 и regen «Главной мысли» он дополнительный, правила
    // главного его не касаются (решение арбитра 26.12.2026, круг 3); шагу цитат - главный.
    const quoteSeo = { primary: ['book analysis', 'book quotes'], secondary: ['book themes'] };
    const withQuotes = (interpretation: string, over: Partial<StepContext> = {}) =>
      withSeo({
        seo: quoteSeo,
        merged: {
          ...context().merged,
          keyQuotes: [{ text: 'Line 2.', chapter: 2, interpretation }],
        },
        ...over,
      });
    // Главный о цитатах уже в толковании ключевой цитаты, которую видит шаг 3, - дополнительный.
    const quoted = withQuotes('These Book quotes show the return.');
    const meaningBlock = keywordBlock({
      primary: ['book analysis'],
      secondary: ['book quotes', 'book themes'],
    })[1];
    for (const regen of [null, { target: 'mainIdea' as const, current: 'Old.', remark: null }]) {
      expect(author(3, quoted, regen)[1].content).toContain(
        `<<<SEO_KEYWORDS\n${meaningBlock}\nSEO_KEYWORDS>>>`,
      );
    }
    expect(author(2, quoted)[1].content).toContain('PRIMARY:\n- book analysis\n- book quotes\n');
    // Решение арбитра 26.12.2026, круг 4: в цитатах его нет (цитата выброшена, книга из пересказов,
    // цитат нет) - главный шага 3 с запасным правилом, как прежде.
    const fullBlock = keywordBlock(quoteSeo)[1];
    for (const missing of [
      withQuotes('The return.'),
      withQuotes('', { merged: { ...context().merged, keyQuotes: [] } }),
    ]) {
      expect(author(3, missing)[1].content).toContain(
        `<<<SEO_KEYWORDS\n${fullBlock}\nSEO_KEYWORDS>>>`,
      );
      expect(author(3, missing)[0].content).toContain('A PRIMARY keyword is never skipped');
    }
    // Решение арбитра 26.12.2026, круг 5: «найден в цитатах» - по видимому тексту страницы
    // (`analysisPage`), а не по разметке: ключ только в атрибуте тега - главный шага 3.
    const hidden = withQuotes('<span title="Book quotes">The return.</span>');
    expect(author(3, hidden)[1].content).toContain(
      `<<<SEO_KEYWORDS\n${fullBlock}\nSEO_KEYWORDS>>>`,
    );
    // Афоризмы и высказывания - тот же цитатный ключ (`quoteLike`), ru «… афоризмы».
    const ru = {
      language: 'ru' as const,
      bookTitle: 'Портрет Дориана Грея',
      author: 'Оскар Уайльд',
      alternativeTitles: null,
    };
    const aphorisms = { primary: ['портрет дориана грея афоризмы'], secondary: [] };
    expect(
      meaningKeys(aphorisms, {
        ...ru,
        keyQuoteTexts: ['Афоризмы «Портрета Дориана Грея» о красоте.'],
      }),
    ).toEqual({ primary: [], secondary: ['портрет дориана грея афоризмы'] });
    expect(meaningKeys(aphorisms, { ...ru, keyQuoteTexts: ['О красоте.'] })).toEqual(aphorisms);
    // Признак - маркер вне названий: «quotes» в названии или альтернативном названии ключ цитатным
    // не делает (`seoRuleNames`).
    const text = { keyQuoteTexts: ['Book Quotes about the return.'] };
    for (const book of [
      { language: 'en' as const, bookTitle: 'Book Quotes', author: 'A', ...text },
      {
        language: 'en' as const,
        bookTitle: 'Book',
        author: 'A',
        alternativeTitles: ['Book Quotes'],
        ...text,
      },
    ]) {
      expect(meaningKeys({ primary: ['book quotes'], secondary: [] }, book).primary).toEqual([
        'book quotes',
      ]);
    }
    const style = author(2, withSeo(), { target: 'style', current: 'Old.', remark: null });
    expect(style[0].content).not.toContain(QUOTE_PRIMARY_RULE);
    expect(style[1].content).not.toContain('PRIMARY:');
    for (const step of [1, 3, 4] as const) {
      expect(author(step, withSeo())[0].content).not.toContain(QUOTE_PRIMARY_RULE);
    }
  });

  it('regen and redo get the keywords too, the previous answer stays its own block', () => {
    const regen = author(1, withSeo(), { target: 'characters', current: [], remark: null });
    expect(regen[1].content).toContain('<<<SEO_KEYWORDS\nSECONDARY:');
    expect(regen[1].content).not.toContain('PRIMARY:');
    expect(regen[0].content).toContain(seoKeywordRule('SEO_KEYWORDS', false));
    // Redo шага цитат - с PRIMARY «по месту», как сам шаг (круг 2 `F09-9` п.7a).
    const redo = author(2, withSeo(), null, redoOf({ keyQuotes: [{ text: 'Line 2.' }] }));
    expect(redo[1].content).toContain('<<<SEO_KEYWORDS\nPRIMARY:');
    expect(redo[0].content).toContain(QUOTE_PRIMARY_RULE);
    expect(redo[1].content).toContain('Your previous answer is in the PREVIOUS_ANSWER block;');
    expect(redo[1].content).toContain('the REMARKS block lists the defects');
  });

  it('the regen of mainIdea and the redo of step 3 keep PRIMARY (D7)', () => {
    const regen = author(3, withSeo(), { target: 'mainIdea', current: 'Old.', remark: null });
    expect(regen[1].content).toContain(`<<<SEO_KEYWORDS\n${keywordBlock(SEO)[1]}\nSEO_KEYWORDS>>>`);
    expect(regen[0].content).toContain(seoKeywordRule('SEO_KEYWORDS'));
    const redo = author(3, withSeo(), null, redoOf({ themes: [] }));
    expect(redo[1].content).toContain('<<<SEO_KEYWORDS\nPRIMARY:');
    expect(redo[0].content).toContain(seoKeywordRule('SEO_KEYWORDS'));
  });

  // `LEGACY-522`, решение арбитра `F09 | F09-12` В1: переделка шага 3 и regen «Главной мысли» несут
  // главные, которые уже стоят в прошлом ответе, с требованием оставить их на месте; без слов о вставке.
  it('the redo of step 3 keeps the main keys its previous answer already has (KEPT_KEYS)', () => {
    const keep = 'stand in your previous answer: keep each of them where it stands';
    const found = redoOf({ mainIdea: 'Book analysis shows a book about home.', themes: [] });
    for (const regen of [null, { target: 'mainIdea' as const, current: 'Old.', remark: null }]) {
      const [system, user] = author(3, withSeo(), regen, found);
      expect(user.content).toContain('<<<KEPT_KEYS\nbook analysis\nKEPT_KEYS>>>');
      expect(user.content).toContain(`The search phrases in the KEPT_KEYS block ${keep}`);
      // Не найденный в прошлом ответе главный в ограду не идёт: его место - блок ключей.
      expect(user.content.split('<<<KEPT_KEYS')[1]).not.toContain('book meaning');
      expect(`${system.content}${user.content}`).not.toMatch(/\b(insert|add) (it|them|the key)/i);
    }
    // Прошлый ответ без главных, первая попытка, шаг без главных (regen другого блока) - ограды нет.
    for (const messages of [
      author(3, withSeo(), null, redoOf({ mainIdea: 'A story about home.' })),
      author(3, withSeo()),
      author(3, withSeo(), REGEN_THEMES, found),
      author(3, context(), null, found),
    ]) {
      expect(messages[1].content).not.toContain('KEPT_KEYS');
    }
  });

  // Решение арбитра `F09 | F09-12 круг 1` Q1: «стоит в цитатах» для шага 3 и regen «Главной мысли» - цитаты
  // страницы сверки (`keyPage`), а не `merged`: отклонённые «Key quotes» ключ не понижают.
  // То же у стиля (решение арбитра `F09 | F09-12 круг 2` K3): отклонённый «Style» ключ не понижает.
  it('step 3 and the main idea regen look for the quote key in the page quotes, not in merged', () => {
    const quoteSeo = { primary: ['book analysis', 'book quotes'], secondary: [] };
    const meaningBlock = keywordBlock({
      primary: ['book analysis'],
      secondary: ['book quotes'],
    })[1];
    const fullBlock = keywordBlock(quoteSeo)[1];
    const carrying = [
      { text: 'Line 2.', chapter: 2, interpretation: 'These Book quotes show the return.' },
    ];
    const discarded = withSeo({
      seo: quoteSeo,
      merged: { ...context().merged, keyQuotes: carrying },
      keyPage: { keyQuotes: [], style: [] },
    });
    const onPage = withSeo({
      seo: quoteSeo,
      merged: { mainIdea: 'Old.' },
      keyPage: { keyQuotes: carrying, style: [] },
    });
    const styleDevice = {
      device: 'Book quotes as a frame',
      explanation: 'Frames the return.',
      example: { text: 'Line 2.', chapter: 2 },
    };
    const styleGone = withSeo({
      seo: quoteSeo,
      merged: { mainIdea: 'Old.', style: [styleDevice] },
      keyPage: { keyQuotes: [], style: [] },
    });
    const styleOn = withSeo({
      seo: quoteSeo,
      merged: { mainIdea: 'Old.' },
      keyPage: { keyQuotes: [], style: [styleDevice] },
    });
    for (const regen of [null, { target: 'mainIdea' as const, current: 'Old.', remark: null }]) {
      expect(author(3, discarded, regen)[1].content).toContain(
        `<<<SEO_KEYWORDS\n${fullBlock}\nSEO_KEYWORDS>>>`,
      );
      expect(author(3, onPage, regen)[1].content).toContain(
        `<<<SEO_KEYWORDS\n${meaningBlock}\nSEO_KEYWORDS>>>`,
      );
      expect(author(3, styleGone, regen)[1].content).toContain(
        `<<<SEO_KEYWORDS\n${fullBlock}\nSEO_KEYWORDS>>>`,
      );
      expect(author(3, styleOn, regen)[1].content).toContain(
        `<<<SEO_KEYWORDS\n${meaningBlock}\nSEO_KEYWORDS>>>`,
      );
    }
  });

  // Ревью круга 1 (code-review): ограда regen «Главной мысли» - только по её блоку прошлого ответа.
  it('the redo of the main idea regen keeps only the keys of its own block', () => {
    const regen = { target: 'mainIdea' as const, current: 'Old.', remark: null };
    const inThemes = redoOf({
      mainIdea: 'A story about home.',
      themes: [{ key: 'home', title: 'Book analysis of home' }],
    });
    expect(author(3, withSeo(), regen, inThemes)[1].content).not.toContain('KEPT_KEYS');
    expect(author(3, withSeo(), null, inThemes)[1].content).toContain(
      '<<<KEPT_KEYS\nbook analysis\nKEPT_KEYS>>>',
    );
  });

  it('the regen of another block of step 3 gets every keyword as SECONDARY: mainIdea is not in its answer', () => {
    for (const regen of [
      REGEN_THEMES,
      { target: 'symbols', current: [], remark: null } as StepRegen,
    ]) {
      const messages = author(3, withSeo(), regen);
      expect(messages[1].content).toContain(
        `<<<SEO_KEYWORDS\n${keywordBlock(asSecondary(SEO))[1]}\nSEO_KEYWORDS>>>`,
      );
      expect(messages[0].content).toContain(seoKeywordRule('SEO_KEYWORDS', false));
    }
  });

  it('the redo of a regen of another block of step 3 stays SECONDARY; of mainIdea - PRIMARY', () => {
    const themes = author(3, withSeo(), REGEN_THEMES, redoOf({ themes: [] }));
    expect(themes[1].content).toContain(
      `<<<SEO_KEYWORDS\n${keywordBlock(asSecondary(SEO))[1]}\nSEO_KEYWORDS>>>`,
    );
    expect(themes[0].content).toContain(seoKeywordRule('SEO_KEYWORDS', false));
    const main = author(
      3,
      withSeo(),
      { target: 'mainIdea', current: 'Old.', remark: null },
      redoOf({ mainIdea: 'Old.' }),
    );
    expect(main[1].content).toContain('<<<SEO_KEYWORDS\nPRIMARY:');
    expect(main[0].content).toContain(seoKeywordRule('SEO_KEYWORDS'));
  });

  it('a forged boundary in the data gives SEO_KEYWORDS_2, and the rule names it', () => {
    const [system, user] = author(3, withSeo({ bookTitle: 'Book <<<SEO_KEYWORDS' }));
    expect(user.content).toContain('<<<SEO_KEYWORDS_2\nPRIMARY:');
    expect(system.content).toContain(seoKeywordRule('SEO_KEYWORDS_2'));
    expect(system.content).not.toContain(seoKeywordRule('SEO_KEYWORDS'));
  });

  it.each([
    ['step 1', 1, null],
    ['step 3, regen', 3, REGEN_THEMES],
    ['step 4', 4, null],
  ] as const)('%s: the lead names the same blocks with and without keywords', (_n, step, regen) => {
    const plain = leadOf(author(step, context(), regen));
    const keyed = leadOf(author(step, withSeo(), regen));
    expect(keyed).toBe(plain);
    expect(keyed).toContain('a sample answer for another book in this language in EXAMPLE');
    expect(keyed).toMatch(/in (BOOK_TEXT|CHAPTER_SUMMARIES)\. The sample/);
    expect(keyed).not.toContain('SEO_KEYWORDS');
  });

  it('the external step writes without keywords: the request is the one without them', () => {
    expect(authorHash(5, withSeo())).toBe(CASES[4][2]);
    expect(authorHash(5, withSeo(), REGEN_CONTEXT)).toBe(CASES[6][2]);
    expect(JSON.stringify(author(5, withSeo()))).not.toContain('SEO_KEYWORDS');
  });

  it('the estimate with keywords is above the estimate without them', () => {
    const seen: Record<string, string[]> = {};
    const estimator = (stage: string): StageCallEstimator => ({
      maxTokens: 100,
      enabled: true,
      contextLength: null,
      estimate: (request, extra = 0) => {
        (seen[stage] ??= []).push(JSON.stringify(request.messages));
        return new Prisma.Decimal(JSON.stringify(request.messages).length + extra);
      },
    });
    const calls: AnalysisEstimators = {
      cast: estimator('cast'),
      quotes: estimator('quotes'),
      meaning: estimator('meaning'),
      reader: estimator('reader'),
      external: estimator('external'),
      review: estimator('review'),
    };
    const plain = analysisPipelineUsd(calls, context(), 0);
    expect(Object.values(seen).flat().join('')).not.toContain('SEO_KEYWORDS');
    for (const key of Object.keys(seen)) delete seen[key];
    const keyed = analysisPipelineUsd(calls, withSeo(), 0);
    expect(keyed.greaterThan(plain)).toBe(true);
    // Круг 4 (tests): блок ключей - в оценке каждого шага автора 1-4 (D7: главные - у шага 3 и, с круга 2
    // `F09-9` п.7a, «по месту» у шага цитат), у внешнего шага и проверяющей его нет.
    const keyedIn = (name: string) => (seen[name] ?? []).some((m) => m.includes('SEO_KEYWORDS'));
    expect(['cast', 'quotes', 'meaning', 'reader'].filter(keyedIn)).toEqual([
      'cast',
      'quotes',
      'meaning',
      'reader',
    ]);
    expect(keyedIn('external')).toBe(false);
    expect(keyedIn('review')).toBe(false);
    expect(
      Object.values(seen)
        .flat()
        .filter((m) => m.includes('PRIMARY:')),
    ).toHaveLength(
      [...(seen.meaning ?? []), ...(seen.quotes ?? [])].filter((m) => m.includes('SEO_KEYWORDS'))
        .length,
    );
    expect((seen.meaning ?? []).some((m) => m.includes('PRIMARY:'))).toBe(true);
    expect((seen.quotes ?? []).some((m) => m.includes('PRIMARY:'))).toBe(true);
    expect((seen.cast ?? []).some((m) => m.includes('PRIMARY:'))).toBe(false);
    expect((seen.reader ?? []).some((m) => m.includes('PRIMARY:'))).toBe(false);
  });

  it('the map of keyword places stands only with keywords and never at the external step', () => {
    // Шаг цитат - своя карта без запасного правила (решение арбитра 26.12.2026 после круга 2).
    for (const step of [1, 2, 3, 4] as const) {
      const places = step === 2 ? QUOTES_KEY_PLACES : ANALYSIS_KEY_PLACES;
      expect(author(step, withSeo())[0].content).toContain(places);
      expect(author(step, context())[0].content).not.toContain(places);
    }
    expect(JSON.stringify(author(5, withSeo()))).not.toContain(ANALYSIS_KEY_PLACES);
    expect(JSON.stringify(author(5, withSeo()))).not.toContain(QUOTES_KEY_PLACES);
  });

  it('the map never puts a keyword into a quotation and caps what falls to mainIdea', () => {
    expect(ANALYSIS_KEY_PLACES).toContain(
      'a query about quotations - into the interpretation of a key quotation (the quotation ' +
        'itself is never changed)',
    );
    expect(ANALYSIS_KEY_PLACES).toContain('mainIdea takes at most two keywords, PRIMARY first.');
    expect(ANALYSIS_KEY_PLACES).not.toContain('into the key quotations');
  });

  it('a PRIMARY keyword is never skipped: without its block in the answer it goes to mainIdea or a theme (arbiter 7a round 3, б)', () => {
    expect(ANALYSIS_KEY_PLACES).toContain(
      'A PRIMARY keyword is never skipped: when its place is a block of another step or a block ' +
        'this answer does not have, or mainIdea is full, it goes into mainIdea or into the title ' +
        'and the first sentence of the interpretation of the theme or symbol it fits best.',
    );
    expect(ANALYSIS_KEY_PLACES).toContain(
      'A SECONDARY keyword whose place is not in this answer is not forced into it: use it only ' +
        'where it fits the meaning, otherwise skip it.',
    );
    // Пропуск разрешён только дополнительному.
    expect(ANALYSIS_KEY_PLACES.match(/skip/g)).toHaveLength(2);
    // Шаг 3 с ключами получает и правило главных, и карту - без ключей ни того ни другого.
    const step3 = author(3, withSeo())[0].content;
    expect(step3).toContain(`${seoKeywordRule('SEO_KEYWORDS')} ${ANALYSIS_KEY_PLACES}`);
  });

  it('every block the map names by its field is a block of the analysis', () => {
    for (const field of ['titleMeaning', 'endingMeaning', 'faq', 'mainIdea']) {
      expect(ANALYSIS_KEY_PLACES).toContain(`into ${field === 'faq' ? 'a faq question' : field}`);
      expect(ANALYSIS_TARGETS).toContain(field);
    }
    // Слово в карте, похожее на имя поля, - только из списка блоков анализа.
    const camel = ANALYSIS_KEY_PLACES.match(/\b[a-z]+[A-Z][A-Za-z]*\b/g) ?? [];
    expect(camel.length).toBeGreaterThan(0);
    for (const word of camel) expect(ANALYSIS_TARGETS).toContain(word);
  });
});

/** Подача из промпта владельца в правилах шагов 3 и 4 (`F09-9` п.7a; решение `F09 | F09-9 п.7a` E). */
describe('analysis prompts: the delivery rules of the owner (F09-9 7a)', () => {
  it('step 3: a theme is titled the way readers search for it and names its characters and links', () => {
    const system = author(3, context())[0].content;
    expect(system).toContain(
      'the theme the way readers of this language name it and search for it',
    );
    expect(system).toContain('(name these characters)');
    expect(system).toContain('its link with another theme when there is one');
  });

  it('step 4: misreadings are the main contribution; a detail from adaptations without naming any', () => {
    const system = author(4, context())[0].content;
    expect(system).toContain('This block is the main contribution of the page');
    expect(system).toContain(
      'a detail known from retellings or adaptations that the text does not have (without naming any adaptation:',
    );
    // Правило 3 главных правил не ослаблено.
    expect(system).toContain('No dates, biography, prototypes, adaptations, critics or links.');
    expect(system).toContain('this is not a fact about an adaptation');
  });

  // Хвост D (решение арбитра `F09 | F09-11`): тема вне центрального вопроса - GENERIC, только шаг 3.
  it('the reviewer of step 3 marks a theme off the central question of mainIdea as GENERIC; other steps do not', () => {
    const rule =
      ' A theme that does not add up to a facet of the answer to the central question of the ' +
      'book stated in mainIdea is GENERIC too; where: the path of the theme (themes.<key>).';
    const reviewOf = (step: 1 | 2 | 3 | 4 | 5, regen: StepRegen | null = null) => {
      const c = context();
      return stepInput(step, c, bookFor(step, c), new Map(), regen).review(EMPTY_DRAFT).messages[0]
        .content;
    };
    expect(reviewOf(3)).toContain(
      '\n- GENERIC: the text is true for any book (replace the title - nothing changes).' + rule,
    );
    expect(reviewOf(3, REGEN_THEMES)).toContain(rule);
    // Перегенерация другого блока шага 3: тем в ответе нет (решение арбитра `F09 | F09-11`, перегенерация).
    for (const target of ['mainIdea', 'symbols'] as const) {
      const regen: StepRegen = { target, current: 'Old.', remark: null };
      expect(reviewOf(3, regen)).toContain(`Only the block "${target}" was rewritten`);
      expect(reviewOf(3, regen)).not.toContain('central question of the book stated in mainIdea');
    }
    for (const step of [1, 2, 4, 5] as const) {
      expect(reviewOf(step)).toContain('\n- GENERIC: the text is true for any book');
      expect(reviewOf(step)).not.toContain('central question of the book stated in mainIdea');
    }
  });

  it('the reviewer of step 4 does not raise NOT_IN_TEXT on the myth of a misreading; steps 1-3 have no myth', () => {
    for (const step of [1, 2, 3] as const) {
      const c = context();
      const other = stepInput(step, c, bookFor(step, c), new Map(), null).review(EMPTY_DRAFT)
        .messages[0].content;
      expect(other).toContain('is NOT_IN_TEXT.');
      expect(other).not.toContain('The myth of a misreading');
    }
    const ctx = context();
    const review = stepInput(4, ctx, bookFor(4, ctx), new Map(), null).review(EMPTY_DRAFT)
      .messages[0].content;
    expect(review).toContain(
      'The myth of a misreading may state a detail the text does not have - that is the ' +
        'misreading, not a fact about an adaptation; only its explanation must rest on the text.',
    );
  });
});

// Повтор шага после ожидания батча берёт черновик из jsonb с другим порядком ключей: запрос
// проверки и переделки обязан совпасть байт в байт, иначе другой отпечаток и второй оплаченный
// батч (`T247`, пары проверок 18.12.2026; решение арбитра `T247 | поправка (б)`).
describe('the draft in the review and redo requests does not depend on key order (T247)', () => {
  const blocks: StepDraft['blocks'] = {
    characters: [
      {
        key: 'ann',
        name: 'Ann',
        role: 'main',
        description: 'Ann wants to go.',
        relations: [{ to: 'bob', label: 'sister' }],
      },
    ],
    keyQuotes: [{ text: 'Line 2.', chapter: 2, interpretation: 'The return.', speakerKey: 'ann' }],
  };
  const permuted = reversedKeys(blocks) as StepDraft['blocks'];
  const keyOf = (messages: LlmChatMessage[]) =>
    batchKeyOf(ANALYSIS_REVIEW_STAGE, 'openai/gpt-6-luna', { messages });

  it('the test draft really has another key order', () => {
    expect(JSON.stringify(permuted)).not.toBe(JSON.stringify(blocks));
  });

  it.each([1, 2] as const)('step %i: the review request and its batch key are the same', (step) => {
    const ctx = context();
    const input = stepInput(step, ctx, bookFor(step, ctx), new Map(), null);
    const a = input.review({ ...EMPTY_DRAFT, blocks }).messages;
    const b = input.review({ ...EMPTY_DRAFT, blocks: permuted }).messages;
    expect(b).toEqual(a);
    expect(keyOf(b)).toBe(keyOf(a));
  });

  it.each([1, 2] as const)('step %i: the redo request and its batch key are the same', (step) => {
    const ctx = context();
    const a = author(step, ctx, null, redoOf(blocks));
    const b = author(step, ctx, null, redoOf(permuted));
    expect(b).toEqual(a);
    expect(keyOf(b)).toBe(keyOf(a));
  });
});
