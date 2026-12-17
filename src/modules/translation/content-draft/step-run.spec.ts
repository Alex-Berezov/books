import { HttpException, NotFoundException } from '@nestjs/common';
import { ContentDraft, Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { LlmTaskService } from '../../llm-worker/llm-task.service';
import { discardPrevious } from '../draft-quality/run-regen';
import { DRAFT_IN_PROGRESS, DRAFT_TX_OPTIONS } from './content-draft.constants';
import { ownedStepRunSql, ownsStepRun, StepRun, type StepRunRow } from './step-run';

jest.mock('../draft-quality/run-regen', () => ({
  ...jest.requireActual<object>('../draft-quality/run-regen'),
  discardPrevious: jest.fn(() => Promise.resolve([])),
}));

/**
 * Общий жизненный цикл шагового хода (решение арбитра `F09 | F09-6` о дубле сервиса хода; `F09-7a`):
 * старт одной транзакцией (прежний ход, операция, строка, задача — вместе, задача с `tx`), конфликт
 * строящегося хода — `DRAFT_IN_PROGRESS`, чтение чужого вида — 404 с текстом хода, отмена
 * строящегося — отмена операции.
 */
describe('StepRun', () => {
  const NOT_FOUND = 'FAQ run not found';

  function setup(stored: Partial<ContentDraft> | null = null) {
    const order: string[] = [];
    const tx = {
      llmOperation: {
        create: jest.fn(() => {
          order.push('operation');
          return Promise.resolve({ id: 'op-1' });
        }),
      },
      contentDraft: {
        create: jest.fn((args: { data: object }) => {
          order.push('row');
          return Promise.resolve({ id: 'd1', ...args.data });
        }),
        updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
        findFirst: jest.fn<Promise<{ status: string } | null>, []>(() => Promise.resolve(null)),
      },
      $queryRaw: jest.fn(),
    };
    const row =
      stored === null ? null : { id: 'd1', operationId: 'op-1', operation: {}, ...stored };
    const db = {
      $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
      contentDraft: {
        findUnique: jest.fn(() => Promise.resolve(row)),
        findFirst: jest.fn(() => Promise.resolve(row)),
        updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
      },
    };
    const tasks = {
      enqueue: jest.fn(() => {
        order.push('task');
        return Promise.resolve();
      }),
      cancelOperation: jest.fn(async (_id: string, fn: (t: typeof tx) => Promise<void>) => {
        await fn(tx);
      }),
    };
    jest.mocked(discardPrevious).mockImplementation(() => {
      order.push('discardPrevious');
      return Promise.resolve([]);
    });
    const toDto = jest.fn((r: StepRunRow) => ({ id: r.id, status: r.status }));
    const run = new StepRun(db as unknown as PrismaService, tasks as unknown as LlmTaskService, {
      kind: 'faq_write',
      notFound: NOT_FOUND,
      emptyData: () => ({ step: 1 }),
      taskInput: (r, operationId) => ({
        kind: 'faq_write',
        operationId,
        bookVersionId: r.bookVersionId,
        language: r.language,
        payload: { draftId: r.id },
      }),
      toDto,
    });
    return { run, db, tx, tasks, order };
  }

  it('starts in one transaction: previous run, operation, row, then the task with tx', async () => {
    const t = setup({ kind: 'faq_write', status: 'building' });
    await expect(t.run.start('v1', 'ru', { kind: 'draft' } as never)).resolves.toEqual({
      id: 'd1',
      status: 'building',
    });
    expect(t.db.$transaction).toHaveBeenCalledTimes(1);
    expect(t.db.$transaction).toHaveBeenCalledWith(expect.any(Function), DRAFT_TX_OPTIONS);
    expect(t.order).toEqual(['discardPrevious', 'operation', 'row', 'task']);
    expect(discardPrevious).toHaveBeenCalledWith(t.tx, 'v1', 'faq_write');
    expect(t.tx.contentDraft.create).toHaveBeenCalledWith({
      data: {
        bookVersionId: 'v1',
        kind: 'faq_write',
        language: 'ru',
        operationId: 'op-1',
        data: { step: 1 },
      },
    });
    expect(t.tasks.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'faq_write',
        operationId: 'op-1',
        payload: { draftId: 'd1' },
      }),
      t.tx,
    );
  });

  // F09-8: автозапуск ничего не отбрасывает, единственность на язык - индексом (L-019).
  describe('autostart', () => {
    const link = { translationRunLanguageId: 'l1', translationRunId: 'r1' };

    it('keeps the previous runs and links the row to the run language', async () => {
      const t = setup({ kind: 'faq_write', status: 'building' });
      await t.run.start('v1', 'ru', { kind: 'draft' } as never, link);
      expect(t.order).toEqual(['operation', 'row', 'task']);
      expect(t.tx.contentDraft.create).toHaveBeenCalledTimes(1);
      expect(t.tx.contentDraft.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ translationRunLanguageId: 'l1' }) as unknown,
      });
    });

    it.each([
      ['ready', 'AUTOSTART_SKIPPED_EXISTING'],
      ['building', 'AUTOSTART_SKIPPED_IN_PROGRESS'],
    ])('a live %s run of the version: %s, nothing is written', async (status, code) => {
      const t = setup();
      t.tx.contentDraft.findFirst.mockResolvedValueOnce({ status });
      const error = await t.run.start('v1', 'ru', {} as never, link).catch((e: unknown) => e);
      expect((error as HttpException).getResponse()).toMatchObject({ code });
      expect(t.order).toEqual([]);
    });

    it('the second autostart of the language is AUTOSTART_DUPLICATE by the index', async () => {
      const t = setup();
      t.db.$transaction.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('unique', {
          code: 'P2002',
          clientVersion: 'x',
          meta: { target: ['translationRunLanguageId', 'kind'] },
        }),
      );
      const error = await t.run.start('v1', 'ru', {} as never, link).catch((e: unknown) => e);
      expect((error as HttpException).getResponse()).toMatchObject({ code: 'AUTOSTART_DUPLICATE' });
    });
  });

  it('a run already being built is DRAFT_IN_PROGRESS (startConflict), not a 500', async () => {
    const t = setup();
    t.db.$transaction.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('unique', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['bookVersionId', 'kind'] },
      }),
    );
    const error = await t.run.start('v1', 'ru', {} as never).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(409);
    expect((error as HttpException).getResponse()).toMatchObject({
      code: DRAFT_IN_PROGRESS,
      message: 'An FAQ run is already being built',
    });
  });

  it('other errors of the start go through as they are', async () => {
    const t = setup();
    const boom = new Error('db down');
    t.db.$transaction.mockRejectedValue(boom);
    await expect(t.run.start('v1', 'ru', {} as never)).rejects.toBe(boom);
  });

  it('get of a run of another kind is 404 with the text of the spec', async () => {
    const t = setup({ kind: 'seo_meta_write', status: 'ready' });
    const error = await t.run.get('d1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).message).toBe(NOT_FOUND);
    await expect(setup(null).run.get('d1')).rejects.toThrow(NOT_FOUND);
  });

  it('latest returns null without a run', async () => {
    await expect(setup(null).run.latest('v1')).resolves.toEqual({ draft: null });
  });

  it('discard of a run being built cancels its operation and marks it discarded in that tx', async () => {
    const t = setup({ kind: 'faq_write', status: 'building' });
    await t.run.discard('d1');
    expect(t.tasks.cancelOperation).toHaveBeenCalledTimes(1);
    expect(t.tasks.cancelOperation).toHaveBeenCalledWith('op-1', expect.any(Function));
    expect(t.tx.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(t.tx.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: 'building' },
      data: { status: 'discarded' },
    });
  });

  it('discard of a ready run does not touch the operation', async () => {
    const t = setup({ kind: 'faq_write', status: 'ready' });
    await t.run.discard('d1');
    expect(t.tasks.cancelOperation).not.toHaveBeenCalled();
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: { not: 'discarded' } },
      data: { status: 'discarded' },
    });
  });

  it('discard of a run of another kind is 404 and cancels nothing', async () => {
    const t = setup({ kind: 'seo_core_write', status: 'building' });
    await expect(t.run.discard('d1')).rejects.toThrow(NOT_FOUND);
    expect(t.tasks.cancelOperation).not.toHaveBeenCalled();
  });

  it('ownsStepRun: the row is still built by this operation only when the locked select finds it', async () => {
    const t = setup();
    t.tx.$queryRaw.mockResolvedValueOnce([{ id: 'd1' }]).mockResolvedValueOnce([]);
    const row = { id: 'd1', operationId: 'op-1' };
    await expect(ownsStepRun(t.tx as unknown as Prisma.TransactionClient, row)).resolves.toBe(true);
    await expect(ownsStepRun(t.tx as unknown as Prisma.TransactionClient, row)).resolves.toBe(
      false,
    );
    // Условие владения — общий фрагмент `ownedStepRunSql`, тот же у записей данных хода.
    const [strings, ...values] = t.tx.$queryRaw.mock.calls[0] as [
      TemplateStringsArray,
      ...unknown[],
    ];
    const flat = Prisma.sql(strings, ...values);
    expect(flat.sql).toContain(`WHERE "id" = ? AND "status" = 'building' AND "operationId" = ?`);
    expect(flat.values).toEqual(['d1', 'op-1']);
    expect(ownedStepRunSql(row).values).toEqual(['d1', 'op-1']);
  });
});
