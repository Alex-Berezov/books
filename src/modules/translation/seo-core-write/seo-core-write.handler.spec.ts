import { ContentDraft, Language, LlmTask, Prisma } from '@prisma/client';
import { hasSeoRegion } from '../../seo-core/regions';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { LlmService } from '../../llm/llm.service';
import type { LlmTaskService } from '../../llm-worker/llm-task.service';
import type { LlmTaskContext } from '../../llm-worker/llm-task.types';
import { SEO_LEXICONS } from '../../seo-core/lexicon';
import type { DataForSeoClient } from '../../seo-core/providers/dataforseo.client';
import type { GscClient } from '../../seo-core/providers/gsc.client';
import {
  SEO_PROVIDER_FAILED,
  SeoProviderError,
  SeoProviderInterrupted,
} from '../../seo-core/providers/provider-http';
import type { SeoProvidersConfig } from '../../seo-core/providers/seo-providers.config';
import type { SeoBuildInput, SeoCoreService } from '../../seo-core/seo-core.service';
import {
  SEO_CORE_CLASSIFY_STAGE,
  SEO_CORE_EXPAND_STAGE,
  SEO_WRITE_INVALID_RESPONSE,
  SEO_VOLUME_NO_REGION_NOTE,
  SEO_WRITE_STEP_UNKNOWN,
} from './seo-core-write.constants';
import {
  emptySeoWriteData,
  readSeoWriteData,
  SeoWriteData,
  seoWriteDataJson,
  volumeSourceOf,
} from './seo-core-write.data';
import { SeoCoreWriteHandler } from './seo-core-write.handler';

/** Вызов сырого запроса со вложенным `Prisma.sql` — одним текстом с `?` и плоскими значениями. */
function flatSql(call: readonly unknown[]): { sql: string; values: unknown[] } {
  const [strings, ...values] = call as [TemplateStringsArray, ...unknown[]];
  const { sql, values: flat } = Prisma.sql(strings, ...values);
  return { sql, values: flat };
}

/**
 * Шаги хода «Build SEO core» (`F09-3`, `tech.md` §4): одна задача — один шаг; затравка → расширение
 * моделью → чистка → частота (пропуск) → разметка пакетами → запись ядра; ответ не по форме — отказ
 * хода; чужая или кончившаяся строка — операция закрывается без вызовов.
 */
