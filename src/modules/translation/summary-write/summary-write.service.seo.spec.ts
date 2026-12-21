import { ContentDraft, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { LlmBudgetService } from '../../llm/llm-budget.service';
import { LlmService } from '../../llm/llm.service';
import { LlmChatRequest } from '../../llm/openrouter.client';
import { LlmTaskService } from '../../llm-worker/llm-task.service';
import { ContentDraftService } from '../content-draft/content-draft.service';
import type { SummaryContext } from './summary-sources';
import { SummaryWriteData, WriteItem } from './summary-write.data';
import { SummaryWriteFields } from './summary-write.fields';
import { SummaryWriteHandler } from './summary-write.handler';
import { SummaryWriteService } from './summary-write.service';

/**
 * Ключи SEO пересказа в оценке и в контексте шага (`F09-5`, `tech.md` §6): оценка считает те же
 * запросы, что уйдут модели, - с блоком и правилом ключей она дороже; контекст шага читает ядро
 * раздела «summary» своей версии.
 */

/** Ключей у версии нет - пусто; есть - строки ядра раздела «summary». */
const KEYWORD_ROWS = [
  { id: 'k1', phrase: 'anna karenina summary', volume: 900, tier: 'high' },
  { id: 'k2', phrase: 'anna karenina plot', volume: 500, tier: 'mid' },
];

/** Оценщик этапа: цена - длина запроса в знаках, как грубая мера входа. */
const estimator = {
  maxTokens: 100,
  enabled: true,
  contextLength: null,
  estimate: (request: Pick<LlmChatRequest, 'messages'>, extra = 0) =>
    new Prisma.Decimal(JSON.stringify(request.messages).length + extra),
};

function setup(
  keywords: typeof KEYWORD_ROWS,
  names: { title: string; author: string } | null = {
    title: 'Anna Karenina',
    author: 'Leo Tolstoy',
  },
) {
  const seoKeyword = { findMany: jest.fn().mockResolvedValue(keywords) };
  const prisma = {
    seoKeyword,
    bookVersion: {
      // Версия есть всегда; названия нет (`names: null`) - чтение названия и автора отдаёт `null`.
      findUnique: jest.fn(({ select }: { select: Record<string, true> }) =>
        Promise.resolve(select.title ? names : { language: 'en' }),
      ),
    },
    chapter: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ number: 1, title: 'One', content: '<p>Anna leaves Moscow.</p>' }]),
    },
    bookDossier: { findUnique: jest.fn().mockResolvedValue(null) },
    bookGlossary: { findUnique: jest.fn().mockResolvedValue(null) },
    bookSummary: { findUnique: jest.fn().mockResolvedValue(null) },
  };
  const llm = {
    stageCallEstimator: jest.fn().mockResolvedValue(estimator),
    // Проверка перегенерации - синхронной цепочкой (`T252`).
    interactiveStageModels: jest.fn().mockResolvedValue({ model: 'openai/review', fallbacks: [] }),
    // Цепочка проверки (`T252`, с моделями) - как есть; цепочка автора - google.
    stageCallModels: jest.fn((_stage: string, models?: { model: string; fallbacks: string[] }) =>
      Promise.resolve(models ? [models.model, ...models.fallbacks] : ['google/author']),
    ),
  };
  const drafts = {
    draftContext: jest.fn().mockResolvedValue({
      dossier: { data: { summaryPlan: [{ number: 1, title: 'S1', chapters: [1], why: 'w' }] } },
      glossaryData: null,
      glossaryLine: null,
      dossierLine: null,
    }),
  };
  const handler = { sectionTexts: jest.fn().mockResolvedValue([]) };
  const service = new SummaryWriteService(
    prisma as unknown as PrismaService,
    llm as unknown as LlmService,
    {} as LlmBudgetService,
    {} as LlmTaskService,
    drafts as unknown as ContentDraftService,
    {} as SummaryWriteFields,
    handler as unknown as SummaryWriteHandler,
  );
  const internals = service as unknown as {
    hasChapterText: () => Promise<boolean>;
    estimateOf: (versionId: string) => Promise<{ dto: { stageUsd: string } }>;
    regenUsd: (
      row: ContentDraft,
      data: SummaryWriteData,
      item: WriteItem,
      remark: string | null,
    ) => Promise<{ usd: Prisma.Decimal; models: string[] }>;
  };
  internals.hasChapterText = jest.fn().mockResolvedValue(true);
  return { internals, seoKeyword, bookVersion: prisma.bookVersion, llm };
}

