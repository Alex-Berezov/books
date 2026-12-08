import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { LlmTask, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { LlmError, llmDisabled, llmModelsUnavailable } from '../../llm/llm.errors';
import { LlmTaskService } from '../../llm-worker/llm-task.service';
import { LlmTaskContext } from '../../llm-worker/llm-task.types';
import { llmTaskConflict, LlmTaskLeaseLostError } from '../../llm-worker/llm-worker.errors';
import { AnalysisWriteService } from '../analysis-write/analysis-write.service';
import { SummaryWriteService } from '../summary-write/summary-write.service';
import { SeoCoreWriteService } from '../seo-core-write/seo-core-write.service';
import { WorldWriteService } from '../world-write/world-write.service';
import {
  ANALYSIS_AUTOSTART_TASK_KIND,
  AUTOSTART_DUPLICATE,
  AUTOSTART_TASK_KINDS,
  autostartKindOfTask,
  CONTENT_AUTOSTART_TASK_KIND,
  SECTION_AUTOSTART_WAITS_FOR_SEO_CORE,
  SEO_CORE_AUTOSTART_TASK_KIND,
  WORLD_AUTOSTART_TASK_KIND,
  WORLD_AUTOSTART_WAITS_FOR_ANALYSIS,
  AUTOSTART_SKIPPED_EXISTING,
  AUTOSTART_SKIPPED_IN_PROGRESS,
  AUTOSTART_SKIPPED_LLM_DISABLED,
} from './content-autostart.constants';
import {
  AUTOSTART_RETRY_DELAY_MS,
  AUTOSTART_RETRY_WINDOW_MS,
  autostartOutcome,
  ContentAutostartHandler,
  SEO_CORE_WAIT_MS,
} from './content-autostart.handler';

/**
 * Задача автозапуска раздела (`F06-5`; `tech.md` §4 п.2-п.4; решения арбитра `F06 | F06-5`, Р3, Р6):
 * старт хода без отбрасывания прежних; пропуск - причина в операции, строки нет; окончательный отказ
 * старта - строка `failed` на операции автозапуска; временный отказ и сбой не по отказу - повтор.
 */

const task = {
  id: 't1',
  kind: 'content_autostart',
  operationId: 'auto1',
  payload: { runLanguageId: 'l1' },
  createdAt: new Date(),
} as unknown as LlmTask;
const ctx = { signal: new AbortController().signal } as unknown as LlmTaskContext;

function setup(lang: unknown = { id: 'l1', runId: 'r1', status: 'done', bookVersionId: 'v-fr' }) {
  const tx = {
    llmOperation: { update: jest.fn().mockResolvedValue({}) },
    contentDraft: {
      create: jest.fn().mockResolvedValue({}),
      findFirst: jest.fn().mockResolvedValue(null),
    },
  };
  const prisma = {
    translationRunLanguage: { findUnique: jest.fn().mockResolvedValue(lang) },
    contentDraft: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    llmOperation: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ createdById: 'u1', status: 'active', createdAt: new Date() }),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    bookVersion: { findUnique: jest.fn().mockResolvedValue({ language: 'fr' }) },
  };
  const tasks = {
    completeOperation: jest.fn(async (_id: string, fn?: (t: typeof tx) => Promise<void>) => {
      if (fn) await fn(tx);
      return true;
    }),
    failOperation: jest.fn().mockResolvedValue(true),
  };
  const summaryWrite = { start: jest.fn().mockResolvedValue({}) };
  const analysisWrite = { start: jest.fn().mockResolvedValue({}) };
  const worldWrite = { start: jest.fn().mockResolvedValue({}) };
  const seoCoreWrite = { start: jest.fn().mockResolvedValue({}) };
  // Сборка SEO-ядра версии (`F09-8`): своя заглушка, чтобы `findFirst` ниже считал только анализ.
  const seoOperation = jest.fn().mockResolvedValue(null);
  const seoCore = { findUnique: jest.fn().mockResolvedValue({ builtAt: new Date() }) };
  const db = {
    ...prisma,
    seoCore,
    llmOperation: {
      findUnique: prisma.llmOperation.findUnique,
      findFirst: (args: { where: { contentKind: string } }): unknown =>
        args.where.contentKind === 'seo_core_write'
          ? seoOperation(args)
          : prisma.llmOperation.findFirst(args),
    },
  };
  const handler = new ContentAutostartHandler(
    db as unknown as PrismaService,
    tasks as unknown as LlmTaskService,
    summaryWrite as unknown as SummaryWriteService,
    analysisWrite as unknown as AnalysisWriteService,
    worldWrite as unknown as WorldWriteService,
    seoCoreWrite as unknown as SeoCoreWriteService,
  );
  return {
    handler,
    prisma,
    tasks,
    summaryWrite,
    analysisWrite,
    worldWrite,
    seoCoreWrite,
    seoOperation,
    seoCore,
    tx,
  };
}

