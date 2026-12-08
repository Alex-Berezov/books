import { Logger } from '@nestjs/common';
import { ContentDraft, LlmTask, Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { LlmService } from '../../llm/llm.service';
import type { LlmTaskService } from '../../llm-worker/llm-task.service';
import type { LlmTaskContext } from '../../llm-worker/llm-task.types';
import { SEO_USAGE_WAIT_MS, SeoUsageService } from '../../seo-core/seo-usage.service';
import { BOOK_FAQ_TX_OPTIONS } from '../../book-faq/book-faq.lock';
import { FAQ_ITEMS_MAX } from '../../../shared/constants/faq';
import {
  FAQ_REVIEW_STAGE,
  FAQ_WRITE_STAGE,
  SEO_FAQ_INVALID_RESPONSE,
  SEO_FAQ_NO_KEYWORDS,
  SEO_FAQ_NO_SOURCE,
  SEO_FAQ_STEP_UNKNOWN,
} from './faq-write.constants';
import {
  emptyFaqWriteData,
  FAQ_LIMIT_FULL_NOTE,
  FAQ_NONE_PASSED_NOTE,
  readFaqWriteData,
  withFaqStepDone,
  type FaqCandidate,
  type FaqWriteData,
} from './faq-write.data';
import { FaqWriteHandler } from './faq-write.handler';

interface FaqRow {
  id: string;
  bookVersionId: string;
  position: number;
  question: string;
  status: 'draft' | 'read';
  origin: 'llm' | 'editor';
  keywordIds: string[];
}

/**
 * Шаги хода «Write FAQ» (`F09-7a`; решение `F09 | F09-7a` Q2, Q6, Q7, Q9): автор получает ключи
 * `main_faq`, пересказ, анализ и оглавление без текста глав; проверяющая снимает пары; запись
 * удаляет только `llm` + `draft`, дописывает в конец позиций под предел 12 и оставляет в
 * `keywordIds` только запросы `main_faq` своей версии.
 */
describe('FaqWriteHandler (F09-7a)', () => {
  const TASK = { id: 't1', operationId: 'op-1', payload: { draftId: 'd1' } } as unknown as LlmTask;
  const ctx = {
    signal: new AbortController().signal,
    renewLease: jest.fn(),
    callOptions: { taskId: 't1' },
  } as unknown as LlmTaskContext;

  const MAIN_FAQ = [
    { id: 'kw-1', phrase: 'почему обломов лежит', volume: 100, tier: null },
    { id: 'kw-2', phrase: 'чем закончился обломов', volume: 50, tier: null },
  ];

  const candidate = (n: number, keywordIds = ['kw-1']): FaqCandidate => ({
    question: `Q${n}`,
    answer: `A${n}`,
    isSpoiler: false,
    keywordIds,
    support: { block: null, chapter: 1, quote: 'Илья Ильич лежит на диване.' },
  });

  function setup(data: FaqWriteData, items: FaqRow[] = [], answers: unknown[] = []) {
    const row = {
      id: 'd1',
      kind: 'faq_write',
      status: 'building',
      operationId: 'op-1',
      bookVersionId: 'v1',
      language: 'ru',
      data,
    } as unknown as ContentDraft;
    const table = { items: [...items], owns: true };
    const db = {
      contentDraft: {
        findUnique: jest.fn(() => Promise.resolve({ ...row })),
        updateMany: jest.fn((args: { data: { data?: unknown } }) => {
          if (args.data.data !== undefined) row.data = args.data.data as Prisma.JsonValue;
          return Promise.resolve({ count: 1 });
        }),
      },
      bookVersion: {
        findUnique: jest.fn().mockResolvedValue({
          language: 'ru',
          title: 'Обломов',
          author: 'Иван Гончаров',
        }),
      },
      seoKeyword: {
        findMany: jest.fn(
          (args: { where: { target: string; id?: { in: string[] } }; select: object }) => {
            const rows = args.where.target === 'main_faq' ? MAIN_FAQ : [];
            const own = args.where.id ? rows.filter((r) => args.where.id?.in.includes(r.id)) : rows;
            return Promise.resolve(own);
          },
        ),
      },
      bookSummarySection: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { number: 1, title: 'Утро', text: '<p>Илья Ильич лежит на диване.</p>' },
          ]),
      },
      bookAnalysis: { findUnique: jest.fn().mockResolvedValue(null) },
      chapter: {
        findMany: jest.fn().mockResolvedValue([{ number: 1, title: 'Часть первая' }]),
      },
      faqItem: {
        findMany: jest.fn((args: { where: { bookVersionId: string; NOT?: object } }) => {
          const rows = [...table.items].sort((a, b) => a.position - b.position);
          return Promise.resolve(
            args.where.NOT
              ? rows.filter((r) => !(r.origin === 'llm' && r.status === 'draft'))
              : rows,
          );
        }),
        update: jest.fn((args: { where: { id: string }; data: { position: number } }) => {
          const found = table.items.find((r) => r.id === args.where.id);
          if (found) found.position = args.data.position;
          return Promise.resolve(found);
        }),
        deleteMany: jest.fn((args: { where: { origin: string; status: string } }) => {
          const before = table.items.length;
          table.items = table.items.filter(
            (r) => !(r.origin === args.where.origin && r.status === args.where.status),
          );
          return Promise.resolve({ count: before - table.items.length });
        }),
        aggregate: jest.fn(() =>
          Promise.resolve({
            _count: { _all: table.items.length },
            _max: {
              position: table.items.length ? Math.max(...table.items.map((r) => r.position)) : null,
            },
          }),
        ),
        createMany: jest.fn((args: { data: Omit<FaqRow, 'id'>[] }) => {
          args.data.forEach((r, i) => table.items.push({ id: `new-${i}`, ...r }));
          return Promise.resolve({ count: args.data.length });
        }),
      },
      $queryRaw: jest.fn(() => Promise.resolve(table.owns ? [{ id: 'd1' }] : [])),
      $transaction: jest.fn(),
    };
    db.$transaction.mockImplementation((fn: (tx: typeof db) => Promise<unknown>) => fn(db));
    let call = 0;
    const llm = {
      callStage: jest.fn<Promise<object>, [string, string, unknown, unknown]>(() => {
        const json = answers[call++];
        return Promise.resolve({
          json,
          content: JSON.stringify(json),
          model: 'm',
          callId: `c${call}`,
          costUsd: new Prisma.Decimal('0.01'),
        });
      }),
    };
    const tasks = {
      completeOperation: jest.fn(async (_id: string, fn?: (tx: typeof db) => Promise<void>) => {
        if (fn) await fn(db);
      }),
      failOperation: jest.fn(async (_id: string, fn?: (tx: typeof db) => Promise<void>) => {
        if (fn) await fn(db);
      }),
    };
    // Обёртки ожидания и сбоя - настоящие, подменён только сам пересчёт.
    const usage = new SeoUsageService({} as PrismaService);
    const refresh = jest.spyOn(usage, 'refresh').mockResolvedValue(undefined);
    const handler = new FaqWriteHandler(
      db as unknown as PrismaService,
      llm as unknown as LlmService,
      tasks as unknown as LlmTaskService,
      usage,
    );
    const run = () => handler.handler.run(TASK, ctx);
    const saved = () => readFaqWriteData(row.data);
    return { run, saved, db, llm, tasks, refresh, table };
  }

  const atStep = (step: number, candidates: FaqCandidate[]): FaqWriteData => ({
    ...emptyFaqWriteData(),
    step,
    candidates,
  });

  /** Ход закрыт отказом с причиной: ни вызова модели, ни записи данных шага, ни пар. */
  const expectFailedWith = (t: ReturnType<typeof setup>, reason: string) => {
    expect(t.llm.callStage).not.toHaveBeenCalled();
    expect(t.tasks.failOperation).toHaveBeenCalledTimes(1);
    expect(t.tasks.failOperation).toHaveBeenCalledWith('op-1', expect.any(Function));
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: 'building' },
      data: { status: 'failed', failedReason: reason },
    });
    expect(t.tasks.completeOperation).not.toHaveBeenCalled();
    expect(t.db.faqItem.createMany).not.toHaveBeenCalled();
  };

  /** Шаг не принят строкой: операция закрыта без записи, модель не зовётся. */
  const expectGone = (t: ReturnType<typeof setup>) => {
    expect(t.llm.callStage).not.toHaveBeenCalled();
    expect(t.tasks.completeOperation).toHaveBeenCalledTimes(1);
    expect(t.tasks.completeOperation).toHaveBeenCalledWith('op-1');
    expect(t.tasks.failOperation).not.toHaveBeenCalled();
    expect(t.db.contentDraft.updateMany).not.toHaveBeenCalled();
    expect(t.db.faqItem.createMany).not.toHaveBeenCalled();
  };

  describe('guards of run', () => {
    it.each([
      ['another kind', { kind: 'seo_meta_write' }],
      ['not building', { status: 'ready' }],
      ['another operation', { operationId: 'op-other' }],
    ])('a row of %s: nothing is written, the model is not called', async (_name, over) => {
      const t = setup(emptyFaqWriteData());
      const own = await t.db.contentDraft.findUnique();
      t.db.contentDraft.findUnique.mockResolvedValueOnce({ ...own, ...over } as ContentDraft);
      await expect(t.run()).resolves.toEqual({ kind: 'done' });
      expectGone(t);
    });

    it.each([0, 9])('step %i has no name: the run fails SEO_FAQ_STEP_UNKNOWN', async (step) => {
      const t = setup({ ...emptyFaqWriteData(), step });
      await expect(t.run()).resolves.toEqual({ kind: 'done' });
      expectFailedWith(t, SEO_FAQ_STEP_UNKNOWN);
    });
  });

  describe('guards of write', () => {
    it('the version is gone: the operation closes, nothing is written', async () => {
      const t = setup(emptyFaqWriteData());
      t.db.bookVersion.findUnique.mockResolvedValue(null);
      await expect(t.run()).resolves.toEqual({ kind: 'done' });
      expectGone(t);
    });

    it('main_faq emptied after the start: the run fails SEO_FAQ_NO_KEYWORDS', async () => {
      const t = setup(emptyFaqWriteData());
      t.db.seoKeyword.findMany.mockImplementation(() => Promise.resolve([]));
      await expect(t.run()).resolves.toEqual({ kind: 'done' });
      expectFailedWith(t, SEO_FAQ_NO_KEYWORDS);
    });

    it('neither summary nor analysis: the run fails SEO_FAQ_NO_SOURCE', async () => {
      const t = setup(emptyFaqWriteData());
      t.db.bookSummarySection.findMany.mockResolvedValue([]);
      await expect(t.run()).resolves.toEqual({ kind: 'done' });
      expectFailedWith(t, SEO_FAQ_NO_SOURCE);
    });
  });

  describe('write', () => {
    it('sends main_faq queries, summary chapters and contents, but never the chapter text', async () => {
      const t = setup(
        emptyFaqWriteData(),
        [],
        [
          {
            items: [
              {
                question: 'Почему Обломов лежит?',
                answer: 'Он лежит на диване.',
                block: '',
                chapter: 1,
                quote: 'Илья Ильич лежит на диване.',
                isSpoiler: false,
                keys: ['k1', 'k5'],
              },
              {
                question: 'Чем закончился роман?',
                answer: 'Свадьбой в 1860 году.',
                block: '',
                chapter: 1,
                quote: 'Илья Ильич лежит на диване.',
                isSpoiler: true,
                keys: ['k2'],
              },
            ],
          },
        ],
      );
      await expect(t.run()).resolves.toEqual({ kind: 'continue' });
      expect(t.llm.callStage.mock.calls[0][1]).toBe(FAQ_WRITE_STAGE);
      const prompt = (t.llm.callStage.mock.calls[0][2] as Array<{ content: string }>)
        .map((m) => m.content)
        .join('\n');
      expect(prompt).toContain('k1: почему обломов лежит');
      expect(prompt).toContain('Илья Ильич лежит на диване.');
      expect(prompt).toContain('1. Часть первая');
      // T2: все чтения опоры — по своей версии.
      expect(t.db.seoKeyword.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ core: { bookVersionId: 'v1' }, target: 'main_faq' }),
        }),
      );
      expect(t.db.faqItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { bookVersionId: 'v1', NOT: { origin: 'llm', status: 'draft' } },
        }),
      );
      expect(t.db.chapter.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ select: { number: true, title: true } }),
      );
      const data = t.saved();
      expect(data.step).toBe(2);
      expect(data.candidates.map((c) => [c.question, c.keywordIds])).toEqual([
        ['Почему Обломов лежит?', ['kw-1']],
      ]);
      expect(data.dropped).toEqual([
        { question: 'Чем закончился роман?', reason: 'FACT_UNSUPPORTED' },
      ]);
    });

    it('pairs the run keeps go to the prompt as answered; the same question is DUPLICATE (P3)', async () => {
      const keptRead: FaqRow = {
        id: 'r1',
        bookVersionId: 'v1',
        position: 0,
        question: 'Почему Обломов лежит?',
        status: 'read',
        origin: 'llm',
        keywordIds: [],
      };
      const oldDraft: FaqRow = {
        ...keptRead,
        id: 'l1',
        question: 'Старый черновик?',
        status: 'draft',
      };
      const t = setup(
        emptyFaqWriteData(),
        [keptRead, oldDraft],
        [
          {
            items: [
              {
                question: 'Почему Обломов лежит?',
                answer: 'Он лежит на диване.',
                block: '',
                chapter: 1,
                quote: 'Илья Ильич лежит на диване.',
                isSpoiler: false,
                keys: ['k1'],
              },
            ],
          },
        ],
      );
      await t.run();
      const prompt = (t.llm.callStage.mock.calls[0][2] as Array<{ content: string }>)
        .map((m) => m.content)
        .join('\n');
      expect(prompt).toContain('- Почему Обломов лежит?');
      expect(prompt).not.toContain('Старый черновик?');
      expect(t.saved().candidates).toEqual([]);
      expect(t.saved().dropped).toEqual([
        { question: 'Почему Обломов лежит?', reason: 'DUPLICATE' },
      ]);
    });

    it('a broken answer after the retry fails the run; no pair is touched', async () => {
      const t = setup(emptyFaqWriteData(), [], [{ nope: 1 }, { nope: 2 }]);
      await t.run();
      expect(t.tasks.failOperation).toHaveBeenCalledTimes(1);
      expect(t.saved().steps[0]).toMatchObject({
        status: 'failed',
        note: SEO_FAQ_INVALID_RESPONSE,
      });
      expect(t.db.faqItem.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('review', () => {
    it('the reviewer drops the doubted pair and adds a spoiler mark', async () => {
      const t = setup(
        atStep(2, [candidate(1), candidate(2)]),
        [],
        [
          {
            items: [
              { n: 1, verdict: 'ok', spoiler: true, reason: '' },
              { n: 2, verdict: 'doubt', spoiler: false, reason: 'not in the source' },
            ],
          },
        ],
      );
      await t.run();
      expect(t.llm.callStage.mock.calls[0][1]).toBe(FAQ_REVIEW_STAGE);
      const data = t.saved();
      expect(data.candidates.map((c) => [c.question, c.isSpoiler])).toEqual([['Q1', true]]);
      expect(data.dropped).toEqual([{ question: 'Q2', reason: 'REVIEW_DOUBT' }]);
    });

    it('a broken reviewer answer after the remark fails the run; no pair is touched (T3)', async () => {
      const t = setup(
        atStep(2, [candidate(1)]),
        [],
        [{ items: [{ n: 7, verdict: 'ok', spoiler: false, reason: '' }] }, { nope: 1 }],
      );
      await t.run();
      expect(t.llm.callStage).toHaveBeenCalledTimes(2);
      expect(t.tasks.failOperation).toHaveBeenCalledTimes(1);
      expect(t.saved().steps[1]).toMatchObject({
        status: 'failed',
        note: SEO_FAQ_INVALID_RESPONSE,
      });
      expect(t.saved().step).toBe(3);
      expect(t.db.$transaction).not.toHaveBeenCalled();
      expect(t.db.faqItem.deleteMany).not.toHaveBeenCalled();
      expect(t.db.faqItem.createMany).not.toHaveBeenCalled();
    });

    it('nothing passed the checks: the reviewer is not called', async () => {
      const t = setup(atStep(2, []));
      await t.run();
      expect(t.llm.callStage).not.toHaveBeenCalled();
      expect(t.saved().steps[1]).toMatchObject({ status: 'skipped', note: FAQ_NONE_PASSED_NOTE });
    });
  });

  describe('save (c)', () => {
    const existing: FaqRow[] = [
      {
        id: 'r1',
        bookVersionId: 'v1',
        position: 0,
        question: 'read',
        status: 'read',
        origin: 'llm',
        keywordIds: [],
      },
      {
        id: 'e1',
        bookVersionId: 'v1',
        position: 3,
        question: 'editor draft',
        status: 'draft',
        origin: 'editor',
        keywordIds: [],
      },
      {
        id: 'l1',
        bookVersionId: 'v1',
        position: 5,
        question: 'old llm draft',
        status: 'draft',
        origin: 'llm',
        keywordIds: [],
      },
    ];

    it('deletes only llm + draft pairs, keeps read and editor ones, appends after them', async () => {
      const t = setup(atStep(3, [candidate(1), candidate(2)]), existing);
      await t.run();
      // T2: удаление, счёт и ключи — только своей версии.
      expect(t.db.faqItem.deleteMany).toHaveBeenCalledTimes(1);
      expect(t.db.faqItem.deleteMany).toHaveBeenCalledWith({
        where: { bookVersionId: 'v1', origin: 'llm', status: 'draft' },
      });
      expect(t.db.faqItem.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({ where: { bookVersionId: 'v1' } }),
      );
      expect(t.db.seoKeyword.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ target: 'main_faq', core: { bookVersionId: 'v1' } }),
        }),
      );
      expect(t.db.faqItem.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({ bookVersionId: 'v1', question: 'Q1' }),
          expect.objectContaining({ bookVersionId: 'v1', question: 'Q2' }),
        ],
      });
      // Позиции оставшихся уплотнены, новые — в конец.
      expect(t.table.items.map((r) => [r.question, r.position, r.status, r.origin])).toEqual([
        ['read', 0, 'read', 'llm'],
        ['editor draft', 1, 'draft', 'editor'],
        ['Q1', 2, 'draft', 'llm'],
        ['Q2', 3, 'draft', 'llm'],
      ]);
      expect(t.saved()).toMatchObject({ written: 2, step: 4 });
      expect(t.refresh).toHaveBeenCalledWith('v1', 'main_faq');
      expect(t.tasks.completeOperation).toHaveBeenCalledTimes(1);
    });

    // Код-ревью F09-7b круг 6: вторая попытка задачи save (аренда истекла) после записи первой не
    // пишет пары заново - иначе стёрла бы правку редактора, разрешённую после записи (круг 4).
    it('save already done by another attempt: no pairs rewritten, the run is finished', async () => {
      const t = setup(atStep(3, [candidate(1)]), existing);
      const done = withFaqStepDone(atStep(3, [candidate(1)]), 'save', 'done', { written: 1 });
      (t.db.contentDraft.findUnique as jest.Mock)
        .mockImplementationOnce(() =>
          Promise.resolve({
            id: 'd1',
            kind: 'faq_write',
            status: 'building',
            operationId: 'op-1',
            bookVersionId: 'v1',
            language: 'ru',
            data: atStep(3, [candidate(1)]),
          }),
        )
        .mockImplementation(() => Promise.resolve({ data: done }));
      await t.run();
      expect(t.db.faqItem.deleteMany).not.toHaveBeenCalled();
      expect(t.db.faqItem.createMany).not.toHaveBeenCalled();
      expect(t.table.items.map((r) => r.id)).toEqual(['r1', 'e1', 'l1']);
      expect(t.db.contentDraft.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ data: expect.anything() }) }),
      );
      expect(t.refresh).toHaveBeenCalledTimes(1);
      expect(t.refresh).toHaveBeenCalledWith('v1', 'main_faq');
      expect(t.tasks.completeOperation).toHaveBeenCalledTimes(1);
    });

    it('a run read already past save: coverage recounted once, the run finished, no pairs written', async () => {
      const t = setup(
        withFaqStepDone(atStep(3, [candidate(1)]), 'save', 'done', { written: 1 }),
        existing,
      );
      await t.run();
      expect(t.db.$transaction).not.toHaveBeenCalled();
      expect(t.db.faqItem.deleteMany).not.toHaveBeenCalled();
      expect(t.refresh).toHaveBeenCalledTimes(1);
      expect(t.refresh).toHaveBeenCalledWith('v1', 'main_faq');
      expect(t.tasks.completeOperation).toHaveBeenCalledTimes(1);
    });

    // `LEGACY-511`: предел ожидания ручек здесь не действует - ход закрылся бы раньше отметки.
    it.each([
      ['save', atStep(3, [candidate(1)])],
      ['past save', withFaqStepDone(atStep(3, [candidate(1)]), 'save', 'done', { written: 1 })],
    ])('%s: the run is finished only after the recount, however long it waits', async (_, data) => {
      jest.useFakeTimers();
      try {
        const t = setup(data, existing);
        let recounted: () => void = () => undefined;
        t.refresh.mockReturnValueOnce(new Promise<void>((resolve) => (recounted = resolve)));
        const step = t.run();
        await jest.advanceTimersByTimeAsync(SEO_USAGE_WAIT_MS * 20);
        expect(t.refresh).toHaveBeenCalledTimes(1);
        expect(t.tasks.completeOperation).not.toHaveBeenCalled();
        recounted();
        await step;
        expect(t.tasks.completeOperation).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('a failed recount goes to the log, the run is finished', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const t = setup(atStep(3, [candidate(1)]), existing);
      t.refresh.mockRejectedValueOnce(new Error('lock timeout'));
      await t.run();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('main_faq of version v1'));
      expect(t.tasks.completeOperation).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it('the save transaction has the bounds of the FAQ lock queue, not of a draft (CR1, L-020)', async () => {
      const t = setup(atStep(3, [candidate(1)]), existing);
      await t.run();
      expect(t.db.$transaction).toHaveBeenCalledTimes(1);
      expect(t.db.$transaction).toHaveBeenCalledWith(expect.any(Function), BOOK_FAQ_TX_OPTIONS);
    });

    it('takes the FAQ lock of the version before counting and deleting pairs', async () => {
      const t = setup(atStep(3, [candidate(1)]), existing);
      const order: string[] = [];
      (t.db.$queryRaw as jest.Mock).mockImplementation((parts: TemplateStringsArray) => {
        order.push(parts.join('?').includes('pg_advisory_xact_lock') ? 'lock' : 'owns');
        return Promise.resolve(t.table.owns ? [{ id: 'd1' }] : []);
      });
      t.db.faqItem.deleteMany.mockImplementationOnce(() => {
        order.push('delete');
        return Promise.resolve({ count: 0 });
      });
      await t.run();
      expect(order).toEqual(['owns', 'lock', 'delete']);
    });

    it('keeps only main_faq ids of the version in keywordIds', async () => {
      const t = setup(atStep(3, [candidate(1, ['kw-2', 'kw-of-another-version', 'kw-world'])]));
      await t.run();
      expect(t.table.items[0]?.keywordIds).toEqual(['kw-2']);
    });

    it('the limit of 12 counts read and editor pairs; the rest is dropped as LIMIT_FULL', async () => {
      const kept: FaqRow[] = Array.from({ length: FAQ_ITEMS_MAX - 1 }, (_, i) => ({
        id: `r${i}`,
        bookVersionId: 'v1',
        position: i,
        question: `read ${i}`,
        status: 'read' as const,
        origin: i % 2 ? ('editor' as const) : ('llm' as const),
        keywordIds: [],
      }));
      const t = setup(atStep(3, [candidate(1), candidate(2), candidate(3)]), kept);
      await t.run();
      expect(t.table.items).toHaveLength(FAQ_ITEMS_MAX);
      expect(t.table.items.at(-1)).toMatchObject({ question: 'Q1', position: FAQ_ITEMS_MAX - 1 });
      expect(t.saved().written).toBe(1);
      expect(t.saved().dropped).toEqual([
        { question: 'Q2', reason: 'LIMIT_FULL' },
        { question: 'Q3', reason: 'LIMIT_FULL' },
      ]);
    });

    it('a full limit writes nothing and marks limit_full', async () => {
      const kept: FaqRow[] = Array.from({ length: FAQ_ITEMS_MAX }, (_, i) => ({
        id: `r${i}`,
        bookVersionId: 'v1',
        position: i,
        question: `read ${i}`,
        status: 'read' as const,
        origin: 'editor' as const,
        keywordIds: [],
      }));
      const t = setup(atStep(3, [candidate(1)]), kept);
      await t.run();
      expect(t.db.faqItem.createMany).not.toHaveBeenCalled();
      expect(t.saved().steps[2]).toMatchObject({ status: 'done', note: FAQ_LIMIT_FULL_NOTE });
    });

    it('no pair keeps a main_faq query of the version: nothing written, none_passed', async () => {
      const t = setup(atStep(3, [candidate(1, ['kw-gone'])]));
      await t.run();
      expect(t.db.faqItem.createMany).not.toHaveBeenCalled();
      expect(t.saved()).toMatchObject({ written: 0 });
      expect(t.saved().dropped).toEqual([{ question: 'Q1', reason: 'NO_KEYWORDS' }]);
      expect(t.saved().steps[2]).toMatchObject({ status: 'done', note: FAQ_NONE_PASSED_NOTE });
    });

    it('nothing passed: old llm drafts are removed (Q2), read and editor pairs stay, ready with a note', async () => {
      const t = setup(atStep(3, []), existing);
      await t.run();
      expect(t.db.$queryRaw).toHaveBeenCalled();
      expect(t.db.faqItem.deleteMany).toHaveBeenCalledTimes(1);
      expect(t.db.faqItem.deleteMany).toHaveBeenCalledWith({
        where: { bookVersionId: 'v1', origin: 'llm', status: 'draft' },
      });
      expect(t.table.items.map((r) => r.id)).toEqual(
        existing.filter((r) => r.id !== 'l1').map((r) => r.id),
      );
      expect(t.db.faqItem.createMany).not.toHaveBeenCalled();
      expect(t.saved()).toMatchObject({ written: 0 });
      expect(t.saved().steps[2]).toMatchObject({ note: FAQ_NONE_PASSED_NOTE });
      expect(t.tasks.completeOperation).toHaveBeenCalledTimes(1);
    });

    it('a run that no longer owns its row writes nothing', async () => {
      const t = setup(atStep(3, [candidate(1)]), existing);
      t.table.owns = false;
      await t.run();
      expect(t.db.faqItem.deleteMany).not.toHaveBeenCalled();
      expect(t.table.items).toHaveLength(existing.length);
      expect(t.refresh).not.toHaveBeenCalled();
    });
  });
});