const fullItem = { target: 'full', number: null, verdict: 'ok', text: 'Full.' } as WriteItem;
const briefItem = { target: 'brief', number: null, verdict: 'ok', text: 'Brief.' } as WriteItem;
const row = {
  id: 'd1',
  bookVersionId: 'v1',
  language: 'en',
  dossierId: null,
  glossaryId: null,
} as unknown as ContentDraft;
const data = { items: [fullItem, briefItem] } as unknown as SummaryWriteData;

describe('summary write estimates with SEO keywords (F09-5)', () => {
  it('the start estimate with keywords is above the one without; the core is read for the version and «summary»', async () => {
    const none = setup([]);
    const withKeys = setup(KEYWORD_ROWS);
    const before = (await none.internals.estimateOf('v1')).dto.stageUsd;
    const after = (await withKeys.internals.estimateOf('v1')).dto.stageUsd;
    // `stageUsd` - деньги строкой (`moneyUsd`): сравнение - числом.
    expect(Number(after)).toBeGreaterThan(Number(before));
    expect(withKeys.seoKeyword.findMany).toHaveBeenCalledTimes(1);
    expect(withKeys.seoKeyword.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          core: { bookVersionId: 'v1' },
          target: 'summary',
        }) as object,
      }),
    );
  });

  // Проверка перегенерации - синхронной цепочкой (`T252`): она же уходит в снимок операции, оценщик
  // проверки - по ней, семейство отбирается по автору текста; батч-оценщик проверки хода не строится.
  it('the regenerate estimate prices the review by the interactive chain and returns it for the snapshot (T252)', async () => {
    const none = setup([]);
    const got = await none.internals.regenUsd(row, data, briefItem, null);
    expect(got.models).toEqual(['openai/review']);
    expect(none.llm.stageCallModels).toHaveBeenCalledTimes(2);
    expect(none.llm.stageCallModels).toHaveBeenCalledWith('summary_brief_write');
    expect(none.llm.stageCallModels).toHaveBeenCalledWith('summary_review', {
      model: 'openai/review',
      fallbacks: [],
    });
    // Оценщик проверки - один, по синхронной цепочке; батч-оценщика проверки хода нет.
    const reviews = (none.llm.stageCallEstimator.mock.calls as unknown[][]).filter(
      ([stage]) => stage === 'summary_review',
    );
    expect(reviews).toEqual([['summary_review', 'openai/review']]);
  });

  // Раздел без текста достраивает полный и «Очень кратко»: семейство проверки отбирается по авторам
  // всех трёх этапов, раздел с текстом - только по автору раздела (`T252`, круг /qa 1).
  it.each([
    [
      'without a text (with the tail)',
      null,
      ['summary_brief_write', 'summary_full_write', 'summary_section_write'],
    ],
    ['with a text', 'Section.', ['summary_section_write']],
  ])(
    'a section %s: the review is priced over the authors it may meet (T252)',
    async (_n, text, stages) => {
      const none = setup([]);
      const section = {
        target: 'section',
        number: 9,
        verdict: text ? 'ok' : 'failed',
        text,
      } as WriteItem;
      // Плана нет - оценка отказывает после выбора моделей проверки: он и проверяется.
      await none.internals.regenUsd(row, data, section, null).catch(() => null);
      expect(
        (none.llm.stageCallModels.mock.calls as unknown[][])
          .filter(([stage]) => stage !== 'summary_review')
          .map(([stage]) => stage as string)
          .sort(),
      ).toEqual(stages);
    },
  );

  it('the regenerate estimate of «Very short» with keywords is above the one without', async () => {
    const none = setup([]);
    const withKeys = setup(KEYWORD_ROWS);
    const before = (await none.internals.regenUsd(row, data, briefItem, null)).usd;
    const after = (await withKeys.internals.regenUsd(row, data, briefItem, null)).usd;
    expect(after.gt(before)).toBe(true);
    expect(withKeys.seoKeyword.findMany).toHaveBeenCalledTimes(1);
  });

  it('the estimates count the BOOK block: a longer title gives a higher start and regenerate estimate (F09-9 7a, A)', async () => {
    const short = setup([], { title: 'A', author: 'B' });
    const long = setup([], { title: 'A'.repeat(400), author: 'B'.repeat(400) });
    const startShort = Number((await short.internals.estimateOf('v1')).dto.stageUsd);
    const startLong = Number((await long.internals.estimateOf('v1')).dto.stageUsd);
    expect(startLong).toBeGreaterThan(startShort);
    const regenShort = (await short.internals.regenUsd(row, data, briefItem, null)).usd;
    const regenLong = (await long.internals.regenUsd(row, data, briefItem, null)).usd;
    expect(regenLong.gt(regenShort)).toBe(true);
    // Название и автор - одно чтение на оценку запуска и одно на оценку перегенерации, не на часть.
    const nameReads = (long.bookVersion.findUnique as jest.Mock).mock.calls.filter(
      ([args]: [{ select: Record<string, true> }]) => args.select.title,
    );
    expect(nameReads).toEqual([
      [{ where: { id: 'v1' }, select: { title: true, author: true } }],
      [{ where: { id: 'v1' }, select: { title: true, author: true } }],
    ]);
  });

  it('a version whose names are not found estimates as a prompt without the BOOK block', async () => {
    const none = setup([], null);
    const named = setup([], { title: 'A', author: 'B' });
    const start = Number((await none.internals.estimateOf('v1')).dto.stageUsd);
    expect(start).toBeLessThan(Number((await named.internals.estimateOf('v1')).dto.stageUsd));
    const regen = (await none.internals.regenUsd(row, data, briefItem, null)).usd;
    expect(regen.lt((await named.internals.regenUsd(row, data, briefItem, null)).usd)).toBe(true);
  });

  it('the full takes no PRIMARY (D7): with only primary keywords its regenerate estimate equals the one without', async () => {
    const none = setup([]);
    const withKeys = setup(KEYWORD_ROWS);
    const before = (await none.internals.regenUsd(row, data, fullItem, null)).usd;
    const after = (await withKeys.internals.regenUsd(row, data, fullItem, null)).usd;
    expect(after.eq(before)).toBe(true);
  });
});