describe('autostartOutcome', () => {
  it.each([
    [AUTOSTART_SKIPPED_EXISTING, AUTOSTART_SKIPPED_EXISTING],
    [AUTOSTART_SKIPPED_IN_PROGRESS, AUTOSTART_SKIPPED_IN_PROGRESS],
    ['LLM_DISABLED', AUTOSTART_SKIPPED_LLM_DISABLED],
    // Частичный индекс строящегося хода: пропуск, слот не занимается (`tech.md` §4 п.4).
    ['DRAFT_IN_PROGRESS', AUTOSTART_SKIPPED_IN_PROGRESS],
  ])('%s - пропуск с причиной %s', (code, reason) => {
    expect(autostartOutcome(code)).toEqual({ kind: 'skip', reason });
  });

  it.each([AUTOSTART_DUPLICATE, 'HTTP_404'])('%s - тихо', (code) => {
    expect(autostartOutcome(code)).toEqual({ kind: 'quiet' });
  });

  it.each(['LLM_MODELS_UNAVAILABLE', 'LLM_TASK_PAIR_BUSY', 'HTTP_400', 'HTTP_500', 'HTTP_503'])(
    '%s - временный или без кода: повтор, а не строка failed',
    (code) => {
      expect(autostartOutcome(code)).toEqual({ kind: 'retry' });
    },
  );

  it.each([
    'LLM_CEILING_REACHED',
    'DOSSIER_TOO_LONG',
    'DRAFT_LIMIT_TOO_LOW',
    'DOSSIER_STALE',
    'DRAFT_DOSSIER_MISSING',
    'SOURCE_HAS_NO_CHAPTERS',
  ])('%s - окончательный отказ старта: строка failed', (code) => {
    expect(autostartOutcome(code)).toEqual({ kind: 'fail', reason: code });
  });
});

