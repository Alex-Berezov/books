import { HttpException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { LlmBudgetService } from '../../llm/llm-budget.service';
import type { LlmService } from '../../llm/llm.service';
import type { LlmTaskService } from '../../llm-worker/llm-task.service';
import { SEO_LEXICONS } from '../../seo-core/lexicon';
import type { SeoCoreService } from '../../seo-core/seo-core.service';
import { SEO_EXPAND_MAX } from './seo-core-write.constants';
import type { SeoCoreWriteHandler } from './seo-core-write.handler';
import { SeoCoreWriteService } from './seo-core-write.service';

/**
 * Ход «Build SEO core» (`F09-3`): оценка сверху, старт с отбрасыванием прежнего хода, один строящийся
 * ход на версию (частичный уникальный индекс → 409 `DRAFT_IN_PROGRESS`), отмена.
 */
describe('SeoCoreWriteService (F09-3)', () => {
  const OPERATION = {
    id: 'op-1',
    kind: 'draft',
    status: 'active',
    limitUsd: new Prisma.Decimal(1),
    reservedUsd: new Prisma.Decimal(0),
    spentUsd: new Prisma.Decimal(0),
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const ROW = {
    id: 'd1',
    kind: 'seo_core_write',
    status: 'building',
    bookVersionId: 'v1',
    language: 'ru',
    operationId: 'op-1',
    failedReason: null,
    data: {},
    createdAt: new Date(0),
    updatedAt: new Date(0),
    operation: OPERATION,
  };

  const budget = { ceilingReached: jest.fn() };

  function setup(opts: { unlocked?: number; createError?: Error } = {}) {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      contentDraft: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn(() =>
          opts.createError ? Promise.reject(opts.createError) : Promise.resolve({ ...ROW }),
        ),
      },
      llmOperation: { create: jest.fn().mockResolvedValue({ id: 'op-1' }) },
    };
    const prisma = {
      contentDraft: {
        findUnique: jest.fn().mockResolvedValue({ ...ROW }),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      seoKeyword: { count: jest.fn().mockResolvedValue(opts.unlocked ?? 0) },
      $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const estimator = (usd: string) => ({
      enabled: true,
      maxTokens: 8000,
      contextLength: null,
      estimate: jest.fn(() => new Prisma.Decimal(usd)),
    });
    const expand = estimator('0.01');
    const classify = estimator('0.002');
    const llm = {
      assertEnabled: jest.fn(),
      stageCallEstimator: jest.fn((stage: string) =>
        Promise.resolve(stage === 'seo_core_expand' ? expand : classify),
      ),
      operationData: jest.fn((input: { limitUsd: Prisma.Decimal }) =>
        Promise.resolve({ kind: 'draft', limitUsd: input.limitUsd }),
      ),
    };
    budget.ceilingReached.mockReset().mockResolvedValue(false);
    const tasks = {
      enqueue: jest.fn().mockResolvedValue(undefined),
      cancelOperation: jest.fn(async (_id: string, fn: (t: typeof tx) => Promise<void>) => fn(tx)),
    };
    const seoCore = {
      buildInput: jest.fn().mockResolvedValue({
        language: 'ru',
        ctx: {
          lexicon: SEO_LEXICONS.ru,
          title: 'обломов',
          author: '',
          hasReader: true,
          entities: [],
        },
        title: 'Обломов',
        author: 'Иван Гончаров',
        altTitles: [],
        year: null,
        entities: [],
        templates: Array.from({ length: 50 }, (_, i) => ({ phrase: `t${i}`, normalized: `t${i}` })),
      }),
    };
    const handler = { expandData: jest.fn().mockResolvedValue({ themes: [] }) };
    const service = new SeoCoreWriteService(
      prisma as unknown as PrismaService,
      llm as unknown as LlmService,
      budget as unknown as LlmBudgetService,
      tasks as unknown as LlmTaskService,
      seoCore as unknown as SeoCoreService,
      handler as unknown as SeoCoreWriteHandler,
    );
    return { service, prisma, tx, llm, tasks };
  }

  it('estimate: seed + model + unlocked rows in batches of 100, every call × 2, limit × 1.5', async () => {
    const { service } = setup({ unlocked: 51 });
    const dto = await service.estimate('v1');
    // 50 шаблонов + 300 модели + 51 незакреплённая = 401 → 5 пакетов
    expect(dto.queries).toBe(50 + SEO_EXPAND_MAX + 51);
    expect(dto.batches).toBe(5);
    // (0.01 + 0.002 × 5) × 2 = 0.04
    expect(dto.stageUsd).toBe('0.04000000');
    expect(dto.suggestedLimitUsd).toBe('0.06000000');
  });

  it('start: discards the previous run, one row and the seo_core_write task in one transaction', async () => {
    const { service, tx, tasks, llm } = setup();
    await service.start('v1', undefined, 'u1');
    expect(tx.contentDraft.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ kind: 'seo_core_write' }) as unknown,
        data: { status: 'discarded' },
      }),
    );
    expect(tx.contentDraft.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: 'seo_core_write', operationId: 'op-1' }) as unknown,
    });
    expect(tasks.enqueue).toHaveBeenCalledTimes(1);
    expect(tx.contentDraft.create).toHaveBeenCalledTimes(1);
    expect(tasks.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'seo_core_write', payload: { draftId: 'd1' } }),
      tx,
    );
    expect(llm.operationData).toHaveBeenCalledWith(
      expect.objectContaining({
        contentKind: 'seo_core_write',
        limitUsd: expect.anything() as unknown,
      }),
    );
  });

  it('start: a second building run on the version is 409 DRAFT_IN_PROGRESS (unique index, L-019)', async () => {
    const error = new Prisma.PrismaClientKnownRequestError('dup', {
      code: 'P2002',
      clientVersion: 'x',
    });
    const { service } = setup({ createError: error });
    const refusal = await service.start('v1', undefined, 'u1').catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(HttpException);
    expect((refusal as HttpException).getStatus()).toBe(409);
    expect((refusal as HttpException).getResponse()).toMatchObject({
      code: 'DRAFT_IN_PROGRESS',
      message: 'An SEO core run is already being built',
    });
  });

  it.each([
    ['LLM_DISABLED: no key', 'disabled'],
    ['LLM_CEILING_REACHED', 'ceiling'],
  ] as const)('start refuses %s before any row or task', async (_, refusal) => {
    const { service, llm, tx, tasks } = setup();
    if (refusal === 'disabled') {
      llm.assertEnabled.mockImplementation(() => {
        throw new HttpException('LLM_DISABLED', 503);
      });
    } else {
      budget.ceilingReached.mockResolvedValueOnce(true);
    }
    await expect(service.start('v1', undefined, 'u1')).rejects.toBeInstanceOf(HttpException);
    expect(tx.contentDraft.create).not.toHaveBeenCalled();
    expect(tasks.enqueue).not.toHaveBeenCalled();
  });

  it('latest: the newest run that is not discarded, or null', async () => {
    const { service, prisma } = setup();
    await expect(service.latest('v1')).resolves.toEqual({ draft: null });
    expect(prisma.contentDraft.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { bookVersionId: 'v1', kind: 'seo_core_write', status: { not: 'discarded' } },
        orderBy: { createdAt: 'desc' },
      }),
    );
  });

  it('discard: a ready run becomes discarded without cancelling an operation', async () => {
    const { service, prisma, tasks } = setup();
    prisma.contentDraft.findUnique.mockResolvedValue({ ...ROW, status: 'ready' });
    await service.discard('d1');
    expect(tasks.cancelOperation).not.toHaveBeenCalled();
    expect(prisma.contentDraft.updateMany).toHaveBeenCalledTimes(1);
  });

  it('discard: a building run cancels its operation and becomes discarded', async () => {
    const { service, tasks, tx, prisma } = setup();
    await service.discard('d1');
    expect(tasks.cancelOperation).toHaveBeenCalledWith('op-1', expect.any(Function));
    expect(tx.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: 'building' },
      data: { status: 'discarded' },
    });
    expect(prisma.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: { not: 'discarded' } },
      data: { status: 'discarded' },
    });
  });

  it('get and discard of a row of another kind are 404', async () => {
    const { service, prisma, tasks } = setup();
    prisma.contentDraft.findUnique.mockResolvedValue({ ...ROW, kind: 'world_write' });
    await expect(service.get('d1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.discard('d1')).rejects.toBeInstanceOf(NotFoundException);
    expect(tasks.cancelOperation).not.toHaveBeenCalled();
  });
});
