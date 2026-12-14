import { HttpException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { LlmBudgetService } from '../../llm/llm-budget.service';
import type { LlmService } from '../../llm/llm.service';
import type { LlmTaskService } from '../../llm-worker/llm-task.service';
import { DRAFT_TX_OPTIONS } from '../content-draft/content-draft.constants';
import { discardPrevious } from '../draft-quality/run-regen';
import {
  SEO_DESCRIPTION_MAX,
  SEO_META_NO_KEYWORDS,
  SEO_META_NOTHING_TO_WRITE,
  SEO_META_REMARKS,
} from './seo-meta-write.constants';
import type { SeoMetaWriteHandler } from './seo-meta-write.handler';
import { SeoMetaWriteService } from './seo-meta-write.service';
import { emptySeoMetaData, metaOnlySeoMetaData, seoMetaDataJson } from './seo-meta-write.data';

// Ответ операции собирается своим маппером; здесь проверяется порядок записей, а не его поля.
jest.mock('../../llm-worker/llm-operation.mapper', () => ({ toOperationDto: () => null }));
jest.mock('../draft-quality/run-regen', () => ({
  ...jest.requireActual<object>('../draft-quality/run-regen'),
  discardPrevious: jest.fn(() => Promise.resolve([])),
}));

/**
 * Ход «Generate meta from core» (`F09-6`): оценка по непустым разделам, отказ до операции, когда
 * пусты оба раздела (`SEO_META_NO_KEYWORDS`), 404 без версии.
 */
describe('SeoMetaWriteService (F09-6)', () => {
  const BOOK = {
    language: 'ru',
    title: 'Обломов',
    author: 'Иван Гончаров',
    description: 'Роман.',
    summary: '',
    analysis: '',
    facts: {
      hasReader: true,
      hasAudio: false,
      hasSummary: false,
      hasAnalysis: false,
      firstPublishedYear: null,
      originalTitle: null,
      originalLanguage: null,
      genre: null,
      alternativeTitles: [],
    },
  };

  function setup(keywords: Record<string, string[]>, book: typeof BOOK | null = BOOK) {
    const db = {
      seoKeyword: {
        findMany: jest.fn((args: { where: { target: string } }) =>
          Promise.resolve(
            (keywords[args.where.target] ?? []).map((phrase, i) => ({
              id: `k${i}`,
              phrase,
              volume: null,
              tier: null,
            })),
          ),
        ),
      },
      llmOperation: { create: jest.fn() },
      contentDraft: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
      },
      $transaction: jest.fn(),
    };
    const tx = {
      llmOperation: { create: jest.fn(() => Promise.resolve({ id: 'op-1' })) },
      contentDraft: {
        create: jest.fn((args: { data: object }) =>
          Promise.resolve({ id: 'd1', ...args.data, kind: 'seo_meta_write' }),
        ),
        updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
      },
    };
    const estimate = jest.fn(() => new Prisma.Decimal('0.01'));
    const llm = {
      assertEnabled: jest.fn(),
      stageCallEstimator: jest.fn().mockResolvedValue({ enabled: true, estimate }),
      operationData: jest.fn(),
    };
    llm.operationData = jest.fn().mockResolvedValue({ kind: 'draft' });
    const budget = { ceilingReached: jest.fn().mockResolvedValue(false) };
    const tasks = {
      enqueue: jest.fn(() => Promise.resolve()),
      cancelOperation: jest.fn(async (_id: string, fn: (t: typeof tx) => Promise<void>) => {
        await fn(tx);
      }),
    };
    const handler = { book: jest.fn().mockResolvedValue(book) };
    const service = new SeoMetaWriteService(
      db as unknown as PrismaService,
      llm as unknown as LlmService,
      budget as unknown as LlmBudgetService,
      tasks as unknown as LlmTaskService,
      handler as unknown as SeoMetaWriteHandler,
    );
    return { service, db, tx, tasks, llm, budget, estimate };
  }

  it('estimates one call per non-empty section, each with its retries', async () => {
    const t = setup({ main_meta: ['a', 'b'], main_description: ['c'] });
    const dto = await t.service.estimate('v1');
    expect(dto).toMatchObject({ metaKeywords: 2, descriptionKeywords: 1, calls: 2 });
    expect(t.estimate).toHaveBeenCalledTimes(2);
    expect(dto.stageUsd).toBe(new Prisma.Decimal('0.02').mul(SEO_META_REMARKS + 1).toFixed(8));
  });

  // Мета пишется по описанию шага 1 (до SEO_DESCRIPTION_MAX знаков): оценка сверху берёт его предел, не
  // сохранённое описание (Q16, решение `F09 | F09-9 п.7b`); в ходе «только мета» — сохранённое.
  it('the meta call is priced with a description of the maximum length when the description is written', async () => {
    const t = setup({ main_meta: ['a'], main_description: ['c'] });
    await t.service.estimate('v1');
    const metaBodies = (t.estimate.mock.calls as unknown as [{ messages: { content: string }[] }][])
      .map(([request]) => request.messages.map((m) => m.content).join('\n'))
      .filter((body) => body.includes('HTML title'));
    expect(metaBodies).toHaveLength(1);
    expect(metaBodies[0]).toContain('x'.repeat(SEO_DESCRIPTION_MAX));
    const only = setup({ main_meta: ['a'], main_description: ['c'] });
    await only.service.estimate('v1', true);
    const [[request]] = only.estimate.mock.calls as unknown as [
      { messages: { content: string }[] },
    ][];
    const onlyBody = request.messages.map((m) => m.content).join('\n');
    // «Только мета» — по сохранённому описанию: вход короче на предел описания, каким бы ни был заполнитель.
    expect(onlyBody).toContain(BOOK.description);
    expect(metaBodies[0].length - onlyBody.length).toBeGreaterThanOrEqual(
      SEO_DESCRIPTION_MAX - BOOK.description.length,
    );
  });

  it('a description without a source is not counted: the handler skips it without the model (Q13)', async () => {
    const t = setup(
      { main_meta: ['a'], main_description: ['c'] },
      { ...BOOK, description: '', summary: ' ' },
    );
    const dto = await t.service.estimate('v1');
    expect(dto).toMatchObject({ metaKeywords: 1, descriptionKeywords: 0, calls: 1 });
    expect(t.estimate).toHaveBeenCalledTimes(1);
  });

  it('counts only main_meta when main_description is empty', async () => {
    const t = setup({ main_meta: ['a'] });
    await expect(t.service.estimate('v1')).resolves.toMatchObject({
      calls: 1,
      descriptionKeywords: 0,
    });
    expect(t.estimate).toHaveBeenCalledTimes(1);
  });

  it('refuses with SEO_META_NO_KEYWORDS when both sections are empty, before any operation', async () => {
    const t = setup({});
    const error = await t.service.start('v1', undefined, 'u1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(409);
    expect((error as HttpException).getResponse()).toMatchObject({ code: SEO_META_NO_KEYWORDS });
    expect(t.db.llmOperation.create).not.toHaveBeenCalled();
    expect(t.db.$transaction).not.toHaveBeenCalled();
  });

  // Решение `F09 | F09-6` Q16: main_meta пуст, описанию не на что опереться — вызывать нечего.
  it('refuses with SEO_META_NOTHING_TO_WRITE when main_meta is empty and the description has no source', async () => {
    const t = setup({ main_description: ['a'] }, { ...BOOK, description: '', summary: '' });
    for (const call of [
      () => t.service.estimate('v1'),
      () => t.service.start('v1', undefined, 'u1'),
    ]) {
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(409);
      expect((error as HttpException).getResponse()).toMatchObject({
        code: SEO_META_NOTHING_TO_WRITE,
      });
    }
    expect(t.db.llmOperation.create).not.toHaveBeenCalled();
    expect(t.db.$transaction).not.toHaveBeenCalled();
  });

  it('is 404 without the version', async () => {
    const t = setup({ main_meta: ['a'] }, null);
    await expect(t.service.estimate('v1')).rejects.toBeInstanceOf(NotFoundException);
  });

  const ROW = {
    id: 'd1',
    kind: 'seo_meta_write',
    status: 'building',
    bookVersionId: 'v1',
    language: 'ru',
    operationId: 'op-1',
    data: {},
    failedReason: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    operation: null,
  };

  it('starts in one transaction: previous run discarded, operation, row and task with the tx', async () => {
    const t = setup({ main_meta: ['a'] });
    t.db.$transaction.mockImplementation((fn: (x: typeof t.tx) => Promise<string>) => fn(t.tx));
    t.db.contentDraft.findUnique.mockResolvedValue(ROW);
    const dto = await t.service.start('v1', new Prisma.Decimal('0.3'), 'u1');
    expect(dto.id).toBe('d1');
    expect(t.llm.operationData).toHaveBeenCalledTimes(1);
    expect(t.llm.operationData).toHaveBeenCalledWith({
      kind: 'draft',
      bookVersionId: 'v1',
      limitUsd: new Prisma.Decimal('0.3'),
      createdById: 'u1',
      contentKind: 'seo_meta_write',
    });
    expect(t.db.$transaction).toHaveBeenCalledTimes(1);
    expect(t.db.$transaction.mock.calls[0][1]).toBe(DRAFT_TX_OPTIONS);
    expect(discardPrevious).toHaveBeenCalledTimes(1);
    expect(discardPrevious).toHaveBeenCalledWith(t.tx, 'v1', 'seo_meta_write');
    expect(t.tx.llmOperation.create).toHaveBeenCalledTimes(1);
    expect(t.tx.contentDraft.create).toHaveBeenCalledTimes(1);
    expect(t.tx.contentDraft.create).toHaveBeenCalledWith({
      data: {
        bookVersionId: 'v1',
        kind: 'seo_meta_write',
        language: 'ru',
        operationId: 'op-1',
        data: seoMetaDataJson(emptySeoMetaData()),
      },
    });
    expect(t.tasks.enqueue).toHaveBeenCalledTimes(1);
    expect(t.tasks.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'seo_meta_write', operationId: 'op-1' }),
      t.tx,
    );
  });

  // Решение `F09 | F09-9 п.7b` 5а: ход «только мета» — оценка без описания, строка с пропущенным описанием.
  it('a meta-only estimate counts the meta call only', async () => {
    const t = setup({ main_meta: ['a'], main_description: ['c', 'd'] });
    const dto = await t.service.estimate('v1', true);
    expect(dto).toMatchObject({ metaKeywords: 1, descriptionKeywords: 0, calls: 1 });
    expect(t.estimate).toHaveBeenCalledTimes(1);
  });

  it('a meta-only run with an empty main_meta is refused with SEO_META_NO_KEYWORDS before any operation', async () => {
    const t = setup({ main_description: ['c'] });
    const refused = await t.service.estimate('v1', true).catch((e: unknown) => e);
    expect((refused as HttpException).getResponse()).toMatchObject({ code: SEO_META_NO_KEYWORDS });
    const error = await t.service.start('v1', undefined, 'u1', true).catch((e: unknown) => e);
    expect((error as HttpException).getResponse()).toMatchObject({ code: SEO_META_NO_KEYWORDS });
    expect(t.db.$transaction).not.toHaveBeenCalled();
  });

  it('a meta-only start writes the run with the description step skipped as meta_only', async () => {
    const t = setup({ main_meta: ['a'], main_description: ['c'] });
    t.db.$transaction.mockImplementation((fn: (x: typeof t.tx) => Promise<string>) => fn(t.tx));
    t.db.contentDraft.findUnique.mockResolvedValue(ROW);
    await t.service.start('v1', undefined, 'u1', true);
    expect(t.tx.contentDraft.create).toHaveBeenCalledTimes(1);
    expect(t.tx.contentDraft.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ data: seoMetaDataJson(metaOnlySeoMetaData()) }) as object,
    });
  });

  it('the spending ceiling stops the start before any write', async () => {
    const t = setup({ main_meta: ['a'] });
    t.budget.ceilingReached.mockResolvedValue(true);
    const error = await t.service.start('v1', undefined, 'u1').catch((e: unknown) => e);
    expect((error as HttpException).getResponse()).toMatchObject({ code: 'LLM_CEILING_REACHED' });
    expect(t.db.$transaction).not.toHaveBeenCalled();
  });

  // Ответ хода собирается из `data` строки: шаги, предложение и стоимость (`toDto`).
  it('latest maps the stored run: steps, proposal and cost from the row data', async () => {
    const t = setup({});
    const operation = {
      id: 'op-1',
      kind: 'draft',
      status: 'completed',
      pauseReason: null,
      bookVersionId: 'v1',
      limitUsd: new Prisma.Decimal('0.1'),
      reservedUsd: new Prisma.Decimal('0'),
      spentUsd: new Prisma.Decimal('0.004'),
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const data = {
      step: 3,
      steps: [
        { name: 'meta', status: 'done', note: null },
        { name: 'description', status: 'skipped', note: 'no_source' },
      ],
      proposal: { metaTitle: 'T', metaDescription: 'D', description: null },
      costUsd: '0.00400000',
    };
    t.db.contentDraft.findFirst.mockResolvedValue({ ...ROW, status: 'ready', data, operation });
    const { draft } = await t.service.latest('v1');
    expect(draft).toMatchObject({
      id: 'd1',
      status: 'ready',
      steps: data.steps,
      proposal: data.proposal,
      costUsd: '0.00400000',
    });
    // Операция — через `toOperationDto` (здесь заглушка), её поля — спека маппера.
  });

  it('get of a run of another kind is 404; of a meta run — the run', async () => {
    const t = setup({});
    t.db.contentDraft.findUnique.mockResolvedValue({ ...ROW, kind: 'seo_core_write' });
    await expect(t.service.get('d1')).rejects.toBeInstanceOf(NotFoundException);
    t.db.contentDraft.findUnique.mockResolvedValue({
      ...ROW,
      operation: {
        id: 'op-1',
        kind: 'draft',
        status: 'active',
        pauseReason: null,
        bookVersionId: 'v1',
        limitUsd: new Prisma.Decimal('0.1'),
        reservedUsd: new Prisma.Decimal('0'),
        spentUsd: new Prisma.Decimal('0'),
        createdAt: new Date(0),
        updatedAt: new Date(0),
      },
    });
    await expect(t.service.get('d1')).resolves.toMatchObject({ id: 'd1', status: 'building' });
  });

  it('latest skips discarded runs', async () => {
    const t = setup({});
    t.db.contentDraft.findFirst.mockResolvedValue(null);
    await expect(t.service.latest('v1')).resolves.toEqual({ draft: null });
    expect(t.db.contentDraft.findFirst).toHaveBeenCalledTimes(1);
    expect(t.db.contentDraft.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { bookVersionId: 'v1', kind: 'seo_meta_write', status: { not: 'discarded' } },
      }),
    );
  });

  it('discard of a building run cancels its operation, then marks the row discarded', async () => {
    const t = setup({});
    t.db.contentDraft.findUnique.mockResolvedValue(ROW);
    await t.service.discard('d1');
    expect(t.tasks.cancelOperation).toHaveBeenCalledTimes(1);
    expect(t.tasks.cancelOperation.mock.calls[0][0]).toBe('op-1');
    expect(t.tx.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(t.tx.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: 'building' },
      data: { status: 'discarded' },
    });
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: { not: 'discarded' } },
      data: { status: 'discarded' },
    });
  });

  it('discard of a finished run only marks the row: its operation is not cancelled', async () => {
    const t = setup({});
    t.db.contentDraft.findUnique.mockResolvedValue({ ...ROW, status: 'ready' });
    await t.service.discard('d1');
    expect(t.tasks.cancelOperation).not.toHaveBeenCalled();
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: { not: 'discarded' } },
      data: { status: 'discarded' },
    });
  });

  it('a start without a limit takes the suggested limit of the estimate', async () => {
    const t = setup({ main_meta: ['a'] });
    t.db.$transaction.mockImplementation((fn: (x: typeof t.tx) => Promise<string>) => fn(t.tx));
    t.db.contentDraft.findUnique.mockResolvedValue(ROW);
    const suggested = (await t.service.estimate('v1')).suggestedLimitUsd;
    await t.service.start('v1', undefined, 'u1');
    expect(t.llm.operationData).toHaveBeenCalledTimes(1);
    const [input] = t.llm.operationData.mock.calls[0] as [{ limitUsd: Prisma.Decimal }];
    expect(input.limitUsd.toFixed(8)).toBe(suggested);
  });

  it('discard of a run of another kind is 404', async () => {
    const t = setup({});
    t.db.contentDraft.findUnique.mockResolvedValue({ ...ROW, kind: 'seo_core_write' });
    await expect(t.service.discard('d1')).rejects.toBeInstanceOf(NotFoundException);
    expect(t.tasks.cancelOperation).not.toHaveBeenCalled();
    expect(t.db.contentDraft.updateMany).not.toHaveBeenCalled();
  });

  it('a second building run on the version is 409 DRAFT_IN_PROGRESS (unique index, L-019)', async () => {
    const t = setup({ main_meta: ['a'] });
    t.db.$transaction.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
    );
    const error = await t.service.start('v1', undefined, 'u1').catch((e: unknown) => e);
    expect((error as HttpException).getStatus()).toBe(409);
    expect((error as HttpException).getResponse()).toMatchObject({ code: 'DRAFT_IN_PROGRESS' });
  });

  it('without the model key the start is refused before any read or write', async () => {
    const t = setup({ main_meta: ['a'] });
    t.llm.assertEnabled.mockImplementation(() => {
      throw new HttpException({ code: 'LLM_DISABLED' }, 503);
    });
    await expect(t.service.start('v1', undefined, 'u1')).rejects.toBeInstanceOf(HttpException);
    expect(t.db.seoKeyword.findMany).not.toHaveBeenCalled();
    expect(t.db.$transaction).not.toHaveBeenCalled();
  });

  it('the estimate reads the keywords of this version only', async () => {
    const t = setup({ main_meta: ['a'] });
    await t.service.estimate('v1');
    expect(t.db.seoKeyword.findMany).toHaveBeenCalledTimes(2);
    for (const [args] of t.db.seoKeyword.findMany.mock.calls) {
      expect((args.where as { core?: unknown }).core).toEqual({ bookVersionId: 'v1' });
    }
  });
});