describe('ContentAutostartHandler', () => {
  it('старт хода - со ссылками на язык и запуск, автором запуска; операция закрыта без причины', async () => {
    const { handler, summaryWrite, tasks, tx } = setup();
    await expect(handler.handler.run(task, ctx)).resolves.toEqual({ kind: 'done' });
    expect(summaryWrite.start).toHaveBeenCalledTimes(1);
    expect(summaryWrite.start).toHaveBeenCalledWith('v-fr', undefined, 'u1', {
      translationRunLanguageId: 'l1',
      translationRunId: 'r1',
    });
    expect(tasks.completeOperation).toHaveBeenCalledTimes(1);
    expect(tx.llmOperation.update).toHaveBeenCalledTimes(0);
    expect(tx.contentDraft.create).toHaveBeenCalledTimes(0);
  });

  describe('вид хода по виду задачи (F07-3b; решения арбитра F07 | F07-3b)', () => {
    const analysisTask = { ...task, kind: ANALYSIS_AUTOSTART_TASK_KIND } as LlmTask;

    it('analysis_write - стартует ход анализа, а не пересказа', async () => {
      const { handler, summaryWrite, analysisWrite } = setup();
      await expect(handler.handler.run(analysisTask, ctx)).resolves.toEqual({ kind: 'done' });
      expect(analysisWrite.start).toHaveBeenCalledTimes(1);
      expect(analysisWrite.start).toHaveBeenCalledWith('v-fr', undefined, 'u1', {
        translationRunLanguageId: 'l1',
        translationRunId: 'r1',
      });
      expect(summaryWrite.start).toHaveBeenCalledTimes(0);
    });

    it('повтор ищет уже записанный ход своего вида: ход пересказа языка анализ не закрывает', async () => {
      const { handler, prisma, analysisWrite } = setup();
      await handler.handler.run(analysisTask, ctx);
      expect(prisma.contentDraft.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.contentDraft.findFirst).toHaveBeenCalledWith({
        where: { translationRunLanguageId: 'l1', kind: 'analysis_write' },
        select: { id: true },
      });
      expect(analysisWrite.start).toHaveBeenCalledTimes(1);
    });

    it('отказ старта анализа - строка failed вида analysis_write', async () => {
      const { handler, analysisWrite, tx } = setup();
      analysisWrite.start.mockRejectedValueOnce(llmTaskConflict('LLM_CEILING_REACHED', 'x'));
      await handler.handler.run(analysisTask, ctx);
      expect(tx.contentDraft.create).toHaveBeenCalledTimes(1);
      expect(tx.contentDraft.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          kind: 'analysis_write',
          failedReason: 'LLM_CEILING_REACHED',
        }),
      });
    });

    it('content_autostart (и задача прежнего образа) - пересказ; payload.kind не читается', async () => {
      const { handler, summaryWrite, analysisWrite } = setup();
      await handler.handler.run(task, ctx);
      await handler.handler.run(
        { ...task, payload: { runLanguageId: 'l1', kind: 'analysis_write' } } as LlmTask,
        ctx,
      );
      expect(summaryWrite.start).toHaveBeenCalledTimes(2);
      expect(analysisWrite.start).toHaveBeenCalledTimes(0);
    });

    it('вид задачи по виду хода и обратно', () => {
      expect(AUTOSTART_TASK_KINDS).toEqual({
        summary_write: CONTENT_AUTOSTART_TASK_KIND,
        analysis_write: ANALYSIS_AUTOSTART_TASK_KIND,
        world_write: WORLD_AUTOSTART_TASK_KIND,
        seo_core_write: SEO_CORE_AUTOSTART_TASK_KIND,
      });
      expect(autostartKindOfTask(ANALYSIS_AUTOSTART_TASK_KIND)).toBe('analysis_write');
      expect(autostartKindOfTask(WORLD_AUTOSTART_TASK_KIND)).toBe('world_write');
      expect(autostartKindOfTask(CONTENT_AUTOSTART_TASK_KIND)).toBe('summary_write');
      expect(autostartKindOfTask(SEO_CORE_AUTOSTART_TASK_KIND)).toBe('seo_core_write');
      // Чужой вид - ошибка регистрации, а не молчаливый старт пересказа.
      expect(() => autostartKindOfTask('content_draft')).toThrow('content_draft');
    });
  });

  it('повтор после старта, успевшего записать ход, - закрыть без причины, старт не зовётся', async () => {
    const { handler, prisma, summaryWrite, tasks, tx } = setup();
    prisma.contentDraft.findFirst.mockResolvedValueOnce({ id: 'd1' });
    await handler.handler.run(task, ctx);
    expect(prisma.contentDraft.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.contentDraft.findFirst).toHaveBeenCalledWith({
      where: { translationRunLanguageId: 'l1', kind: 'summary_write' },
      select: { id: true },
    });
    expect(summaryWrite.start).toHaveBeenCalledTimes(0);
    expect(tasks.completeOperation).toHaveBeenCalledTimes(1);
    expect(tx.llmOperation.update).toHaveBeenCalledTimes(0);
  });

  it.each([
    [llmTaskConflict(AUTOSTART_SKIPPED_EXISTING, 'x'), AUTOSTART_SKIPPED_EXISTING],
    [llmTaskConflict(AUTOSTART_SKIPPED_IN_PROGRESS, 'x'), AUTOSTART_SKIPPED_IN_PROGRESS],
    [llmTaskConflict('DRAFT_IN_PROGRESS', 'x'), AUTOSTART_SKIPPED_IN_PROGRESS],
    [llmDisabled(), AUTOSTART_SKIPPED_LLM_DISABLED],
  ])('пропуск - причина в операции автозапуска, строки хода нет (%#)', async (error, reason) => {
    const { handler, summaryWrite, tx } = setup();
    summaryWrite.start.mockRejectedValueOnce(error);
    await handler.handler.run(task, ctx);
    expect(tx.llmOperation.update).toHaveBeenCalledTimes(1);
    expect(tx.llmOperation.update).toHaveBeenCalledWith({
      where: { id: 'auto1' },
      data: { skipReason: reason },
    });
    expect(tx.contentDraft.create).toHaveBeenCalledTimes(0);
  });

  it('отказ старта (потолок) - строка failed с причиной на операции автозапуска', async () => {
    const { handler, summaryWrite, tx } = setup();
    summaryWrite.start.mockRejectedValueOnce(llmTaskConflict('LLM_CEILING_REACHED', 'x'));
    await handler.handler.run(task, ctx);
    expect(tx.contentDraft.create).toHaveBeenCalledTimes(1);
    expect(tx.contentDraft.create).toHaveBeenCalledWith({
      data: {
        bookVersionId: 'v-fr',
        kind: 'summary_write',
        status: 'failed',
        failedReason: 'LLM_CEILING_REACHED',
        language: 'fr',
        operationId: 'auto1',
        translationRunLanguageId: 'l1',
      },
    });
    expect(tx.llmOperation.update).toHaveBeenCalledTimes(0);
  });

  it('версию удалили между отказом старта и записью строки - закрыть без строки', async () => {
    const { handler, prisma, summaryWrite, tasks, tx } = setup();
    summaryWrite.start.mockRejectedValueOnce(llmTaskConflict('LLM_CEILING_REACHED', 'x'));
    prisma.bookVersion.findUnique.mockResolvedValueOnce(null);
    await expect(handler.handler.run(task, ctx)).resolves.toEqual({ kind: 'done' });
    expect(tasks.completeOperation).toHaveBeenCalledTimes(1);
    expect(tx.contentDraft.create).toHaveBeenCalledTimes(0);
    expect(tx.llmOperation.update).toHaveBeenCalledTimes(0);
  });

  it('слот уже занят (повтор задачи) - операция закрыта без второй строки', async () => {
    const { handler, summaryWrite, tasks, tx } = setup();
    summaryWrite.start.mockRejectedValueOnce(llmTaskConflict('DOSSIER_STALE', 'x'));
    const p2002 = new Prisma.PrismaClientKnownRequestError('dup', {
      code: 'P2002',
      clientVersion: 'test',
    });
    tasks.completeOperation.mockRejectedValueOnce(p2002);
    await expect(handler.handler.run(task, ctx)).resolves.toEqual({ kind: 'done' });
    expect(tasks.completeOperation).toHaveBeenCalledTimes(2);
    expect(tx.llmOperation.update).toHaveBeenCalledTimes(0);
  });

  it('второй автозапуск языка и удалённая версия - тихо, без причины и строки', async () => {
    for (const error of [
      llmTaskConflict(AUTOSTART_DUPLICATE, 'x'),
      new NotFoundException('Book version not found'),
    ]) {
      const { handler, summaryWrite, tx, tasks } = setup();
      summaryWrite.start.mockRejectedValueOnce(error);
      await handler.handler.run(task, ctx);
      expect(tasks.completeOperation).toHaveBeenCalledTimes(1);
      expect(tx.llmOperation.update).toHaveBeenCalledTimes(0);
      expect(tx.contentDraft.create).toHaveBeenCalledTimes(0);
    }
  });

  it.each([
    ['временный отказ (список моделей)', llmModelsUnavailable(), 'LLM_MODELS_UNAVAILABLE'],
    ['отказ без кода', new BadRequestException('bad'), 'HTTP_400'],
    ['сбой не по отказу старта', new Error('connection reset'), 'STEP_ERROR'],
  ])(
    '%s в окне - wait с кодом и паузой, операция не закрыта, слот не занят',
    async (_name, error, code) => {
      const { handler, summaryWrite, tasks, tx } = setup();
      summaryWrite.start.mockRejectedValueOnce(error);
      const before = Date.now();
      const result = await handler.handler.run(task, ctx);
      expect(result).toMatchObject({ kind: 'wait', reason: code });
      const runAfter = (result as { runAfter: Date }).runAfter.getTime();
      expect(runAfter).toBeGreaterThanOrEqual(before + AUTOSTART_RETRY_DELAY_MS);
      expect(runAfter).toBeLessThanOrEqual(Date.now() + AUTOSTART_RETRY_DELAY_MS);
      expect(tasks.completeOperation).toHaveBeenCalledTimes(0);
      expect(tasks.failOperation).toHaveBeenCalledTimes(0);
      expect(tx.contentDraft.create).toHaveBeenCalledTimes(0);
    },
  );

  it('временный отказ после окна (задача простояла в очереди дольше часа) - операция failed, повтора нет', async () => {
    const { handler, prisma, summaryWrite, tasks } = setup();
    prisma.llmOperation.findUnique.mockResolvedValueOnce({
      createdById: 'u1',
      status: 'active',
      createdAt: new Date(Date.now() - SEO_CORE_WAIT_MS - AUTOSTART_RETRY_WINDOW_MS - 1000),
    });
    summaryWrite.start.mockRejectedValueOnce(llmModelsUnavailable());
    await expect(handler.handler.run(task, ctx)).resolves.toEqual({ kind: 'done' });
    expect(tasks.failOperation).toHaveBeenCalledTimes(1);
    expect(tasks.failOperation).toHaveBeenCalledWith('auto1');
    expect(tasks.completeOperation).toHaveBeenCalledTimes(0);
  });

  it('операцию сняли до старта - хода нет, статус операции не трогается', async () => {
    const { handler, prisma, summaryWrite, tasks } = setup();
    prisma.llmOperation.findUnique.mockResolvedValueOnce({
      createdById: 'u1',
      status: 'cancelled',
      createdAt: new Date(),
    });
    await expect(handler.handler.run(task, ctx)).resolves.toEqual({ kind: 'continue' });
    expect(summaryWrite.start).toHaveBeenCalledTimes(0);
    expect(tasks.completeOperation).toHaveBeenCalledTimes(0);
    expect(tasks.failOperation).toHaveBeenCalledTimes(0);
  });

  it('отказ модуля LLM и остановка процесса - наружу, разбирает воркер', async () => {
    const llmError = new LlmError('LLM_OPERATION_NOT_ACTIVE', 'x');
    const first = setup();
    first.summaryWrite.start.mockRejectedValueOnce(llmError);
    await expect(first.handler.handler.run(task, ctx)).rejects.toBe(llmError);
    const stop = new AbortController();
    stop.abort();
    const second = setup();
    const failure = new Error('aborted');
    second.summaryWrite.start.mockRejectedValueOnce(failure);
    await expect(
      second.handler.handler.run(task, { signal: stop.signal } as unknown as LlmTaskContext),
    ).rejects.toBe(failure);
    expect(second.tasks.completeOperation).toHaveBeenCalledTimes(0);
  });

  it('язык не done или без черновика - хода нет, операция закрыта', async () => {
    for (const lang of [
      null,
      { id: 'l1', runId: 'r1', status: 'failed', bookVersionId: 'v-fr' },
      { id: 'l1', runId: 'r1', status: 'done', bookVersionId: null },
    ]) {
      const { handler, summaryWrite, tasks } = setup(lang);
      await handler.handler.run(task, ctx);
      expect(summaryWrite.start).toHaveBeenCalledTimes(0);
      expect(tasks.completeOperation).toHaveBeenCalledTimes(1);
    }
  });

  it('сбой после повторов - операция failed', async () => {
    const { handler, tasks } = setup();
    await handler.handler.onFailed?.(task, 'X');
    expect(tasks.failOperation).toHaveBeenCalledTimes(1);
    expect(tasks.failOperation).toHaveBeenCalledWith('auto1');
  });

  /**
   * Автозапуск мира (`F08-9b`; решение арбитра `F08 | F08-9b`, Q1, Q3): ждёт конца хода анализа
   * версии языка - этого запуска или ручного - без счёта окна, без готового анализа - строка `failed`
   * с причиной без старта, окно повторов - от готовности анализа.
   */
  describe('content_autostart_world', () => {
    const worldTask = { ...task, kind: WORLD_AUTOSTART_TASK_KIND } as LlmTask;
    const link = { translationRunLanguageId: 'l1', translationRunId: 'r1' };
    const failedRow = (failedReason: string) => ({
      data: {
        bookVersionId: 'v-fr',
        kind: 'world_write',
        status: 'failed',
        failedReason,
        language: 'fr',
        operationId: 'auto1',
        translationRunLanguageId: 'l1',
      },
    });

    /** Неотброшенные ходы анализа версии языка (ход этого запуска или ручной). */
    function withAnalysis(runs: Array<{ status: string; updatedAt: Date }>) {
      const env = setup();
      env.prisma.contentDraft.findMany.mockResolvedValueOnce(runs);
      return env;
    }

    it('ходы анализа ищутся по версии языка, не только по языку запуска: строящийся и готовый', async () => {
      const env = withAnalysis([]);
      await env.handler.handler.run(worldTask, ctx);
      expect(env.prisma.contentDraft.findMany).toHaveBeenCalledTimes(1);
      expect(env.prisma.contentDraft.findMany).toHaveBeenCalledWith({
        where: {
          bookVersionId: 'v-fr',
          kind: 'analysis_write',
          status: { in: ['building', 'ready'] },
        },
        select: { status: true, updatedAt: true },
        orderBy: { createdAt: 'desc' },
        take: 5,
      });
    });

    it('ход анализа строится (в том числе на паузе) - wait без старта, окно не тратится', async () => {
      const old = new Date(Date.now() - SEO_CORE_WAIT_MS - AUTOSTART_RETRY_WINDOW_MS - 1000);
      // Строящийся главнее готового прежнего: новый анализ ещё пишется.
      const env = withAnalysis([
        { status: 'building', updatedAt: new Date() },
        { status: 'ready', updatedAt: old },
      ]);
      // Операция мира старше окна: ожидание анализа окно не съедает.
      env.prisma.llmOperation.findUnique.mockResolvedValueOnce({
        createdById: 'u1',
        status: 'active',
        createdAt: old,
      });
      const result = await env.handler.handler.run(worldTask, ctx);
      expect(result).toMatchObject({ kind: 'wait', reason: WORLD_AUTOSTART_WAITS_FOR_ANALYSIS });
      expect(env.worldWrite.start).toHaveBeenCalledTimes(0);
      expect(env.tasks.completeOperation).toHaveBeenCalledTimes(0);
      expect(env.tasks.failOperation).toHaveBeenCalledTimes(0);
    });

    it('хода анализа ещё нет, операция анализа запуска не закрыта (active или paused) - wait', async () => {
      const env = withAnalysis([]);
      env.prisma.llmOperation.findFirst.mockResolvedValueOnce({ id: 'a-op' });
      const result = await env.handler.handler.run(worldTask, ctx);
      expect(result).toMatchObject({ kind: 'wait', reason: WORLD_AUTOSTART_WAITS_FOR_ANALYSIS });
      expect(env.prisma.llmOperation.findFirst).toHaveBeenCalledTimes(1);
      expect(env.prisma.llmOperation.findFirst).toHaveBeenCalledWith({
        where: {
          translationRunId: 'r1',
          bookVersionId: 'v-fr',
          kind: 'draft',
          contentKind: 'analysis_write',
          OR: [
            { status: 'paused' },
            {
              status: 'active',
              tasks: { some: { status: { in: ['pending', 'running', 'done'] } } },
            },
          ],
        },
        select: { id: true },
      });
      expect(env.worldWrite.start).toHaveBeenCalledTimes(0);
    });

    it('готового и строящегося хода анализа нет, ждать нечего - строка World failed WORLD_ANALYSIS_MISSING, старта нет', async () => {
      const env = withAnalysis([]);
      await expect(env.handler.handler.run(worldTask, ctx)).resolves.toEqual({ kind: 'done' });
      expect(env.worldWrite.start).toHaveBeenCalledTimes(0);
      expect(env.tx.contentDraft.create).toHaveBeenCalledTimes(1);
      expect(env.tx.contentDraft.create).toHaveBeenCalledWith(failedRow('WORLD_ANALYSIS_MISSING'));
    });

    it('готовый ход анализа версии (в том числе ручной) - старт мира с ссылкой на язык и запуск', async () => {
      const env = withAnalysis([{ status: 'ready', updatedAt: new Date() }]);
      await expect(env.handler.handler.run(worldTask, ctx)).resolves.toEqual({ kind: 'done' });
      expect(env.worldWrite.start).toHaveBeenCalledTimes(1);
      expect(env.worldWrite.start).toHaveBeenCalledWith('v-fr', undefined, 'u1', link);
      expect(env.prisma.llmOperation.findFirst).toHaveBeenCalledTimes(0);
      expect(env.summaryWrite.start).toHaveBeenCalledTimes(0);
      expect(env.analysisWrite.start).toHaveBeenCalledTimes(0);
      expect(env.tasks.completeOperation).toHaveBeenCalledTimes(1);
    });

    it('временный отказ: окно от позднего из создания операции и готовности анализа (F08 | F08-9b-1, 3)', async () => {
      const old = new Date(Date.now() - SEO_CORE_WAIT_MS - AUTOSTART_RETRY_WINDOW_MS - 1000);
      const operation = (createdAt: Date) => ({ createdById: 'u1', status: 'active', createdAt });
      // Операция старая, анализ готов только что - окно от анализа.
      const late = withAnalysis([{ status: 'ready', updatedAt: new Date() }]);
      late.prisma.llmOperation.findUnique.mockResolvedValueOnce(operation(old));
      late.worldWrite.start.mockRejectedValueOnce(llmModelsUnavailable());
      await expect(late.handler.handler.run(worldTask, ctx)).resolves.toMatchObject({
        kind: 'wait',
        reason: 'LLM_MODELS_UNAVAILABLE',
      });
      expect(late.tasks.failOperation).toHaveBeenCalledTimes(0);

      // Готовый ручной анализ давний, операция свежая - окно от операции: повтор, а не FAILED.
      const manual = withAnalysis([{ status: 'ready', updatedAt: old }]);
      manual.worldWrite.start.mockRejectedValueOnce(llmModelsUnavailable());
      await expect(manual.handler.handler.run(worldTask, ctx)).resolves.toMatchObject({
        kind: 'wait',
        reason: 'LLM_MODELS_UNAVAILABLE',
      });
      expect(manual.tasks.failOperation).toHaveBeenCalledTimes(0);

      // Оба давние - окно вышло: операция failed.
      const stale = withAnalysis([{ status: 'ready', updatedAt: old }]);
      stale.prisma.llmOperation.findUnique.mockResolvedValueOnce(operation(old));
      stale.worldWrite.start.mockRejectedValueOnce(llmModelsUnavailable());
      await expect(stale.handler.handler.run(worldTask, ctx)).resolves.toEqual({ kind: 'done' });
      expect(stale.tasks.failOperation).toHaveBeenCalledTimes(1);
      expect(stale.tasks.failOperation).toHaveBeenCalledWith('auto1');
    });

    it.each([
      ['ready', 'AUTOSTART_SKIPPED_EXISTING'],
      ['building', 'AUTOSTART_SKIPPED_IN_PROGRESS'],
    ])(
      'живой ход мира версии (%s) главнее «нет анализа»: пропуск с причиной, строки хода нет, анализ не читается',
      async (status, reason) => {
        const env = setup();
        // Первое чтение - ход мира языка (нет), второе - живой ход мира версии.
        env.prisma.contentDraft.findFirst
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ status });
        await expect(env.handler.handler.run(worldTask, ctx)).resolves.toEqual({ kind: 'done' });
        expect(env.prisma.contentDraft.findFirst).toHaveBeenCalledTimes(2);
        expect(env.prisma.contentDraft.findFirst).toHaveBeenNthCalledWith(2, {
          where: {
            bookVersionId: 'v-fr',
            kind: 'world_write',
            status: { in: ['building', 'ready'] },
          },
          select: { status: true },
        });
        expect(env.prisma.contentDraft.findMany).toHaveBeenCalledTimes(0);
        expect(env.worldWrite.start).toHaveBeenCalledTimes(0);
        expect(env.tx.contentDraft.create).toHaveBeenCalledTimes(0);
        expect(env.tx.llmOperation.update).toHaveBeenCalledTimes(1);
        expect(env.tx.llmOperation.update).toHaveBeenCalledWith({
          where: { id: 'auto1' },
          data: { skipReason: reason },
        });
      },
    );

    it('отказ старта мира (нет героя main) - строка failed с причиной старта', async () => {
      const env = withAnalysis([{ status: 'ready', updatedAt: new Date() }]);
      env.worldWrite.start.mockRejectedValueOnce(llmTaskConflict('WORLD_ANALYSIS_MISSING', 'x'));
      await env.handler.handler.run(worldTask, ctx);
      expect(env.tx.contentDraft.create).toHaveBeenCalledTimes(1);
      expect(env.tx.contentDraft.create).toHaveBeenCalledWith(failedRow('WORLD_ANALYSIS_MISSING'));
    });
  });
});