describe('summary write step context with SEO keywords (F09-5)', () => {
  const contextOf = (keywords: typeof KEYWORD_ROWS) => {
    const seoKeyword = { findMany: jest.fn().mockResolvedValue(keywords) };
    const bookVersion = {
      findUnique: jest.fn().mockResolvedValue({ title: 'Anna Karenina', author: 'Leo Tolstoy' }),
    };
    const handler = Object.create(SummaryWriteHandler.prototype) as SummaryWriteHandler;
    Object.assign(handler, {
      prisma: {
        seoKeyword,
        bookGlossary: { findUnique: jest.fn() },
        bookVersion,
      },
    });
    const read = (
      handler as unknown as { contextOf: (r: ContentDraft, d: unknown) => Promise<SummaryContext> }
    ).contextOf;
    return { context: read.call(handler, row, {}), seoKeyword, bookVersion };
  };

  it('the step context carries the keywords of «summary» of its version, read once', async () => {
    const { context, seoKeyword } = contextOf(KEYWORD_ROWS);
    expect((await context).seo).toEqual({
      primary: ['anna karenina summary', 'anna karenina plot'],
      secondary: [],
    });
    expect(seoKeyword.findMany).toHaveBeenCalledTimes(1);
  });

  it('the step context carries the title and the author of its version, read once by its id (F09-9 7a, A)', async () => {
    const { context, bookVersion } = contextOf(KEYWORD_ROWS);
    expect((await context).book).toEqual({ title: 'Anna Karenina', author: 'Leo Tolstoy' });
    expect(bookVersion.findUnique).toHaveBeenCalledTimes(1);
    expect(bookVersion.findUnique).toHaveBeenCalledWith({
      where: { id: 'v1' },
      select: { title: true, author: true },
    });
  });

  it('no keywords - seo is null and the prompt stays the one before F09-5', async () => {
    expect((await contextOf([]).context).seo).toBeNull();
  });
});