describe('SeoCoreWriteHandler (F09-3)', () => {
  const input: SeoBuildInput = {
    language: 'en',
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
    bookPath: '/ru/book/oblomov',
    entities: [{ id: 'e-stolz', key: 'stolz', type: 'character', name: 'Штольц', visible: true }],
    templates: [{ phrase: 'обломов краткое содержание', normalized: 'обломов краткое содержание' }],
  };

  const TASK = { id: 't1', operationId: 'op-1', payload: { draftId: 'd1' } } as unknown as LlmTask;
  const ctx = {
    signal: new AbortController().signal,
    renewLease: jest.fn(),
    callOptions: { beforeAttempt: jest.fn(), signal: new AbortController().signal, taskId: 't1' },
  } as unknown as LlmTaskContext;

  interface ProviderSetup {
    dataForSeo?: { volumes?: jest.Mock; suggestions?: jest.Mock };
    gsc?: { queriesForPages: jest.Mock };
    locked?: Array<{ phrase: string }>;
    /** Нормализованные фразы ядра версии (резерв подсказок, X5). */
    core?: string[];
    isVolumeRecent?: boolean;
    /** Язык версии; по умолчанию `en` — у него есть регион DataForSEO. */
    language?: SeoBuildInput['language'];
  }

  function setup(
    answers: unknown[],
    data: SeoWriteData = emptySeoWriteData(),
    providerSetup: ProviderSetup = {},
  ) {
    const row = {
      id: 'd1',
      kind: 'seo_core_write',
      status: 'building',
      operationId: 'op-1',
      bookVersionId: 'v1',
      language: providerSetup.language ?? 'en',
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
        findMany: jest.fn((args: { where: { editorLocked?: boolean } }) =>
          Promise.resolve(
            args.where.editorLocked === undefined
              ? (providerSetup.core ?? []).map((normalized) => ({ normalized }))
              : args.where.editorLocked
                ? (providerSetup.locked ?? [])
                : [{ phrase: 'обломов диван', normalized: 'обломов диван', origin: 'template' }],
          ),
        ),
      },
      bookAnalysis: { findUnique: jest.fn().mockResolvedValue(null) },
      // «База» для двух записей сырым SQL: `persist` (данные хода целиком + своя разница трат,
      // круг 5 X2) и атомарная прибавка трат прерванного шага (W1, круг 4).
      $executeRaw: jest.fn((sql: TemplateStringsArray, ...values: unknown[]) => {
        const current = readSeoWriteData(row.data);
        if (row.status !== 'building') return Promise.resolve(0);
        if (sql.join('?').includes('jsonb_build_object')) {
          const [json, delta] = values as [string, string];
          row.data = seoWriteDataJson({
            ...readSeoWriteData(JSON.parse(json) as Prisma.JsonValue),
            providerCostUsd: new Prisma.Decimal(current.providerCostUsd).add(delta).toString(),
          }) as Prisma.JsonValue;
          return Promise.resolve(1);
        }
        row.data = seoWriteDataJson({
          ...current,
          providerCostUsd: new Prisma.Decimal(current.providerCostUsd)
            .add(values[0] as string)
            .toString(),
        }) as Prisma.JsonValue;
        return Promise.resolve(1);
      }),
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
    // Транзакция записи ядра: отметка шага — `persistSeoRun` сырым SQL (X2, ревью круг 6).
    const writeTx = {
      $executeRaw: jest.fn((_sql: TemplateStringsArray, json: string) => {
        row.data = JSON.parse(json) as Prisma.JsonValue;
        return Promise.resolve(1);
      }),
    };
    const seoCore = {
      buildInput: jest
        .fn()
        .mockResolvedValue({ ...input, language: providerSetup.language ?? input.language }),
      isVolumeRecent: jest.fn().mockResolvedValue(providerSetup.isVolumeRecent ?? false),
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
    const keys = providerSetup.dataForSeo ? { login: 'dfs-login', password: 'dfs-password' } : null;
    const providers = {
      dataForSeo: jest.fn(() => keys),
      dataForSeoFor: jest.fn((language: Language) => (hasSeoRegion(language) ? keys : null)),
      gsc: jest.fn(() =>
        providerSetup.gsc
          ? {
              clientEmail: 'sa@x.iam.gserviceaccount.com',
              privateKey: 'pk',
              siteUrl: 'sc-domain:x',
            }
          : null,
      ),
    };
    const dataForSeo = {
      volumes: providerSetup.dataForSeo?.volumes ?? jest.fn(),
      suggestions: providerSetup.dataForSeo?.suggestions ?? jest.fn(),
    };
    const gsc = { queriesForPages: providerSetup.gsc?.queriesForPages ?? jest.fn() };
    const handler = new SeoCoreWriteHandler(
      prisma as unknown as PrismaService,
      llm as unknown as LlmService,
      tasks as unknown as LlmTaskService,
      seoCore as unknown as SeoCoreService,
      providers as unknown as SeoProvidersConfig,
      dataForSeo as unknown as DataForSeoClient,
      gsc as unknown as GscClient,
    );
    return { handler, row, prisma, llm, tasks, seoCore, writeTx, dataForSeo, gsc };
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
    expect(writeTx.$executeRaw).toHaveBeenCalledTimes(1);
    // конец хода — `ready` вместе с концом операции
    expect(tasks.completeOperation).toHaveBeenCalledTimes(1);
    expect(tasks.completeOperation).toHaveBeenCalledWith('op-1', expect.any(Function));
  });

  it('an expansion answer out of form after the remark fails the run and keeps the paid cost', async () => {
    const { handler, row, tasks, prisma } = setup([{ wrong: 1 }, { wrong: 2 }], {
      ...emptySeoWriteData(),
      step: 2,
    });
    expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'done' });
    expect(tasks.failOperation).toHaveBeenCalledTimes(1);
    expect(tasks.failOperation).toHaveBeenCalledWith('op-1', expect.any(Function));
    // трата сохранена до отказа (`persist` сырым SQL), затем строка хода — `failed` (один раз каждое)
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(prisma.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.contentDraft.updateMany).toHaveBeenLastCalledWith({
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
      model: { target: null, excludeReason: null, intent: null },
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
    expect(tasks.completeOperation).toHaveBeenCalledTimes(1);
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
    const flat = flatSql(tx.$queryRaw.mock.calls[0] as unknown[]);
    const sql = flat.sql;
    expect(sql).toContain('FOR UPDATE');
    expect(sql).toContain(`"status" = 'building'`);
    // параметры: строка хода и его операция — чужая операция ядро не пишет
    expect(flat.values).toEqual(['d1', 'op-1']);
    expect(sql).toContain('"operationId" =');
    tx.$queryRaw.mockResolvedValueOnce([{ id: 'd1' }]);
    await expect(owns(tx)).resolves.toBe(true);
    expect(writeTx.$executeRaw).not.toHaveBeenCalled();
    // ход не стал готовым: операция закрыта без записи `ready`
    expect(tasks.completeOperation).toHaveBeenCalledTimes(1);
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

  // Хвост F09-3 (решение `F09 | F09-4 круг 1` R2): шаг записи отмечает себя транзакцией и числом,
  // которые дал `onWritten`, и сдвигает номер шага за последний (7) — повтор после обрыва только
  // закрывает ход.
  it('write: onWritten marks the step with its own transaction and count, the step moves to 7', async () => {
    const { handler, row, prisma, seoCore, writeTx } = setup([], {
      ...emptySeoWriteData(),
      step: 6,
    });
    seoCore.writeBuild.mockImplementationOnce(
      async (
        _v: string,
        _rows: unknown,
        _cost: unknown,
        run?: { onWritten?: (tx: unknown, n: number) => Promise<void> },
      ) => {
        await run?.onWritten?.(writeTx, 5);
        return 5;
      },
    );
    expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'done' });
    expect(writeTx.$executeRaw).toHaveBeenCalledTimes(1);
    const flat = flatSql(writeTx.$executeRaw.mock.calls[0] as unknown as [TemplateStringsArray]);
    const [json, delta, , id, operationId] = flat.values as [
      string,
      string,
      unknown,
      string,
      string,
    ];
    // та же запись, что `persist`: траты прибавкой разницы, под условием «ход этой операции»
    expect(flat.sql).toContain('jsonb_build_object');
    expect(flat.sql).toContain(`"status" = 'building' AND "operationId" = ?`);
    expect([delta, id, operationId]).toEqual(['0', 'd1', 'op-1']);
    const marked = readSeoWriteData(JSON.parse(json));
    expect(marked.step).toBe(7);
    expect(marked.steps.find((s) => s.name === 'write')).toMatchObject({
      status: 'done',
      count: 5,
    });
    // отметка — не мимо транзакции записи: строку хода пишет только конец хода
    expect(prisma.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(readSeoWriteData(row.data).step).toBe(7);
  });

  it('a step outside the run fails it instead of looping', async () => {
    const { handler, tasks, prisma } = setup([], { ...emptySeoWriteData(), step: 42 });
    expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'done' });
    expect(tasks.failOperation).toHaveBeenCalledTimes(1);
    expect(prisma.contentDraft.updateMany).toHaveBeenCalledTimes(1);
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
  describe('F09-4: GSC, DataForSEO suggestions and volume', () => {
    const volumesOf = jest.fn((_c: unknown, phrases: string[]) =>
      Promise.resolve({
        // первая фраза без числа, у остальных число — длина фразы (точное значение в проверках)
        volumes: new Map(phrases.map((p, i) => [p, i === 0 ? null : p.length])),
        asked: phrases.length,
        costUsd: new Prisma.Decimal('0.15'),
        failedRegions: [],
        failure: null,
      }),
    );
    const buildRow = (phrase: string) => ({
      phrase,
      normalized: phrase,
      origin: 'llm' as const,
      tier: null,
      check: false,
      classify: true,
      model: null,
    });

    it('expand is model → GSC → suggestions, one task each; volume measures build and locked rows', async () => {
      const suggestions = jest.fn().mockResolvedValue({
        phrases: ['обломов отзывы', 'Обломов  отзывы', ''],
        costUsd: new Prisma.Decimal('0.02'),
      });
      const queriesForPages = jest.fn().mockResolvedValue([
        {
          query: 'штольц',
          page: 'https://bibliaris.com/ru/book/oblomov/wiki/stolz',
          impressions: 12,
          clicks: 2,
          position: 3,
        },
      ]);
      const { handler, row, seoCore, gsc, dataForSeo } = setup(
        [{ queries: ['обломов экранизация', 'обломов краткое содержание'] }, classifyAll(5)],
        emptySeoWriteData(),
        {
          dataForSeo: { volumes: volumesOf, suggestions },
          gsc: { queriesForPages },
          locked: [{ phrase: 'обломов гончаров' }],
        },
      );
      const results: string[] = [];
      for (let i = 0; i < 15; i++) {
        const result = await handler.handler.run(TASK, ctx);
        results.push(result.kind);
        if (result.kind === 'done') break;
      }
      // seed, expand×3 (модель, GSC, подсказки), clean, volume, classify×2, write
      expect(results).toHaveLength(9);
      expect(gsc.queriesForPages).toHaveBeenCalledTimes(1);
      expect(gsc.queriesForPages).toHaveBeenCalledWith(expect.anything(), '/ru/book/oblomov', {
        beforeAttempt: ctx.renewLease,
        signal: ctx.signal,
      });
      expect(dataForSeo.suggestions).toHaveBeenCalledTimes(1);
      expect(dataForSeo.suggestions).toHaveBeenCalledWith(
        expect.anything(),
        ['Обломов Иван Гончаров', 'Обломов'],
        'en',
        100,
        { beforeAttempt: ctx.renewLease, signal: ctx.signal },
      );
      expect(dataForSeo.volumes).toHaveBeenCalledTimes(1);
      const measuredPhrases = (dataForSeo.volumes.mock.calls[0] as unknown[])[1] as string[];
      expect(measuredPhrases).toEqual(
        expect.arrayContaining(['штольц', 'обломов отзывы', 'обломов диван', 'обломов гончаров']),
      );
      const data = readSeoWriteData(row.data);
      expect(data.steps.map((st) => [st.name, st.status, st.count])).toEqual([
        ['seed', 'done', 1],
        ['expand', 'done', 4],
        ['clean', 'done', 5],
        ['volume', 'done', measuredPhrases.length - 1],
        ['classify', 'done', 5],
        ['write', 'done', 2],
      ]);
      expect(data.providerCostUsd).toBe('0.17');
      const call = seoCore.writeBuild.mock.calls[0] as unknown[];
      const rows = call[1] as Array<{ normalized: string; origin: string }>;
      expect(rows.map((r) => [r.normalized, r.origin])).toEqual(
        expect.arrayContaining([
          ['штольц', 'gsc'],
          ['обломов отзывы', 'dataforseo'],
        ]),
      );
      const measure = call[4] as {
        volumes: Map<string, number | null>;
        gsc: Array<{ normalized: string; hint: unknown }>;
      };
      expect(measure.volumes.get('обломов гончаров')).toBe('обломов гончаров'.length);
      expect(call[4]).toMatchObject({ volumeSource: 'dataforseo' });
      expect(measure.gsc).toEqual([
        expect.objectContaining({
          normalized: 'штольц',
          hint: { target: 'world_entity', worldEntityId: 'e-stolz' },
        }),
      ]);
    });

    // F09-8, хвост F09-4: прибавка прерванного шага пришла после чтения задачи - в цену ядра идёт
    // значение строки хода под замком, а не прочитанное задачей.
    it('the write step takes the DataForSEO cost from the locked run row, not from the task read', async () => {
      const { handler, seoCore, row } = setup([], {
        ...emptySeoWriteData(),
        step: 6,
        providerCostUsd: '0.1',
      });
      await handler.handler.run(TASK, ctx);
      const hooks = (seoCore.writeBuild.mock.calls[0] as unknown[])[3] as {
        providerCostUsd: (tx: unknown) => Promise<Prisma.Decimal>;
      };
      const findUniqueOrThrow = jest.fn().mockResolvedValue({
        data: { ...emptySeoWriteData(), step: 6, providerCostUsd: '0.175' },
      });
      const cost = await hooks.providerCostUsd({ contentDraft: { findUniqueOrThrow } });
      expect(cost.toString()).toBe('0.175');
      expect(findUniqueOrThrow).toHaveBeenCalledTimes(1);
      expect(findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: row.id },
        select: { data: true },
      });
    });

    // Решения `F09 | F09-8` R3, R5: когда получен ответ GSC и была ли сумма без одной из стран.
    it('the write step passes the time of the GSC answer and a failed region', async () => {
      const measureOf = async (data: object) => {
        const { handler, row, seoCore } = setup([], { ...emptySeoWriteData(), step: 6, ...data });
        Object.assign(row, { createdAt: new Date('2026-11-01T00:00:00.000Z') });
        await handler.handler.run(TASK, ctx);
        return (seoCore.writeBuild.mock.calls[0] as unknown[])[4];
      };
      const steps = emptySeoWriteData().steps.map((s) =>
        s.name === 'volume' ? { ...s, note: 'volume_partial,volume_region_failed:Portugal' } : s,
      );
      expect(await measureOf({ gscAt: '2026-11-20T00:00:00.000Z', steps })).toMatchObject({
        gscAt: new Date('2026-11-20T00:00:00.000Z'),
        hasFailedRegion: true,
      });
      // Ход до F09-8 времени запроса не хранит — старт хода.
      expect(await measureOf({})).toMatchObject({
        gscAt: new Date('2026-11-01T00:00:00.000Z'),
        hasFailedRegion: false,
      });
    });

    // F09-8 (решение `F09 | F09-8` Q4): не чаще 90 дней - ни частоты, ни подсказок.
    it('a recent volume: nothing is paid, the step is done with a note and keeps the volume source', async () => {
      const volume = setup(
        [],
        { ...emptySeoWriteData(), step: 4, rows: [buildRow('обломов фильм')] },
        { dataForSeo: {}, isVolumeRecent: true },
      );
      // Срок - от создания хода: вышел за время паузы - оплаты, которой нет в оценке, не будет.
      const createdAt = new Date('2026-11-01T00:00:00.000Z');
      Object.assign(volume.row, { createdAt });
      expect(await volume.handler.handler.run(TASK, ctx)).toEqual({ kind: 'continue' });
      expect(volume.seoCore.isVolumeRecent.mock.calls).toEqual([
        [volume.row.bookVersionId, createdAt],
      ]);
      expect(volume.dataForSeo.volumes).not.toHaveBeenCalled();
      const data = readSeoWriteData(volume.row.data);
      expect(data.steps[3]).toMatchObject({ status: 'done', count: 0, note: 'volume_recent' });
      expect(data.volumes).toBeNull();
      expect(volumeSourceOf(data)).toBeNull();
      const suggest = setup(
        [],
        { ...emptySeoWriteData(), step: 2, expanded: [], gscDone: true },
        { dataForSeo: {}, isVolumeRecent: true },
      );
      Object.assign(suggest.row, { createdAt });
      await suggest.handler.handler.run(TASK, ctx);
      expect(suggest.seoCore.isVolumeRecent.mock.calls).toEqual([
        [suggest.row.bookVersionId, createdAt],
      ]);
      expect(suggest.dataForSeo.suggestions).not.toHaveBeenCalled();
      expect(readSeoWriteData(suggest.row.data)).toMatchObject({ step: 3, suggested: [] });
    });

    it('providers off: no provider call, volume skipped, the core is written without a measure', async () => {
      const { handler, row, dataForSeo, gsc } = setup([], {
        ...emptySeoWriteData(),
        step: 4,
        rows: [buildRow('обломов фильм')],
      });
      expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'continue' });
      expect(readSeoWriteData(row.data).steps[3]).toMatchObject({ status: 'skipped', count: null });
      expect(dataForSeo.volumes).not.toHaveBeenCalled();
      expect(gsc.queriesForPages).not.toHaveBeenCalled();
      const write = setup([], { ...emptySeoWriteData(), step: 6 });
      await write.handler.handler.run(TASK, ctx);
      const measure = (write.seoCore.writeBuild.mock.calls[0] as unknown[])[4];
      expect(measure).toMatchObject({ volumes: null, gsc: null });
    });

    // R4 (решение `F09 | F09-4 круг 1`): потолок не тупик — мерится то, что влезает, по приоритету.
    it('volume within the U6 ceiling: template rows first, then pinned, the rest unmeasured with a note', async () => {
      const volumes = jest.fn((_c: unknown, phrases: string[]) =>
        Promise.resolve({
          volumes: new Map(phrases.map((p) => [p, 10] as const)),
          asked: phrases.length,
          costUsd: new Prisma.Decimal('0.075'),
          failedRegions: [],
          failure: null,
        }),
      );
      const many = Array.from({ length: 1500 }, (_, i) => buildRow(`обломов вопрос ${i}`));
      const { handler, row } = setup(
        [],
        {
          ...emptySeoWriteData(),
          step: 4,
          rows: [...many, { ...buildRow('обломов краткое содержание'), origin: 'template' }],
          providerCostUsd: '0.2',
        },
        { dataForSeo: { volumes }, locked: [{ phrase: 'Обломов, Гончаров!' }] },
      );
      expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'continue' });
      // остаток 0.10 — одна задача на регион ru: 1000 фраз
      expect(volumes).toHaveBeenCalledTimes(1);
      const sent = (volumes.mock.calls[0] as unknown[])[1] as string[];
      expect(sent).toHaveLength(1000);
      expect(sent.slice(0, 2)).toEqual(['обломов краткое содержание', 'обломов гончаров']);
      const data = readSeoWriteData(row.data);
      expect(data.step).toBe(5);
      expect(data.steps[3]).toMatchObject({ status: 'done', count: 1000, note: 'volume_partial' });
      expect(data.providerCostUsd).toBe('0.275');
    });

    it('no budget left: no paid call, the step is done with the none-fit note', async () => {
      const volumes = jest.fn();
      const { handler, row } = setup(
        [],
        {
          ...emptySeoWriteData(),
          step: 4,
          rows: [buildRow('обломов фильм')],
          providerCostUsd: '0.25',
        },
        { dataForSeo: { volumes } },
      );
      expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'continue' });
      expect(volumes).not.toHaveBeenCalled();
      const data = readSeoWriteData(row.data);
      expect(data.steps[3]).toMatchObject({ status: 'done', count: 0, note: 'volume_none_fit' });
      // V1: ни одной фразы не спросили — частоту ядра не трогаем
      expect(data.volumes).toBeNull();
    });

    // Ревью круг 6: спросили всё, но фразу ответ назвал в другом написании — не «часть не влезла».
    it('every phrase asked, one missing from the answer: no partial note', async () => {
      const volumes = jest.fn((_c: unknown, phrases: string[]) =>
        Promise.resolve({
          volumes: new Map(phrases.slice(1).map((p) => [p, 10] as const)),
          asked: phrases.length,
          costUsd: new Prisma.Decimal('0.075'),
          failedRegions: [],
          failure: null,
        }),
      );
      const { handler, row } = setup(
        [],
        {
          ...emptySeoWriteData(),
          step: 4,
          rows: [
            {
              phrase: 'обломов фильм',
              normalized: 'обломов фильм',
              origin: 'llm',
              tier: null,
              check: false,
              classify: true,
              model: null,
            },
            {
              phrase: 'обломов сон',
              normalized: 'обломов сон',
              origin: 'llm',
              tier: null,
              check: false,
              classify: true,
              model: null,
            },
          ],
        },
        { dataForSeo: { volumes } },
      );
      expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'continue' });
      expect(volumes).toHaveBeenCalledTimes(1);
      const step = readSeoWriteData(row.data).steps[3];
      expect(step.status).toBe('done');
      expect(step.note ?? null).toBeNull();
    });

    // V2 (решение `F09 | F09-4 круг 2`): регион без данных — частичная сумма с пометкой места.
    it('a region that failed its task is named in the step note; the volume source is dataforseo', async () => {
      const volumes = jest.fn().mockResolvedValue({
        volumes: new Map([['обломов фильм', 40]]),
        asked: 1,
        costUsd: new Prisma.Decimal('0.085'),
        failedRegions: ['Portugal'],
        failure: null,
      });
      const { handler, row } = setup(
        [],
        { ...emptySeoWriteData(), step: 4, rows: [buildRow('обломов фильм')] },
        { dataForSeo: { volumes } },
      );
      await handler.handler.run(TASK, ctx);
      const data = readSeoWriteData(row.data);
      expect(data.steps[3]).toMatchObject({
        status: 'done',
        count: 1,
        note: 'volume_region_failed:Portugal',
      });
      expect(volumeSourceOf(data)).toBe('dataforseo');
      // V3: ход передаёт клиенту уже потраченное — потолок сверяется с фактом
      expect(volumes).toHaveBeenCalledTimes(1);
      expect((volumes.mock.calls[0] as unknown[])[4]).toEqual(new Prisma.Decimal(0));
    });

    // W1 (решение `F09 | F09-4 круг 3`): остановка шага — оплаченное в траты свежих данных строки,
    // без пометки отказа; наверх уходит исходная ошибка.
    it('a stop of the step records the paid cost without a note and rethrows the original error', async () => {
      const stop = Object.assign(new Error('aborted'), { name: 'AbortError' });
      const volumes = jest
        .fn()
        .mockRejectedValue(new SeoProviderInterrupted(new Prisma.Decimal('0.075'), stop));
      const { handler, row, prisma } = setup(
        [],
        {
          ...emptySeoWriteData(),
          step: 4,
          rows: [buildRow('обломов фильм')],
          providerCostUsd: '0.1',
        },
        { dataForSeo: { volumes } },
      );
      const error = await handler.handler.run(TASK, ctx).catch((e: unknown) => e);
      expect(error).toBe(stop);
      const data = readSeoWriteData(row.data);
      expect(data.providerCostUsd).toBe('0.175');
      expect(data.steps[3].status).toBe('pending');
      expect(data.steps[3].note ?? null).toBeNull();
      // траты прибавлены одной атомарной записью в базе, без перезаписи остальных данных хода
      const adds = prisma.$executeRaw.mock.calls.filter((c) =>
        c[0].join('?').includes('jsonb_set('),
      );
      expect(adds).toHaveLength(1);
      const flat = flatSql(adds[0] as unknown as [TemplateStringsArray]);
      const [cost, , id, operationId] = flat.values as [string, unknown, string, string];
      expect(flat.sql).toContain('jsonb_set(');
      expect(flat.sql).toContain(`"status" = 'building' AND "operationId" = ?`);
      expect([cost, id, operationId]).toEqual(['0.075', 'd1', 'op-1']);
    });

    // W2: отказ позднего куска — шаг закрыт с замеренным и пометками.
    it('a later chunk failure closes the step with what was measured and both notes', async () => {
      const volumes = jest.fn().mockResolvedValue({
        volumes: new Map([['обломов фильм', 40]]),
        asked: 1,
        costUsd: new Prisma.Decimal('0.15'),
        failedRegions: [],
        failure: 'api.dataforseo.com: HTTP 503',
      });
      const { handler, row } = setup(
        [],
        {
          ...emptySeoWriteData(),
          step: 4,
          rows: [buildRow('обломов фильм'), buildRow('обломов отзывы')],
        },
        { dataForSeo: { volumes } },
      );
      expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'continue' });
      const data = readSeoWriteData(row.data);
      expect(data.steps[3]).toMatchObject({
        status: 'done',
        count: 1,
        note: 'volume_partial,volume_provider_failed',
      });
      expect(data.volumes).toEqual({ 'обломов фильм': 40 });
      expect(data.providerCostUsd).toBe('0.15');
    });

    it('nothing measurable (every phrase too long): no paid call and no ceiling note', async () => {
      const volumes = jest.fn();
      const long = 'обломов один два три четыре пять шесть семь восемь девять десять';
      const { handler, row } = setup(
        [],
        { ...emptySeoWriteData(), step: 4, rows: [buildRow(long)] },
        { dataForSeo: { volumes } },
      );
      await handler.handler.run(TASK, ctx);
      expect(volumes).not.toHaveBeenCalled();
      expect(readSeoWriteData(row.data).steps[3]).toMatchObject({ status: 'done', note: null });
    });

    // Решение `F09 | F09-9` 12.12.2026: Россию DataForSEO не обслуживает — ru с ключами идёт как без них.
    it('ru with keys: no suggestions and no volume call, volume skipped with the no-region note', async () => {
      const expandVolumes = jest.fn();
      const suggestions = jest.fn();
      const expand = setup(
        [],
        { ...emptySeoWriteData(), step: 2, expanded: [], gscDone: true },
        { dataForSeo: { volumes: expandVolumes, suggestions }, language: 'ru' },
      );
      expect(await expand.handler.handler.run(TASK, ctx)).toEqual({ kind: 'continue' });
      expect(suggestions).not.toHaveBeenCalled();
      expect(expandVolumes).not.toHaveBeenCalled();
      expect(expand.seoCore.isVolumeRecent).not.toHaveBeenCalled();
      expect(readSeoWriteData(expand.row.data)).toMatchObject({ suggested: [] });
      expect(readSeoWriteData(expand.row.data).steps[1]).toMatchObject({
        status: 'done',
        note: SEO_VOLUME_NO_REGION_NOTE,
      });
      // Замер моложе 90 дней не меняет причину: у ru региона нет, пропуск с пометкой «нет региона».
      const volumes = jest.fn();
      const volume = setup(
        [],
        { ...emptySeoWriteData(), step: 4, rows: [buildRow('портрет дориана грея')] },
        { dataForSeo: { volumes, suggestions: jest.fn() }, language: 'ru', isVolumeRecent: true },
      );
      expect(await volume.handler.handler.run(TASK, ctx)).toEqual({ kind: 'continue' });
      const data = readSeoWriteData(volume.row.data);
      expect(data.steps[3]).toMatchObject({
        status: 'skipped',
        count: null,
        note: SEO_VOLUME_NO_REGION_NOTE,
      });
      expect(volumeSourceOf(data)).toBe('estimate');
      expect(volumes).not.toHaveBeenCalled();
    });

    it('ru with keys, a new build: the expand step goes through the suggestion part and gets the note', async () => {
      const suggestions = jest.fn();
      const { handler, row } = setup(
        [{ queries: ['портрет дориана грея цитаты'] }],
        { ...emptySeoWriteData(), step: 2 },
        { dataForSeo: { suggestions }, language: 'ru' },
      );
      for (let i = 0; i < 4 && readSeoWriteData(row.data).step === 2; i++) {
        await handler.handler.run(TASK, ctx);
      }
      expect(readSeoWriteData(row.data).steps[1]).toMatchObject({
        status: 'done',
        note: SEO_VOLUME_NO_REGION_NOTE,
      });
      expect(suggestions).not.toHaveBeenCalled();
    });

    it('ru without keys: skipped as without keys, no region note', async () => {
      const { handler, row, dataForSeo } = setup(
        [],
        { ...emptySeoWriteData(), step: 4, rows: [buildRow('портрет дориана грея')] },
        { language: 'ru' },
      );
      expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'continue' });
      expect(readSeoWriteData(row.data).steps[3]).toMatchObject({
        status: 'skipped',
        count: null,
        note: null,
      });
      expect(dataForSeo.volumes).not.toHaveBeenCalled();
    });

    it('volume source: estimate when skipped, kept when no number came, dataforseo with one', () => {
      const base = emptySeoWriteData();
      const withVolume = (status: 'skipped' | 'done', volumes: SeoWriteData['volumes']) => ({
        ...base,
        volumes,
        steps: base.steps.map((st) => (st.name === 'volume' ? { ...st, status } : st)),
      });
      expect(volumeSourceOf(withVolume('skipped', null))).toBe('estimate');
      expect(volumeSourceOf(withVolume('done', null))).toBeNull();
      expect(volumeSourceOf(withVolume('done', { x: null }))).toBeNull();
      expect(volumeSourceOf(withVolume('done', { x: null, y: 3 }))).toBe('dataforseo');
    });

    it('a successful GSC part clears the refusal note of the previous attempt', async () => {
      const data = {
        ...emptySeoWriteData(),
        step: 2,
        expanded: ['обломов фильм'],
        steps: emptySeoWriteData().steps.map((st) =>
          st.name === 'expand' ? { ...st, note: SEO_PROVIDER_FAILED } : st,
        ),
      };
      const { handler, row } = setup([], data, {
        gsc: { queriesForPages: jest.fn().mockResolvedValue([]) },
        dataForSeo: { suggestions: jest.fn() },
      });
      expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'continue' });
      const next = readSeoWriteData(row.data);
      expect(next.step).toBe(2);
      expect(next.steps[1]).toMatchObject({ status: 'pending', note: null });
    });

    it('the provider call renews the lease and listens to the stop signal of the step', async () => {
      const { handler, dataForSeo } = setup(
        [],
        { ...emptySeoWriteData(), step: 4, rows: [buildRow('обломов фильм')] },
        { dataForSeo: { volumes: volumesOf } },
      );
      await handler.handler.run(TASK, ctx);
      const call = (dataForSeo.volumes.mock.calls[0] as unknown[])[3];
      expect(call).toEqual({ beforeAttempt: ctx.renewLease, signal: ctx.signal });
    });

    // Ревью F09-4 круг 1: пометка паузы не переживает удачный «Continue».
    it('Continue after a refusal: the done step loses the pause note', async () => {
      const data = {
        ...emptySeoWriteData(),
        step: 4,
        rows: [buildRow('обломов фильм')],
        steps: emptySeoWriteData().steps.map((st) =>
          st.name === 'volume' ? { ...st, note: SEO_PROVIDER_FAILED } : st,
        ),
      };
      const { handler, row } = setup([], data, { dataForSeo: { volumes: volumesOf } });
      await handler.handler.run(TASK, ctx);
      expect(readSeoWriteData(row.data).steps[3]).toMatchObject({ status: 'done', note: null });
    });

    // Решения `F09 | F09-8` R3, R10: время запроса, а не ответа - проход мог записать ядро, пока ход ждал.
    it('the GSC step stores the time of the request', async () => {
      let answeredAt = 0;
      const askedAt = Date.now();
      const queriesForPages = jest.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        answeredAt = Date.now();
        return [];
      });
      const { handler, row } = setup(
        [],
        { ...emptySeoWriteData(), step: 2, expanded: ['обломов фильм'] },
        { gsc: { queriesForPages } },
      );
      await handler.handler.run(TASK, ctx);
      const at = new Date(readSeoWriteData(row.data).gscAt ?? 0).getTime();
      expect(at).toBeGreaterThanOrEqual(askedAt);
      expect(at).toBeLessThan(answeredAt);
    });

    it('a GSC refusal fails the step with the note; Continue after it does not ask the model again', async () => {
      const queriesForPages = jest
        .fn()
        .mockRejectedValueOnce(new SeoProviderError('searchconsole.googleapis.com: HTTP 403'))
        .mockResolvedValueOnce([]);
      const { handler, row, llm } = setup(
        [],
        { ...emptySeoWriteData(), step: 2, expanded: ['обломов фильм'] },
        { gsc: { queriesForPages } },
      );
      await expect(handler.handler.run(TASK, ctx)).rejects.toThrow(SeoProviderError);
      expect(readSeoWriteData(row.data).steps[1].note).toBe(`${SEO_PROVIDER_FAILED}:GSC`);
      expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'continue' });
      expect(queriesForPages).toHaveBeenCalledTimes(2);
      expect(llm.callStage).not.toHaveBeenCalled();
      const data = readSeoWriteData(row.data);
      expect(data.step).toBe(3);
      expect(data.steps[1]).toMatchObject({ status: 'done', count: 1, note: null });
    });

    it('a suggestion refusal keeps the paid cost; Continue asks only the suggestions, not GSC again', async () => {
      const suggestions = jest
        .fn()
        .mockRejectedValueOnce(new SeoProviderError('HTTP 500', new Prisma.Decimal('0.01')))
        .mockResolvedValueOnce({
          phrases: ['обломов отзывы'],
          costUsd: new Prisma.Decimal('0.01'),
        });
      const queriesForPages = jest.fn();
      const { handler, row } = setup(
        [],
        {
          ...emptySeoWriteData(),
          step: 2,
          expanded: ['обломов фильм'],
          gscDone: true,
          gsc: [],
        },
        { dataForSeo: { suggestions }, gsc: { queriesForPages } },
      );
      await expect(handler.handler.run(TASK, ctx)).rejects.toThrow(SeoProviderError);
      expect(readSeoWriteData(row.data).providerCostUsd).toBe('0.01');
      await handler.handler.run(TASK, ctx);
      expect(suggestions).toHaveBeenCalledTimes(2);
      expect(queriesForPages).not.toHaveBeenCalled();
      expect(readSeoWriteData(row.data)).toMatchObject({
        step: 3,
        suggested: ['обломов отзывы'],
        providerCostUsd: '0.02',
      });
    });

    it('only GSC on: no suggestion call; only DataForSEO on: no GSC call', async () => {
      const gscOnly = setup(
        [],
        { ...emptySeoWriteData(), step: 2, expanded: [] },
        {
          gsc: { queriesForPages: jest.fn().mockResolvedValue([]) },
        },
      );
      await gscOnly.handler.handler.run(TASK, ctx);
      expect(gscOnly.dataForSeo.suggestions).not.toHaveBeenCalled();
      expect(readSeoWriteData(gscOnly.row.data)).toMatchObject({ step: 3, suggested: [], gsc: [] });
      const dfsOnly = setup(
        [],
        { ...emptySeoWriteData(), step: 2, expanded: [] },
        {
          dataForSeo: {
            suggestions: jest
              .fn()
              .mockResolvedValue({ phrases: [], costUsd: new Prisma.Decimal(0) }),
          },
        },
      );
      await dfsOnly.handler.handler.run(TASK, ctx);
      await dfsOnly.handler.handler.run(TASK, ctx);
      expect(dfsOnly.gsc.queriesForPages).not.toHaveBeenCalled();
      expect(readSeoWriteData(dfsOnly.row.data)).toMatchObject({ step: 3, gsc: null });
    });

    it('the write step does not read the build input', async () => {
      const { handler, seoCore } = setup([], { ...emptySeoWriteData(), step: 6 });
      await handler.handler.run(TASK, ctx);
      expect(seoCore.buildInput).not.toHaveBeenCalled();
      expect(seoCore.writeBuild).toHaveBeenCalledTimes(1);
    });

    it('a provider refusal keeps the paid cost and fails the step (no estimate fallback)', async () => {
      const volumes = jest
        .fn()
        .mockRejectedValue(new SeoProviderError('HTTP 401', new Prisma.Decimal('0.05')));
      const { handler, row, seoCore } = setup(
        [],
        {
          ...emptySeoWriteData(),
          step: 4,
          rows: [buildRow('обломов фильм')],
          providerCostUsd: '0.1',
        },
        { dataForSeo: { volumes } },
      );
      await expect(handler.handler.run(TASK, ctx)).rejects.toThrow(SeoProviderError);
      const data = readSeoWriteData(row.data);
      expect(data.providerCostUsd).toBe('0.15');
      expect(data.step).toBe(4);
      expect(data.volumes).toBeNull();
      expect(data.steps[3].note).toBe(`${SEO_PROVIDER_FAILED}:DataForSEO`);
      expect(seoCore.writeBuild).not.toHaveBeenCalled();
    });

    it('suggestions that do not fit the ceiling with the volume reserve are skipped with a note', async () => {
      const suggestions = jest.fn();
      const { handler, row } = setup(
        [],
        {
          ...emptySeoWriteData(),
          step: 2,
          expanded: ['обломов фильм'],
          gscDone: true,
          providerCostUsd: '0.2',
        },
        { dataForSeo: { suggestions } },
      );
      expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'continue' });
      expect(suggestions).not.toHaveBeenCalled();
      const data = readSeoWriteData(row.data);
      expect(data.step).toBe(3);
      expect(data.suggested).toEqual([]);
      expect(data.steps[1]).toMatchObject({ status: 'done', note: 'suggestions_ceiling' });
    });

    // Решение `F09 | F09-4 круг 5` X5: резерв частоты — по уникальным фразам; на пересборке фразы
    // расширения, совпавшие с ядром, не считаются дважды, и подсказки не теряются.
    it('the volume reserve counts unique phrases: phrases already in the core are not counted twice', async () => {
      const phrases = Array.from({ length: 600 }, (_, i) => `обломов вопрос ${i}`);
      const suggestions = jest
        .fn()
        .mockResolvedValue({ phrases: [], costUsd: new Prisma.Decimal('0.02') });
      const { handler } = setup(
        [],
        {
          ...emptySeoWriteData(),
          step: 2,
          expanded: phrases,
          gscDone: true,
          providerCostUsd: '0.15',
        },
        { dataForSeo: { suggestions }, core: phrases },
      );
      expect(await handler.handler.run(TASK, ctx)).toEqual({ kind: 'continue' });
      // 600 уникальных + 100 подсказок — один кусок частоты; без свода было бы 1300 — два куска
      // и 0.15 + затравки + 0.15 > 0.30
      expect(suggestions).toHaveBeenCalledTimes(1);
    });

    // Ревью круг 5: на шаге расширения два провайдера — пометка отказа называет, какой.
    it('a suggestion refusal names DataForSEO in the step note', async () => {
      const suggestions = jest.fn().mockRejectedValue(new SeoProviderError('HTTP 401'));
      const { handler, row } = setup(
        [],
        { ...emptySeoWriteData(), step: 2, expanded: ['обломов фильм'], gscDone: true },
        { dataForSeo: { suggestions } },
      );
      await handler.handler.run(TASK, ctx).catch((e: unknown) => e);
      expect(readSeoWriteData(row.data).steps[1].note).toBe(`${SEO_PROVIDER_FAILED}:DataForSEO`);
    });

    // Решение `F09 | F09-4 круг 5` X1: строка с показами GSC несёт во входе разметки пометку раздела.
    it('classification input marks a row with its GSC page section', async () => {
      const rows = [
        {
          phrase: 'обломов и ольга',
          normalized: 'обломов и ольга',
          origin: 'gsc' as const,
          tier: null,
          check: false,
          classify: true,
          model: null,
        },
        {
          phrase: 'обломов фильм',
          normalized: 'обломов фильм',
          origin: 'llm' as const,
          tier: null,
          check: false,
          classify: true,
          model: null,
        },
      ];
      const { handler, llm } = setup([{ items: [] }], {
        ...emptySeoWriteData(),
        step: 5,
        rows,
        batches: 1,
        gsc: [
          {
            normalized: 'обломов и ольга',
            phrase: 'обломов и ольга',
            impressions: 10,
            clicks: 1,
            position: 4,
            hint: { target: 'summary', worldEntityId: null },
          },
        ],
      });
      await handler.handler.run(TASK, ctx).catch((e: unknown) => e);
      const messages = (llm.callStage.mock.calls[0] as unknown[])[2] as Array<{ content: string }>;
      const user = messages[1].content;
      expect(user).toContain('1 [gsc: summary]: обломов и ольга');
      expect(user).toContain('2: обломов фильм');
    });
  });
});