/**
 * Сборка SEO-ядра перед разделами (`F09-8`; решения арбитра `F09 | F09-8`, Q2, Q8): ждать только
 * `active` операцию сборки и не дольше 30 минут от создания своей операции.
 */
describe('ContentAutostartHandler: SEO-ядро перед разделами (F09-8)', () => {
  const MINUTE = 60_000;
  const operation = (ageMs: number) => ({
    createdById: 'u1',
    status: 'active',
    createdAt: new Date(Date.now() - ageMs),
  });
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it.each([CONTENT_AUTOSTART_TASK_KIND, ANALYSIS_AUTOSTART_TASK_KIND, WORLD_AUTOSTART_TASK_KIND])(
    '%s: сборка идёт, 29 минут - wait без старта и без закрытия операции',
    async (kind) => {
      const env = setup();
      env.seoOperation.mockResolvedValue({ id: 'seo-op' });
      env.prisma.llmOperation.findUnique.mockResolvedValueOnce(operation(29 * MINUTE));
      const result = await env.handler.handler.run({ ...task, kind } as LlmTask, ctx);
      expect(result).toMatchObject({ kind: 'wait', reason: SECTION_AUTOSTART_WAITS_FOR_SEO_CORE });
      for (const writer of [env.summaryWrite, env.analysisWrite, env.worldWrite]) {
        expect(writer.start).toHaveBeenCalledTimes(0);
      }
      expect(env.tasks.completeOperation).toHaveBeenCalledTimes(0);
    },
  );

  it('ожидание - только active операция сборки версии: пауза, отказ и отмена старт не держат', async () => {
    const env = setup();
    await env.handler.handler.run(task, ctx);
    expect(env.seoOperation).toHaveBeenCalledTimes(1);
    expect(env.seoOperation).toHaveBeenCalledWith({
      where: {
        bookVersionId: 'v-fr',
        kind: 'draft',
        contentKind: 'seo_core_write',
        status: 'active',
        tasks: { some: { status: { in: ['pending', 'running', 'done'] } } },
      },
      select: { id: true },
    });
    expect(env.summaryWrite.start).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(0);
  });

  it('31 минута, сборка ещё идёт - старт без ядра со строкой в журнале', async () => {
    const env = setup();
    env.seoOperation.mockResolvedValue({ id: 'seo-op' });
    env.seoCore.findUnique.mockResolvedValueOnce(null);
    env.prisma.llmOperation.findUnique.mockResolvedValueOnce(operation(31 * MINUTE));
    await expect(env.handler.handler.run(task, ctx)).resolves.toEqual({ kind: 'done' });
    expect(env.summaryWrite.start).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('still building after the wait');
  });

  it('сборка не удалась (операции нет, ядра нет) - старт сразу, причина в журнале', async () => {
    const env = setup();
    env.seoCore.findUnique.mockResolvedValueOnce({ builtAt: null });
    await env.handler.handler.run(task, ctx);
    expect(env.summaryWrite.start).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.map((c) => c[0] as string)).toEqual([
      expect.stringContaining('not built'),
    ]);
  });

  // Ревью F09-8 круг 3: воркер брошенный шаг не повторяет - одна осечка базы сняла бы автозапуск.
  // Срок: у разделов ожидание ядра и окно повторов, у самой сборки - только окно (R13).
  it.each([
    [CONTENT_AUTOSTART_TASK_KIND, SEO_CORE_WAIT_MS + AUTOSTART_RETRY_WINDOW_MS],
    [ANALYSIS_AUTOSTART_TASK_KIND, SEO_CORE_WAIT_MS + AUTOSTART_RETRY_WINDOW_MS],
    [SEO_CORE_AUTOSTART_TASK_KIND, AUTOSTART_RETRY_WINDOW_MS],
  ])('%s: сбой базы при опросе - повтор; после срока - наружу', async (kind, limitMs) => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const env = setup();
    const failure = new Error('pool timeout');
    env.prisma.translationRunLanguage.findUnique.mockRejectedValue(failure);
    const aged = (ms: number) =>
      ({ ...task, kind, createdAt: new Date(Date.now() - ms) }) as LlmTask;
    await expect(env.handler.handler.run(aged(limitMs - MINUTE), ctx)).resolves.toMatchObject({
      kind: 'wait',
      reason: 'STEP_ERROR',
    });
    await expect(env.handler.handler.run(aged(limitMs + MINUTE), ctx)).rejects.toBe(failure);
    const lost = new LlmTaskLeaseLostError('t1');
    env.prisma.translationRunLanguage.findUnique.mockRejectedValue(lost);
    await expect(env.handler.handler.run(aged(0), ctx)).rejects.toBe(lost);
    error.mockRestore();
  });

  // LEGACY-512: мир ждёт анализ без срока, окно от создания задачи к первой осечке уже прошло.
  it('мир позже окна: сбой базы после исправного опроса - повтор, второй подряд - наружу', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const env = setup();
    const failure = new Error('pool timeout');
    env.prisma.translationRunLanguage.findUnique.mockRejectedValue(failure);
    const old = new Date(Date.now() - SEO_CORE_WAIT_MS - AUTOSTART_RETRY_WINDOW_MS - MINUTE);
    const world = (lastError: string | null) =>
      ({ ...task, kind: WORLD_AUTOSTART_TASK_KIND, createdAt: old, lastError }) as LlmTask;
    // Ожидание анализа и временный отказ старта после готового анализа.
    for (const last of [WORLD_AUTOSTART_WAITS_FOR_ANALYSIS, 'LLM_MODELS_UNAVAILABLE']) {
      await expect(env.handler.handler.run(world(last), ctx)).resolves.toMatchObject({
        kind: 'wait',
        reason: 'STEP_ERROR',
      });
    }
    await expect(env.handler.handler.run(world('STEP_ERROR'), ctx)).rejects.toBe(failure);
    // Остальные виды срок не продлевают.
    for (const kind of [CONTENT_AUTOSTART_TASK_KIND, SEO_CORE_AUTOSTART_TASK_KIND]) {
      const other = { ...world('WAITS'), kind } as LlmTask;
      await expect(env.handler.handler.run(other, ctx)).rejects.toBe(failure);
    }
    error.mockRestore();
  });

  it('ожидание окно повторов не съедает: временный отказ на 80-й минуте - повтор', async () => {
    const env = setup();
    env.prisma.llmOperation.findUnique.mockResolvedValueOnce(operation(80 * MINUTE));
    env.summaryWrite.start.mockRejectedValueOnce(llmModelsUnavailable());
    await expect(env.handler.handler.run(task, ctx)).resolves.toMatchObject({
      kind: 'wait',
      reason: 'LLM_MODELS_UNAVAILABLE',
    });
    expect(env.tasks.failOperation).toHaveBeenCalledTimes(0);
  });

  describe('задача самой сборки', () => {
    const seoTask = { ...task, kind: SEO_CORE_AUTOSTART_TASK_KIND } as LlmTask;

    it('стартует ход ядра со ссылками и себя не ждёт', async () => {
      const env = setup();
      env.seoOperation.mockResolvedValue({ id: 'auto1' });
      await expect(env.handler.handler.run(seoTask, ctx)).resolves.toEqual({ kind: 'done' });
      expect(env.seoCoreWrite.start).toHaveBeenCalledTimes(1);
      expect(env.seoCoreWrite.start).toHaveBeenCalledWith('v-fr', undefined, 'u1', {
        translationRunLanguageId: 'l1',
        translationRunId: 'r1',
      });
      expect(env.seoOperation).toHaveBeenCalledTimes(0);
      expect(env.summaryWrite.start).toHaveBeenCalledTimes(0);
    });

    // Решение `F09 | F09-8` R2: у раздела после окна - операция failed (тест выше), у ядра - строка хода.
    it.each([
      [59, 0],
      [61, 1],
    ])('временный отказ на %s-й минуте - строк failed: %s', async (minutes, rows) => {
      const env = setup();
      env.prisma.llmOperation.findUnique.mockResolvedValueOnce(operation(minutes * MINUTE));
      env.seoCoreWrite.start.mockRejectedValueOnce(llmModelsUnavailable());
      const result = await env.handler.handler.run(seoTask, ctx);
      expect(result.kind).toBe(rows === 0 ? 'wait' : 'done');
      expect(env.tasks.failOperation).toHaveBeenCalledTimes(0);
      expect(
        env.tx.contentDraft.create.mock.calls.map(
          (c) => (c as unknown as [{ data: { failedReason: string } }])[0].data.failedReason,
        ),
      ).toEqual(rows === 0 ? [] : ['LLM_MODELS_UNAVAILABLE']);
    });

    it('сбой задачи после повторов - тоже строка хода failed', async () => {
      const env = setup();
      await env.handler.handler.onFailed?.(seoTask, 'X');
      expect(env.tasks.failOperation).toHaveBeenCalledTimes(0);
      expect(env.tx.contentDraft.create).toHaveBeenCalledTimes(1);
      expect(env.tx.contentDraft.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          kind: 'seo_core_write',
          status: 'failed',
          failedReason: 'STEP_ERROR',
        }) as unknown,
      });
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const broken = setup();
      broken.prisma.translationRunLanguage.findUnique.mockRejectedValueOnce(new Error('db'));
      await broken.handler.handler.onFailed?.(seoTask, 'X');
      expect(broken.tasks.failOperation).toHaveBeenCalledTimes(1);
      expect(error.mock.calls).toEqual([
        ['Autostart operation auto1: failed run not written, Error'],
      ]);
      error.mockRestore();
      const gone = setup(null);
      await gone.handler.handler.onFailed?.(seoTask, 'X');
      expect(gone.tasks.failOperation).toHaveBeenCalledTimes(1);
    });

    // Решение `F09 | F09-8` R13: строка failed новее закрыла бы на вкладке идущую ручную сборку.
    describe.each(['отказ старта', 'сбой задачи'])('%s при живом ходе версии', (path) => {
      it.each([
        ['чужой building', null, 'building', AUTOSTART_SKIPPED_IN_PROGRESS],
        ['чужой ready', null, 'ready', AUTOSTART_SKIPPED_EXISTING],
        ['свой', { id: 'd1' }, 'building', null],
      ])('%s: строки failed нет, операция закрыта', async (_, own, status, skipReason) => {
        const env = setup();
        env.tx.contentDraft.findFirst.mockImplementation(
          ({ where }: { where: { translationRunLanguageId?: string } }) =>
            Promise.resolve(where.translationRunLanguageId === 'l1' ? own : { status }),
        );
        if (path === 'отказ старта') {
          env.seoCoreWrite.start.mockRejectedValueOnce(llmTaskConflict('LLM_CEILING_REACHED', 'x'));
          await env.handler.handler.run(seoTask, ctx);
        } else await env.handler.handler.onFailed?.(seoTask, 'X');
        expect(env.tx.contentDraft.create).toHaveBeenCalledTimes(0);
        expect(env.tasks.failOperation).toHaveBeenCalledTimes(0);
        expect(env.tasks.completeOperation).toHaveBeenCalledTimes(1);
        expect(env.tx.contentDraft.findFirst.mock.calls[0]).toEqual([
          {
            where: { translationRunLanguageId: 'l1', kind: 'seo_core_write' },
            select: { id: true },
          },
        ]);
        expect(env.tx.llmOperation.update.mock.calls).toEqual(
          skipReason ? [[{ where: { id: 'auto1' }, data: { skipReason } }]] : [],
        );
      });
    });

    it('отказ старта - строка хода ядра failed с причиной (видна на вкладке «SEO»)', async () => {
      const env = setup();
      env.seoCoreWrite.start.mockRejectedValueOnce(llmTaskConflict('LLM_CEILING_REACHED', 'x'));
      await env.handler.handler.run(seoTask, ctx);
      expect(env.tx.contentDraft.create).toHaveBeenCalledTimes(1);
      expect(env.tx.contentDraft.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          kind: 'seo_core_write',
          status: 'failed',
          failedReason: 'LLM_CEILING_REACHED',
        }) as unknown,
      });
    });
  });
});
