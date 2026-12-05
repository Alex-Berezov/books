import { HttpException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { LlmBudgetService } from '../../llm/llm-budget.service';
import type { LlmService } from '../../llm/llm.service';
import type { LlmTaskService } from '../../llm-worker/llm-task.service';
import {
  FAQ_REMARKS,
  FAQ_REVIEW_STAGE,
  FAQ_WRITE_STAGE,
  SEO_FAQ_NO_KEYWORDS,
  SEO_FAQ_NO_SOURCE,
} from './faq-write.constants';
import type { FaqWriteHandler } from './faq-write.handler';
import { FaqWriteService } from './faq-write.service';
import type { FaqSource } from './faq-write.source';

jest.mock('../../llm-worker/llm-operation.mapper', () => ({ toOperationDto: () => null }));
jest.mock('../draft-quality/run-regen', () => ({
  ...jest.requireActual<object>('../draft-quality/run-regen'),
  discardPrevious: jest.fn(() => Promise.resolve([])),
}));

/**
 * Ход «Write FAQ» (`F09-7a`; решение `F09 | F09-7a` Q7, Q9): пустой `main_faq` — 409
 * `SEO_FAQ_NO_KEYWORDS` до операции; нет ни пересказа, ни анализа — 409 `SEO_FAQ_NO_SOURCE` до
 * операции; оценка — два вызова (автор и проверяющая) × проходы.
 */
describe('FaqWriteService (F09-7a)', () => {
  const SOURCE: FaqSource = {
    language: 'ru',
    title: 'Обломов',
    author: 'Иван Гончаров',
    keywords: [{ ref: 'k1', id: 'kw-1', phrase: 'почему обломов лежит' }],
    chapters: [{ number: 1, title: 'Утро', text: 'Илья Ильич лежит на диване.' }],
    analysis: [{ id: 'mainIdea', text: 'Обломовщина.', external: false }],
    toc: [{ number: 1, title: 'Часть первая' }],
    answered: [],
  };

  function setup(source: FaqSource | null = SOURCE) {
    const db = {
      llmOperation: { create: jest.fn() },
      contentDraft: { findUnique: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
      $transaction: jest.fn(),
    };
    const estimate = jest.fn(() => new Prisma.Decimal('0.01'));
    const llm = {
      assertEnabled: jest.fn(),
      stageCallEstimator: jest.fn().mockResolvedValue({ enabled: true, estimate }),
      operationData: jest.fn().mockResolvedValue({ kind: 'draft' }),
    };
    const budget = { ceilingReached: jest.fn().mockResolvedValue(false) };
    const tasks = { enqueue: jest.fn(), cancelOperation: jest.fn() };
    const handler = { source: jest.fn().mockResolvedValue(source) };
    const service = new FaqWriteService(
      db as unknown as PrismaService,
      llm as unknown as LlmService,
      budget as unknown as LlmBudgetService,
      tasks as unknown as LlmTaskService,
      handler as unknown as FaqWriteHandler,
    );
    return { service, db, llm, estimate, tasks };
  }

  const refusal = async (call: () => Promise<unknown>) => {
    const error = await call().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(409);
    return (error as HttpException).getResponse();
  };

  it('estimates the writer and the reviewer, each with its retry', async () => {
    const t = setup();
    const dto = await t.service.estimate('v1');
    expect(dto).toMatchObject({ keywords: 1, summaryChapters: 1, analysisBlocks: 1, calls: 2 });
    expect(t.llm.stageCallEstimator.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      FAQ_WRITE_STAGE,
      FAQ_REVIEW_STAGE,
    ]);
    expect(dto.stageUsd).toBe(new Prisma.Decimal('0.02').mul(FAQ_REMARKS + 1).toFixed(8));
  });

  it('an empty main_faq is 409 SEO_FAQ_NO_KEYWORDS before any operation', async () => {
    const t = setup({ ...SOURCE, keywords: [] });
    for (const call of [
      () => t.service.estimate('v1'),
      () => t.service.start('v1', undefined, 'u1'),
    ]) {
      await expect(refusal(call)).resolves.toMatchObject({ code: SEO_FAQ_NO_KEYWORDS });
    }
    expect(t.llm.operationData).not.toHaveBeenCalled();
    expect(t.db.$transaction).not.toHaveBeenCalled();
    expect(t.tasks.enqueue).not.toHaveBeenCalled();
  });

  it('no summary and no analysis is 409 SEO_FAQ_NO_SOURCE before any operation', async () => {
    const t = setup({ ...SOURCE, chapters: [], analysis: [] });
    for (const call of [
      () => t.service.estimate('v1'),
      () => t.service.start('v1', undefined, 'u1'),
    ]) {
      await expect(refusal(call)).resolves.toMatchObject({ code: SEO_FAQ_NO_SOURCE });
    }
    expect(t.llm.operationData).not.toHaveBeenCalled();
    expect(t.db.$transaction).not.toHaveBeenCalled();
  });

  it('the summary alone or the analysis alone is enough to start', async () => {
    await expect(setup({ ...SOURCE, analysis: [] }).service.estimate('v1')).resolves.toMatchObject({
      calls: 2,
    });
    await expect(setup({ ...SOURCE, chapters: [] }).service.estimate('v1')).resolves.toMatchObject({
      calls: 2,
    });
  });

  it('a missing version is 404', async () => {
    const t = setup(null);
    await expect(t.service.estimate('v1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('start opens the operation with the suggested limit when none is given', async () => {
    const t = setup();
    t.db.$transaction.mockRejectedValue(new Error('stop after the operation data'));
    await t.service.start('v1', undefined, 'u1').catch(() => undefined);
    expect(t.llm.operationData).toHaveBeenCalledTimes(1);
    expect(t.llm.operationData).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'draft', bookVersionId: 'v1', contentKind: 'faq_write' }),
    );
  });
});
