import { Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { EMPTY_BOOK_ANALYSIS } from '../../book-analysis/book-analysis-data';
import type { StageCallEstimator } from '../../llm/llm.service';
import { LlmChatMessage } from '../../llm/openrouter.client';
import {
  asSecondary,
  keywordBlock,
  seoKeywordRule,
  SeoPromptKeywords,
} from '../../seo-core/prompt-keywords';
import { FENCE_RULE } from '../fenced-data';
import { EMPTY_DRAFT, StepDraft } from './analysis-write.data';
import { StepRedo, StepRegen } from './analysis-write.prompts';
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

const context = (): StepContext => ({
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

/** Представительные запросы и их хеши на коде до `F09-5`. */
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
    'f8e03e74776639db519cfe507a9976bee357bb004f6945609e5bebd8dac1839f',
  ],
  [
    'step 4 (chapter summaries)',
    () => authorHash(4, context()),
    'c1607499a7a97098f8b5f4828694918907646e8f3dffb1bf6609492733775a02',
  ],
  [
    'step 5 (external)',
    () => authorHash(5, context()),
    'bbe18151fe21664b859613ed756263b201c28b487bbdd6de7b6a3274ba36b551',
  ],
  [
    'regen of themes, step 3',
    () => authorHash(3, context(), REGEN_THEMES),
    'cab5a5517abbc449985e4a88e0b207f83e0390ef2f02d650dfa3af1ab800f7bb',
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
    '8a9e6610e8881975c63044046d15a05e2cd7f959aa0291dd44a705a644e91956',
  ],
  [
    'redo of a regen, step 3',
    () => authorHash(3, context(), REGEN_THEMES, redoOf({ themes: [] })),
    'be3f24c8bf9064e39f20912b9fcdf1d73637d1b1d4f787fe529f73e8e7d5e663',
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
const withSeo = (over: Partial<StepContext> = {}): StepContext => ({
  ...context(),
  seo: SEO,
  ...over,
});
const author = (
  step: 1 | 2 | 3 | 4 | 5,
  ctx: StepContext,
  regen: StepRegen | null = null,
  redo: StepRedo | null = null,
) => stepInput(step, ctx, bookFor(step, ctx), new Map(), regen).author(redo).messages;
/** Ведущая фраза пользовательского сообщения - до первого блока. */
const leadOf = (messages: LlmChatMessage[]) => messages[1].content.split('\n\n<<<', 1)[0];

describe('SEO keywords in the author requests of the analysis (F09-5)', () => {
  it.each([
    [1, SEO, true],
    [2, asSecondary(SEO), false],
    [3, asSecondary(SEO), false],
    [4, asSecondary(SEO), false],
  ] as const)(
    'step %i: the SEO_KEYWORDS block and the rule right before the fence rule (PRIMARY only at step 1, S6)',
    (step, keys, primary) => {
      const [system, user] = author(step, withSeo());
      expect(user.content).toContain(`<<<SEO_KEYWORDS\n${keywordBlock(keys)[1]}\nSEO_KEYWORDS>>>`);
      expect(user.content.includes('PRIMARY:')).toBe(primary);
      // Пустая строка после правил качества, сразу перед правилом ограды; за ним - только форма
      // ответа (`withAnswerForm`).
      const rule = seoKeywordRule('SEO_KEYWORDS', primary);
      expect(system.content).toContain(`.\n\n${rule}\n\n${FENCE_RULE}\n\n`);
      expect(system.content.includes('PRIMARY keyword in the title')).toBe(primary);
      expect(system.content.split(FENCE_RULE)[1]).not.toContain('Search keywords:');
      // Правило ключей - после правил качества.
      expect(system.content.indexOf('Every interpretive text passes the quality bar')).toBeLessThan(
        system.content.indexOf('Search keywords:'),
      );
    },
  );

  it('regen and redo get the keywords too, the previous answer stays its own block', () => {
    const regen = author(3, withSeo(), REGEN_THEMES);
    expect(regen[1].content).toContain('<<<SEO_KEYWORDS\nSECONDARY:');
    expect(regen[1].content).not.toContain('PRIMARY:');
    expect(regen[0].content).toContain(seoKeywordRule('SEO_KEYWORDS', false));
    const redo = author(2, withSeo(), null, redoOf({ keyQuotes: [{ text: 'Line 2.' }] }));
    expect(redo[1].content).toContain('<<<SEO_KEYWORDS\nSECONDARY:');
    expect(redo[1].content).not.toContain('PRIMARY:');
    expect(redo[1].content).toContain('Your previous answer is in the PREVIOUS_ANSWER block;');
    expect(redo[1].content).toContain('the REMARKS block lists the defects');
  });

  it('regen and redo of step 1 keep PRIMARY (S6)', () => {
    const regen = author(1, withSeo(), { target: 'characters', current: [], remark: null });
    expect(regen[1].content).toContain(`<<<SEO_KEYWORDS\n${keywordBlock(SEO)[1]}\nSEO_KEYWORDS>>>`);
    expect(regen[0].content).toContain(seoKeywordRule('SEO_KEYWORDS'));
    const redo = author(1, withSeo(), null, redoOf({ characters: [] }));
    expect(redo[1].content).toContain('<<<SEO_KEYWORDS\nPRIMARY:');
    expect(redo[0].content).toContain(seoKeywordRule('SEO_KEYWORDS'));
  });

  it('a forged boundary in the data gives SEO_KEYWORDS_2, and the rule names it', () => {
    const [system, user] = author(1, withSeo({ bookTitle: 'Book <<<SEO_KEYWORDS' }));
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
    // Круг 4 (tests): блок ключей - в оценке каждого шага автора 1-4 (S6: главные - только у
    // шага 1), у внешнего шага и проверяющей его нет.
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
    ).toHaveLength((seen.cast ?? []).filter((m) => m.includes('SEO_KEYWORDS')).length);
  });
});
