import { ContentDraft, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { LlmBudgetService } from '../../llm/llm-budget.service';
import { LlmService } from '../../llm/llm.service';
import { LlmChatRequest } from '../../llm/openrouter.client';
import { LlmTaskService } from '../../llm-worker/llm-task.service';
import { ContentDraftService } from '../content-draft/content-draft.service';
import { PartContext } from '../draft-quality/draft-context';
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

function setup(keywords: typeof KEYWORD_ROWS) {
  const seoKeyword = { findMany: jest.fn().mockResolvedValue(keywords) };
  const prisma = {
    seoKeyword,
    bookVersion: { findUnique: jest.fn().mockResolvedValue({ language: 'en' }) },
    chapter: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ number: 1, title: 'One', content: '<p>Anna leaves Moscow.</p>' }]),
    },
    bookDossier: { findUnique: jest.fn().mockResolvedValue(null) },
    bookGlossary: { findUnique: jest.fn().mockResolvedValue(null) },
  };
  const llm = { stageCallEstimator: jest.fn().mockResolvedValue(estimator) };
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
    ) => Promise<Prisma.Decimal>;
  };
  internals.hasChapterText = jest.fn().mockResolvedValue(true);
  return { internals, seoKeyword };
}

const fullItem = { target: 'full', number: null, verdict: 'ok', text: 'Full.' } as WriteItem;
const row = {
  id: 'd1',
  bookVersionId: 'v1',
  language: 'en',
  dossierId: null,
  glossaryId: null,
} as unknown as ContentDraft;
const data = { items: [fullItem] } as unknown as SummaryWriteData;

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

  it('the regenerate estimate with keywords is above the one without', async () => {
    const none = setup([]);
    const withKeys = setup(KEYWORD_ROWS);
    const before = await none.internals.regenUsd(row, data, fullItem, null);
    const after = await withKeys.internals.regenUsd(row, data, fullItem, null);
    expect(after.gt(before)).toBe(true);
    expect(withKeys.seoKeyword.findMany).toHaveBeenCalledTimes(1);
  });
});

describe('summary write step context with SEO keywords (F09-5)', () => {
  const contextOf = (keywords: typeof KEYWORD_ROWS) => {
    const seoKeyword = { findMany: jest.fn().mockResolvedValue(keywords) };
    const handler = Object.create(SummaryWriteHandler.prototype) as SummaryWriteHandler;
    Object.assign(handler, {
      prisma: { seoKeyword, bookGlossary: { findUnique: jest.fn() } },
    });
    const read = (
      handler as unknown as { contextOf: (r: ContentDraft, d: unknown) => Promise<PartContext> }
    ).contextOf;
    return { context: read.call(handler, row, {}), seoKeyword };
  };

  it('the step context carries the keywords of «summary» of its version, read once', async () => {
    const { context, seoKeyword } = contextOf(KEYWORD_ROWS);
    expect((await context).seo).toEqual({
      primary: ['anna karenina summary', 'anna karenina plot'],
      secondary: [],
    });
    expect(seoKeyword.findMany).toHaveBeenCalledTimes(1);
  });

  it('no keywords - seo is null and the prompt stays the one before F09-5', async () => {
    expect((await contextOf([]).context).seo).toBeNull();
  });
});
