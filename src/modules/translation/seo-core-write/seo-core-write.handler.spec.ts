import { ContentDraft, LlmTask, Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { LlmService } from '../../llm/llm.service';
import type { LlmTaskService } from '../../llm-worker/llm-task.service';
import type { LlmTaskContext } from '../../llm-worker/llm-task.types';
import { SEO_LEXICONS } from '../../seo-core/lexicon';
import type { SeoBuildInput, SeoCoreService } from '../../seo-core/seo-core.service';
import {
  SEO_CORE_CLASSIFY_STAGE,
  SEO_CORE_EXPAND_STAGE,
  SEO_WRITE_INVALID_RESPONSE,
  SEO_WRITE_STEP_UNKNOWN,
} from './seo-core-write.constants';
import { emptySeoWriteData, readSeoWriteData, SeoWriteData } from './seo-core-write.data';
import { SeoCoreWriteHandler } from './seo-core-write.handler';

/**
 * Шаги хода «Build SEO core» (`F09-3`, `tech.md` §4): одна задача — один шаг; затравка → расширение
 * моделью → чистка → частота (пропуск) → разметка пакетами → запись ядра; ответ не по форме — отказ
 * хода; чужая или кончившаяся строка — операция закрывается без вызовов.
 */
describe('SeoCoreWriteHandler (F09-3)', () => {
  const input: SeoBuildInput = {
    language: 'ru',
    ctx: {
      lexicon: SEO_LEXICONS.ru,
      title: 'обломов',
      altTitles: [],
      author: 'иван гончаров',
      hasReader: true,
      entities: [{ id: 'e-stolz', forms: ['штольц'] }],
      hiddenEntities: [],
    },
    title: 'Обломов',
    author: 'Иван Гончаров',
    altTitles: [],
    year: 1859,
    entities: [{ id: 'e-stolz', key: 'stolz', type: 'character', name: 'Штольц', visible: true }],
    templates: [{ phrase: 'обломов краткое содержание', normalized: 'обломов краткое содержание' }],
  };

  const TASK = { id: 't1', operationId: 'op-1', payload: { draftId: 'd1' } } as unknown as LlmTask;
  const ctx = {
    signal: new AbortController().signal,
    renewLease: jest.fn(),
    callOptions: { beforeAttempt: jest.fn(), signal: new AbortController().signal, taskId: 't1' },
  } as unknown as LlmTaskContext;

  function setup(answers: unknown[], data: SeoWriteData = emptySeoWriteData()) {
    const row = {
      id: 'd1',
      kind: 'seo_core_write',
      status: 'building',
      operationId: 'op-1',
      bookVersionId: 'v1',
      language: 'ru',
      data,
    } as unknown as ContentDraft;
    const prisma = {
      contentDraft: {
        findUnique: jest.fn(() => Promise.resolve({ ...row })),
        updateMany: jest.fn((args: { data: { data?: unknown } }) => {
          if (args.data.data !== undefined) row.data = args.data.data as Prisma.JsonValue;
          return Promise.resolve({ count: row.status === 'building' ? 1 : 0 });
        }),
      },
      seoKeyword: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { phrase: 'обломов диван', normalized: 'обломов диван', origin: 'template' },
          ]),
      },
      bookAnalysis: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const queue = [...answers];
    const llm = {
      callStage: jest.fn(() => {
        const json = queue.shift();
        return Promise.resolve({
          json,
          content: JSON.stringify(json),
          costUsd: new Prisma.Decimal('0.01'),
          model: 'm',
          callId: 'c',
        });
      }),
    };
    const tasks = {
      pauseOperation: jest.fn().mockResolvedValue(undefined),
      completeOperation: jest.fn(async (_id: string, fn?: (tx: unknown) => Promise<void>) => {
        if (fn) await fn(prisma);
      }),
      failOperation: jest.fn(async (_id: string, fn?: (tx: unknown) => Promise<void>) => {
        if (fn) await fn(prisma);
      }),
    };
    const writeTx = {
      contentDraft: {
        update: jest.fn((args: { data: { data: unknown } }) => {
          row.data = args.data.data as Prisma.JsonValue;
          return Promise.resolve({});
        }),
      },
    };
    const seoCore = {
      buildInput: jest.fn().mockResolvedValue(input),
      // Записано строк: новые и перенесённые (`writeBuild` считает сам); отметку шага ход пишет
      // в той же транзакции — `onWritten` получает транзакцию записи ядра.
      writeBuild: jest.fn(
        async (
          _v: string,
          _rows: unknown,
          _cost: unknown,
          run?: { onWritten?: (tx: unknown, n: number) => Promise<void> },
        ): Promise<number | null> => {
          await run?.onWritten?.(writeTx, 2);
          return 2;
        },
      ),
    };
    const handler = new SeoCoreWriteHandler(
      prisma as unknown as PrismaService,
      llm as unknown as LlmService,
      tasks as unknown as LlmTaskService,
      seoCore as unknown as SeoCoreService,
    );
    return { handler, row, prisma, llm, tasks, seoCore, writeTx };
  }

  const classifyAll = (size: number) => ({
    items: Array.from({ length: size }, (_, i) => ({
      n: i + 1,
      tier: 'high',
      exclude: '',
      target: 'analysis',
      intent: 'meaning',
      entity: '',
    })),
  });

  it('walks the six steps one task each and writes the core with the verdicts and the cost', async () => {
    const { handler, row, llm, seoCore, tasks, writeTx } = setup([
      { queries: ['обломов экранизация', 'обломов краткое содержание'] },
      classifyAll(3),
    ]);
    const results: string[] = [];
    for (let i = 0; i < 10; i++) {
      const result = await handler.handler.run(TASK, ctx);
      results.push(result.kind);
      if (result.kind === 'done') break;
    }
    // seed, expand, clean, volume, classify (пакет), classify (закрытие), write
    expect(results).toEqual([
      'continue',
      'continue',
      'continue',
      'continue',
      'continue',
      'continue',
      'done',
    ]);
    expect(llm.callStage.mock.calls.map((c) => (c as unknown[])[1])).toEqual([
      SEO_CORE_EXPAND_STAGE,
      SEO_CORE_CLASSIFY_STAGE,
    ]);
    const data = readSeoWriteData(row.data);
    expect(data.steps.map((s) => [s.name, s.status, s.count])).toEqual([
      ['seed', 'done', 1],
      ['expand', 'done', 2],
      ['clean', 'done', 3],
      ['volume', 'skipped', null],
      ['classify', 'done', 3],
      ['write', 'done', 2],
    ]);
    const [versionId, rows, cost] = seoCore.writeBuild.mock.calls[0] as [
      string,
      Array<{ normalized: string; origin: string; tier: string; model: { target: string } }>,
      Prisma.Decimal,
    ];
    expect(versionId).toBe('v1');
    // незакреплённая строка ядра (`обломов диван`) идёт в ту же разметку
    expect(rows.map((r) => [r.normalized, r.origin, r.tier, r.model.target])).toEqual([
      ['обломов краткое содержание', 'template', 'high', 'analysis'],
      ['обломов экранизация', 'llm', 'high', 'analysis'],
      ['обломов диван', 'template', 'high', 'analysis'],
    ]);
    expect(cost.toString()).toBe('0.02');
    // отметка шага write — в транзакции записи ядра (`onWritten`), а не отдельной записью
    expect(writeTx.contentDraft.update).toHaveBeenCalledTimes(1);
    // конец хода — `ready` вместе с концом операции
    expect(tasks.completeOperation).toHaveBeenCalledWith('op-1', expect.any(Function));
  });

  it('an expansion answer out of form after the remark fails the run and keeps the paid cost', async () => {
    const { handler, row, tasks, prisma } = setup([{ wrong: 1 }, { wrong: 2 }], {
      ...emptySeoWriteData(),
      step: 2,
    });
    expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'done' });
    expect(tasks.failOperation).toHaveBeenCalledWith('op-1', expect.any(Function));
    expect(prisma.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: 'building' },
      data: { status: 'failed', failedReason: SEO_WRITE_INVALID_RESPONSE },
    });
    expect(readSeoWriteData(row.data).costUsd).toBe('0.02');
  });

  it('a classification answer missing a number is retried with a remark, then fails the run', async () => {
    const data = {
      ...emptySeoWriteData(),
      step: 5,
      rows: [
        {
          phrase: 'обломов фильм',
          normalized: 'обломов фильм',
          origin: 'llm' as const,
          tier: null,
          check: false,
          classify: true,
          model: null,
        },
      ],
      batches: 1,
    };
    const { handler, llm, tasks } = setup([classifyAll(0), classifyAll(0)], data);
    await handler.handler.run(TASK, ctx);
    expect(llm.callStage).toHaveBeenCalledTimes(2);
    expect(tasks.failOperation).toHaveBeenCalledTimes(1);
  });

  // Ревью F09-3 круг 1 (tech-lead): неизвестный раздел и намерение в ответе модели — не отказ формы,
  // строка уходит в main_description живым путём через callShaped (`tech.md` §4 шаг 5, Q5).
  it('an unknown section of the model goes to main_description, the batch is not failed', async () => {
    const data = {
      ...emptySeoWriteData(),
      step: 5,
      rows: [
        {
          phrase: 'обломов фильм',
          normalized: 'обломов фильм',
          origin: 'llm' as const,
          tier: null,
          check: false,
          classify: true,
          model: null,
        },
      ],
      batches: 1,
    };
    const answer = {
      items: [{ n: 1, tier: 'huge', exclude: 'maybe', target: 'nowhere', intent: 'x', entity: '' }],
    };
    const { handler, row, llm, tasks } = setup([answer], data);
    expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'continue' });
    expect(llm.callStage).toHaveBeenCalledTimes(1);
    expect(tasks.failOperation).not.toHaveBeenCalled();
    expect(readSeoWriteData(row.data).rows[0]).toMatchObject({
      tier: null,
      model: { target: 'main_description', excludeReason: null, intent: null },
    });
  });

  // Посадка карточки «потолок → пауза»: отказ шага по деньгам ставит операцию на паузу своей
  // причиной (не отказ хода), «Continue» продолжает с сохранённого шага — шаг в данных хода.
  it.each([
    ['LLM_BUDGET_EXCEEDED:operation', 'LIMIT_REACHED'],
    ['LLM_BUDGET_EXCEEDED:ceiling', 'CEILING_REACHED'],
    ['STEP_ERROR', 'STEP_FAILED'],
  ])('a step failure %s pauses the operation with %s', async (reason, pause) => {
    const { handler, tasks } = setup([]);
    await handler.handler.onFailed?.(TASK, reason);
    expect(tasks.pauseOperation).toHaveBeenCalledTimes(1);
    expect(tasks.pauseOperation).toHaveBeenCalledWith('op-1', pause);
    expect(tasks.failOperation).not.toHaveBeenCalled();
  });

  it('«Continue» resumes from the saved step: a paused classification does not redo the expansion', async () => {
    const data = {
      ...emptySeoWriteData(),
      step: 5,
      rows: [
        {
          phrase: 'обломов фильм',
          normalized: 'обломов фильм',
          origin: 'llm' as const,
          tier: null,
          check: false,
          classify: true,
          model: null,
        },
      ],
      batches: 1,
    };
    const { handler, llm } = setup([classifyAll(1)], data);
    await handler.handler.run(TASK, ctx);
    expect(llm.callStage).toHaveBeenCalledTimes(1);
    expect((llm.callStage.mock.calls[0] as unknown[])[1]).toBe(SEO_CORE_CLASSIFY_STAGE);
  });

  it.each([
    ['a row of another operation', { operationId: 'op-2' }],
    ['a discarded row', { status: 'discarded' }],
    ['a row of another kind', { kind: 'world_write' }],
  ])('%s: the operation is closed, no model call', async (_, over) => {
    const { handler, prisma, llm, tasks, seoCore } = setup([]);
    prisma.contentDraft.findUnique.mockResolvedValueOnce({
      id: 'd1',
      kind: 'seo_core_write',
      status: 'building',
      operationId: 'op-1',
      ...over,
    } as never);
    expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'done' });
    expect(tasks.completeOperation).toHaveBeenCalledWith('op-1');
    expect(llm.callStage).not.toHaveBeenCalled();
    expect(seoCore.writeBuild).not.toHaveBeenCalled();
  });

  // Ревью F09-3 (books-data): запись ядра идёт с проверкой «ход ещё строится этой операцией»
  // под замком строки хода; отменённый ход ядро не пишет и не становится готовым.
  it('write: the core write checks the run under its row lock; a discarded run is not finished', async () => {
    const { handler, seoCore, tasks, writeTx } = setup([], { ...emptySeoWriteData(), step: 6 });
    seoCore.writeBuild.mockResolvedValueOnce(null);
    expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'done' });
    const owns = (
      (seoCore.writeBuild.mock.calls[0] as unknown[])[3] as {
        owns: (tx: unknown) => Promise<boolean>;
      }
    ).owns;
    const tx = { $queryRaw: jest.fn().mockResolvedValue([]) };
    await expect(owns(tx)).resolves.toBe(false);
    const sql = (tx.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray])[0].join('?');
    expect(sql).toContain('FOR UPDATE');
    expect(sql).toContain(`"status" = 'building'`);
    // параметры: строка хода и его операция — чужая операция ядро не пишет
    expect((tx.$queryRaw.mock.calls[0] as unknown[]).slice(1)).toEqual(['d1', 'op-1']);
    expect(sql).toContain('"operationId" =');
    tx.$queryRaw.mockResolvedValueOnce([{ id: 'd1' }]);
    await expect(owns(tx)).resolves.toBe(true);
    expect(writeTx.contentDraft.update).not.toHaveBeenCalled();
    // ход не стал готовым: операция закрыта без записи `ready`
    expect(tasks.completeOperation).toHaveBeenCalledWith('op-1');
  });

  // Решение `F09 | F09-3 круг 3`: обрыв между записью ядра (с отметкой шага) и концом хода — повтор
  // задачи только закрывает ход, ядро второй раз не пишется, ход не падает.
  it('a retry after the core write only finishes the run, once, without writing again', async () => {
    const { handler, seoCore, tasks, prisma } = setup([], { ...emptySeoWriteData(), step: 7 });
    expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'done' });
    expect(seoCore.writeBuild).not.toHaveBeenCalled();
    expect(tasks.failOperation).not.toHaveBeenCalled();
    expect(tasks.completeOperation).toHaveBeenCalledTimes(1);
    expect(prisma.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: 'building', operationId: 'op-1' },
      data: { status: 'ready', waitingFor: null },
    });
  });

  it('a step outside the run fails it instead of looping', async () => {
    const { handler, tasks, prisma } = setup([], { ...emptySeoWriteData(), step: 42 });
    expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'done' });
    expect(tasks.failOperation).toHaveBeenCalledTimes(1);
    expect(prisma.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: 'building' },
      data: { status: 'failed', failedReason: SEO_WRITE_STEP_UNKNOWN },
    });
  });

  it('expansion prompt: empty themes and characters are NONE blocks, not missing ones', async () => {
    const { handler, llm, seoCore } = setup([{ queries: [] }], { ...emptySeoWriteData(), step: 2 });
    seoCore.buildInput.mockResolvedValueOnce({ ...input, entities: [] });
    await handler.handler.run(TASK, ctx);
    const messages = (llm.callStage.mock.calls[0] as unknown[])[2] as Array<{ content: string }>;
    expect(messages[1].content).toContain('<<<THEMES\nNONE\nTHEMES>>>');
    expect(messages[1].content).toContain('<<<CHARACTERS\nNONE\nCHARACTERS>>>');
  });
});
