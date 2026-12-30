import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { FAQ_ITEMS_MAX, SEO_FAQ_RUN_BUILDING } from '../../shared/constants/faq';
import type { SeoUsageService } from '../seo-core/seo-usage.service';
import { BOOK_FAQ_TX_OPTIONS } from './book-faq.lock';
import { BookFaqService } from './book-faq.service';

type Item = {
  id: string;
  bookVersionId: string;
  position: number;
  question: string;
  answer: string;
  isSpoiler: boolean;
  status: 'draft' | 'read';
  origin: 'llm' | 'editor';
  keywordIds: string[];
  createdAt: Date;
  updatedAt: Date;
};

const V1 = 'v1';
const at = new Date('2026-12-05T10:00:00.000Z');
const item = (id: string, position: number, over: Partial<Item> = {}): Item => ({
  id,
  bookVersionId: V1,
  position,
  question: `Q ${id}?`,
  answer: `A ${id}.`,
  isSpoiler: false,
  status: 'draft',
  origin: 'llm',
  keywordIds: [],
  createdAt: at,
  updatedAt: at,
  ...over,
});

/**
 * Пары FAQ версии (`F09-7a`): предел 12 (409), ключи только из `main_faq` своей версии (400),
 * правка не меняет статус (Q2), порядок — полный набор id (400), удаление уплотняет позиции,
 * после каждой записи — тихий пересчёт покрытия `main_faq`. База — память, транзакция — та же память.
 */
describe('BookFaqService (F09-7a)', () => {
  function setup(
    opts: {
      items?: Item[];
      versions?: string[];
      keywords?: string[];
      run?: { status: string; step: number };
    } = {},
  ) {
    let rows = [...(opts.items ?? [])];
    const versions = new Set(opts.versions ?? [V1]);
    const mainFaqKeywords = new Set(opts.keywords ?? []);
    const byOrder = (a: Item, b: Item) => a.position - b.position || a.id.localeCompare(b.id);
    const pick = (r: Item) => ({ ...r, keywordIds: [...r.keywordIds] });
    const faqItem = {
      findMany: jest.fn(
        (args: {
          where: { bookVersionId: string };
          orderBy?: unknown;
          take?: number;
          select: Record<string, boolean>;
        }) => {
          const list = rows.filter((r) => r.bookVersionId === args.where.bookVersionId);
          const desc = !Array.isArray(args.orderBy);
          list.sort(desc ? (a, b) => byOrder(b, a) : byOrder);
          return Promise.resolve(list.slice(0, args.take).map(pick));
        },
      ),
      aggregate: jest.fn((args: { where: { bookVersionId: string } }) => {
        const list = rows.filter((r) => r.bookVersionId === args.where.bookVersionId);
        const max = list.length === 0 ? null : Math.max(...list.map((r) => r.position));
        return Promise.resolve({ _count: { _all: list.length }, _max: { position: max } });
      }),
      findUnique: jest.fn((args: { where: { id: string } }) => {
        const r = rows.find((x) => x.id === args.where.id);
        return Promise.resolve(r ? pick(r) : null);
      }),
      create: jest.fn((args: { data: Omit<Item, 'id' | 'createdAt' | 'updatedAt'> }) => {
        const r = { ...args.data, id: `new${rows.length}`, createdAt: at, updatedAt: at } as Item;
        rows.push(r);
        return Promise.resolve(pick(r));
      }),
      update: jest.fn((args: { where: { id: string }; data: Partial<Item> }) => {
        const r = rows.find((x) => x.id === args.where.id);
        if (!r) return Promise.reject(new Error('P2025'));
        for (const [k, v] of Object.entries(args.data)) {
          if (v !== undefined) (r as Record<string, unknown>)[k] = v;
        }
        return Promise.resolve(pick(r));
      }),
      delete: jest.fn((args: { where: { id: string } }) => {
        rows = rows.filter((x) => x.id !== args.where.id);
        return Promise.resolve({});
      }),
    };
    const seoKeyword = {
      findMany: jest.fn(
        (args: {
          where: { id: { in: string[] }; target: string; core: { bookVersionId: string } };
        }) =>
          Promise.resolve(
            args.where.id.in
              .filter(
                (id) =>
                  args.where.target === 'main_faq' &&
                  args.where.core.bookVersionId === V1 &&
                  mainFaqKeywords.has(id),
              )
              .map((id) => ({ id })),
          ),
      ),
    };
    const bookVersion = {
      findUnique: jest.fn((args: { where: { id: string } }) =>
        Promise.resolve(versions.has(args.where.id) ? { id: args.where.id } : null),
      ),
    };
    // Ход `faq_write` версии V1 (F09-7b круг 3): статус и номер шага — из `opts.run`, нет — хода нет.
    // Шаги хода: 1 write, 2 review, 3 save; 4 — запись пройдена (`withFaqStepDone`).
    const contentDraft = {
      findFirst: jest.fn(
        (args: {
          where: { bookVersionId: string; kind: string; status: string };
          select: { data: true };
        }) =>
          Promise.resolve(
            opts.run &&
              args.where.bookVersionId === V1 &&
              args.where.kind === 'faq_write' &&
              // Без фильтра по статусу (`where.status` пуст) ход виден любым — тест краснеет.
              (args.where.status === undefined || args.where.status === opts.run.status)
              ? { data: { step: opts.run.step, steps: [], costUsd: '0' } }
              : null,
          ),
      ),
    };
    const tx = {
      faqItem,
      seoKeyword,
      bookVersion,
      contentDraft,
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    const prisma = {
      ...tx,
      // Поиск хода мимо транзакции (мимо замка пар) — ошибка теста, а не молчаливый проход.
      contentDraft: {
        findFirst: jest.fn(() => Promise.reject(new Error('run lookup outside the transaction'))),
      },
      $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const usage = { markFaqUsageQuietly: jest.fn().mockResolvedValue(undefined) };
    const service = new BookFaqService(
      prisma as unknown as PrismaService,
      usage as unknown as SeoUsageService,
    );
    const positions = () =>
      [...rows].sort(byOrder).map((r) => [r.id, r.position] as [string, number]);
    return { service, prisma, usage, tx, rows: () => rows, positions };
  }

  describe('create', () => {
    it('editor pair: read at once, origin editor, at the end, usage of main_faq recounted', async () => {
      const { service, prisma, usage, tx } = setup({ items: [item('a', 0), item('b', 3)] });
      const created = await service.create(V1, { question: 'Who?', answer: 'Him.' });
      expect(created).toMatchObject({
        question: 'Who?',
        answer: 'Him.',
        isSpoiler: false,
        status: 'read',
        origin: 'editor',
        position: 4,
        keywordIds: [],
      });
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), BOOK_FAQ_TX_OPTIONS);
      expect(BOOK_FAQ_TX_OPTIONS).toEqual({ timeout: 30_000, maxWait: 10_000 });
      // замок пар версии — первым шагом транзакции
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(usage.markFaqUsageQuietly).toHaveBeenCalledTimes(1);
      expect(usage.markFaqUsageQuietly).toHaveBeenCalledWith(V1);
    });

    it('first pair gets position 0', async () => {
      const { service } = setup();
      await expect(service.create(V1, { question: 'Q?', answer: 'A.' })).resolves.toMatchObject({
        position: 0,
      });
    });

    it(`the ${FAQ_ITEMS_MAX + 1}th pair is 409 and nothing is written`, async () => {
      const full = Array.from({ length: FAQ_ITEMS_MAX }, (_, i) => item(`i${i}`, i));
      const { service, tx, usage } = setup({ items: full });
      await expect(service.create(V1, { question: 'Q?', answer: 'A.' })).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(tx.faqItem.create).toHaveBeenCalledTimes(0);
      expect(usage.markFaqUsageQuietly).toHaveBeenCalledTimes(0);
    });

    it(`${FAQ_ITEMS_MAX - 1} pairs: the ${FAQ_ITEMS_MAX}th is accepted`, async () => {
      const items = Array.from({ length: FAQ_ITEMS_MAX - 1 }, (_, i) => item(`i${i}`, i));
      const { service } = setup({ items });
      await expect(service.create(V1, { question: 'Q?', answer: 'A.' })).resolves.toMatchObject({
        position: FAQ_ITEMS_MAX - 1,
      });
    });

    it('keywordIds outside main_faq of the version are 400', async () => {
      const k1 = '11111111-1111-4111-8111-111111111111';
      const foreign = '22222222-2222-4222-8222-222222222222';
      const { service, tx } = setup({ keywords: [k1] });
      await expect(
        service.create(V1, { question: 'Q?', answer: 'A.', keywordIds: [k1, foreign] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.faqItem.create).toHaveBeenCalledTimes(0);
      expect(tx.seoKeyword.findMany).toHaveBeenCalledWith({
        where: { id: { in: [k1, foreign] }, target: 'main_faq', core: { bookVersionId: V1 } },
        select: { id: true },
        take: 2,
      });
    });

    it('keywordIds of main_faq of the version are kept', async () => {
      const k1 = '11111111-1111-4111-8111-111111111111';
      const { service } = setup({ keywords: [k1] });
      await expect(
        service.create(V1, { question: 'Q?', answer: 'A.', keywordIds: [k1] }),
      ).resolves.toMatchObject({ keywordIds: [k1] });
    });

    it('no version - 404', async () => {
      const { service } = setup({ versions: [] });
      await expect(service.create(V1, { question: 'Q?', answer: 'A.' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('update', () => {
    // `T265`: сверка вкладки под замком пар версии, до записи.
    it('expectedUpdatedAt совпал - правка идёт, другой - 409 RECORD_CHANGED и записи нет', async () => {
      const { service, tx } = setup({ items: [item('a', 0)] });
      await service.update('a', { answer: 'B.' }, { expectedUpdatedAt: at.toISOString() });
      expect(tx.faqItem.update).toHaveBeenCalledTimes(1);

      const other = setup({ items: [item('a', 0)] });
      const run = other.service.update(
        'a',
        { answer: 'B.' },
        { expectedUpdatedAt: '2026-12-05T09:00:00.000Z' },
      );
      await expect(run).rejects.toBeInstanceOf(ConflictException);
      await expect(run).rejects.toMatchObject({ response: { code: 'RECORD_CHANGED' } });
      expect(other.tx.faqItem.update).not.toHaveBeenCalled();
    });

    it('edits the text and keeps status and origin (Q2)', async () => {
      const { service, usage } = setup({ items: [item('a', 0, { status: 'draft' })] });
      const updated = await service.update('a', { question: 'New?', isSpoiler: true });
      expect(updated).toMatchObject({
        question: 'New?',
        answer: 'A a.',
        isSpoiler: true,
        status: 'draft',
        origin: 'llm',
      });
      expect(usage.markFaqUsageQuietly).toHaveBeenCalledWith(V1);
    });

    it('a read pair stays read after an edit', async () => {
      const { service, tx } = setup({ items: [item('a', 0, { status: 'read' })] });
      await service.update('a', { answer: 'Changed.' });
      const data = (tx.faqItem.update.mock.calls[0] as [{ data: Record<string, unknown> }])[0].data;
      expect(data.status).toBeUndefined();
      expect(data.origin).toBeUndefined();
    });

    it('foreign keywordIds are 400 and nothing is written', async () => {
      const { service, tx } = setup({ items: [item('a', 0)] });
      await expect(
        service.update('a', { keywordIds: ['33333333-3333-4333-8333-333333333333'] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.faqItem.update).toHaveBeenCalledTimes(0);
    });

    it('no pair - 404', async () => {
      const { service } = setup();
      await expect(service.update('nope', { question: 'Q?' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    // Ключ пары ушёл из `main_faq` (перенесли в другой раздел): правка его тихо снимает, а не 400.
    it('a stored keyword gone from main_faq is dropped silently; the rest are kept', async () => {
      const kept = '11111111-1111-4111-8111-111111111111';
      const gone = '44444444-4444-4444-8444-444444444444';
      const { service, tx } = setup({
        items: [item('a', 0, { keywordIds: [kept, gone] })],
        keywords: [kept],
      });
      await expect(service.update('a', { keywordIds: [kept, gone] })).resolves.toMatchObject({
        keywordIds: [kept],
      });
      expect(tx.faqItem.update).toHaveBeenCalledTimes(1);
      expect(tx.seoKeyword.findMany).toHaveBeenCalledTimes(1);
      expect(tx.seoKeyword.findMany).toHaveBeenCalledWith({
        where: { id: { in: [kept, gone] }, target: 'main_faq', core: { bookVersionId: V1 } },
        select: { id: true },
        take: 2,
      });
    });

    it('a new keyword outside main_faq is 400 even next to a stored one gone from it', async () => {
      const gone = '44444444-4444-4444-8444-444444444444';
      const fresh = '55555555-5555-4555-8555-555555555555';
      const { service, tx } = setup({ items: [item('a', 0, { keywordIds: [gone] })] });
      await expect(service.update('a', { keywordIds: [gone, fresh] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(tx.faqItem.update).toHaveBeenCalledTimes(0);
    });

    it('keywordIds not given: stored keywords are not touched', async () => {
      const { service, tx } = setup({ items: [item('a', 0, { keywordIds: ['x'] })] });
      await service.update('a', { answer: 'B.' });
      expect(tx.seoKeyword.findMany).toHaveBeenCalledTimes(0);
      const data = (tx.faqItem.update.mock.calls[0] as [{ data: Record<string, unknown> }])[0].data;
      expect(data.keywordIds).toBeUndefined();
    });
  });

  // Версию удалили посреди записи: FK-отказ (P2003) или снятая каскадом строка (P2025) — 404, не 500.
  describe('write: a version deleted mid-write', () => {
    const known = (code: string) =>
      new Prisma.PrismaClientKnownRequestError(`code ${code}`, { code, clientVersion: 'test' });

    it.each(['P2003', 'P2025'])('%s from the transaction is 404', async (code) => {
      const { service, prisma, usage } = setup();
      prisma.$transaction.mockRejectedValueOnce(known(code));
      await expect(service.create(V1, { question: 'Q?', answer: 'A.' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(usage.markFaqUsageQuietly).toHaveBeenCalledTimes(0);
    });

    it('any other known error goes as is', async () => {
      const { service, prisma } = setup();
      const other = known('P2002');
      prisma.$transaction.mockRejectedValueOnce(other);
      await expect(service.create(V1, { question: 'Q?', answer: 'A.' })).rejects.toBe(other);
    });
  });

  describe('remove', () => {
    it('deletes and makes the positions of the rest dense', async () => {
      const { service, positions, usage } = setup({
        items: [item('a', 0), item('b', 1), item('c', 2), item('d', 5)],
      });
      await service.remove('b');
      expect(positions()).toEqual([
        ['a', 0],
        ['c', 1],
        ['d', 2],
      ]);
      expect(usage.markFaqUsageQuietly).toHaveBeenCalledWith(V1);
    });

    it('only moved rows are rewritten', async () => {
      const { service, tx } = setup({ items: [item('a', 0), item('b', 1), item('c', 2)] });
      await service.remove('c');
      expect(tx.faqItem.update).toHaveBeenCalledTimes(0);
    });

    it('no pair - 404', async () => {
      const { service } = setup();
      await expect(service.remove('nope')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('reorder', () => {
    const ids = ['a', 'b', 'c'];
    const items = () => ids.map((id, i) => item(id, i));

    it('the full set: positions follow the given order, in one transaction', async () => {
      const { service, prisma, positions } = setup({ items: items() });
      const list = await service.reorder(V1, { ids: ['c', 'a', 'b'] });
      expect(list.map((r) => r.id)).toEqual(['c', 'a', 'b']);
      expect(positions()).toEqual([
        ['c', 0],
        ['a', 1],
        ['b', 2],
      ]);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), BOOK_FAQ_TX_OPTIONS);
    });

    it.each([
      ['a missing id', ['c', 'a']],
      ['a foreign id', ['c', 'a', 'x']],
      ['a duplicate', ['c', 'a', 'a']],
      ['an extra id', ['c', 'a', 'b', 'x']],
    ])('%s is 400 and nothing is written', async (_, given) => {
      const { service, tx } = setup({ items: items() });
      await expect(service.reorder(V1, { ids: given })).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.faqItem.update).toHaveBeenCalledTimes(0);
    });
  });

  describe('markRead', () => {
    it('draft becomes read; usage recounted', async () => {
      const { service, usage, tx } = setup({ items: [item('a', 0)] });
      await expect(service.markRead('a')).resolves.toMatchObject({ status: 'read' });
      expect(tx.faqItem.update).toHaveBeenCalledTimes(1);
      expect(tx.faqItem.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'a' }, data: { status: 'read' } }),
      );
      expect(usage.markFaqUsageQuietly).toHaveBeenCalledTimes(1);
      expect(usage.markFaqUsageQuietly).toHaveBeenCalledWith(V1);
    });

    it('idempotent: a read pair is returned as is, no write, no usage recount', async () => {
      const { service, tx, usage } = setup({ items: [item('a', 0, { status: 'read' })] });
      await expect(service.markRead('a')).resolves.toMatchObject({ status: 'read' });
      expect(tx.faqItem.update).toHaveBeenCalledTimes(0);
      expect(usage.markFaqUsageQuietly).not.toHaveBeenCalled();
    });
  });

  // Решение арбитра `F09 | F09-7b` круг 3: шаг записи хода заменяет черновые пары модели, поэтому
  // их правка и «прочитано» во время хода — 409, а не молчаливая потеря. Проверка — под замком.
  describe('a «Write FAQ» run in progress', () => {
    const building = (step: number) => ({ status: 'building', step });
    const refused = (p: Promise<unknown>) =>
      expect(p).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ code: SEO_FAQ_RUN_BUILDING }),
      });

    it.each([1, 2, 3])(
      'step %i ahead of save: edit of a model draft is 409, nothing written',
      async (step) => {
        const { service, tx, usage } = setup({ items: [item('a', 0)], run: building(step) });
        await refused(service.update('a', { question: 'New?' }));
        expect(tx.faqItem.update).not.toHaveBeenCalled();
        expect(usage.markFaqUsageQuietly).not.toHaveBeenCalled();
      },
    );

    it('«read» of a model draft is 409 and nothing is written', async () => {
      const { service, tx } = setup({ items: [item('a', 0)], run: building(1) });
      await refused(service.markRead('a'));
      expect(tx.faqItem.update).not.toHaveBeenCalled();
    });

    it('the run is looked up once, in the transaction, after the lock of the pairs', async () => {
      const { service, tx, prisma } = setup({ items: [item('a', 0)], run: building(1) });
      await refused(service.update('a', { question: 'New?' }));
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.contentDraft.findFirst).not.toHaveBeenCalled();
      expect(tx.contentDraft.findFirst).toHaveBeenCalledTimes(1);
      expect(tx.contentDraft.findFirst).toHaveBeenCalledWith({
        where: { bookVersionId: V1, kind: 'faq_write', status: 'building' },
        select: { data: true },
      });
      const [lockAt] = tx.$queryRaw.mock.invocationCallOrder;
      const [lookupAt] = tx.contentDraft.findFirst.mock.invocationCallOrder;
      expect(lockAt).toBeLessThan(lookupAt);
    });

    // Ход стоит после записи (пауза до `finishRun`): пары он уже не заменит — правка не теряется.
    it('save already passed (step 4): a model draft is edited and marked read', async () => {
      const { service } = setup({ items: [item('a', 0)], run: building(4) });
      await expect(service.update('a', { question: 'New?' })).resolves.toMatchObject({
        question: 'New?',
      });
      await expect(service.markRead('a')).resolves.toMatchObject({ status: 'read' });
    });

    it.each([
      ['an editor pair', { origin: 'editor' as const, status: 'read' as const }],
      ['a read model pair', { origin: 'llm' as const, status: 'read' as const }],
      ['an editor draft', { origin: 'editor' as const, status: 'draft' as const }],
    ])('%s is edited as usual', async (_name, over) => {
      const { service, tx } = setup({ items: [item('a', 0, over)], run: building(1) });
      await expect(service.update('a', { question: 'New?' })).resolves.toMatchObject({
        question: 'New?',
      });
      expect(tx.contentDraft.findFirst).not.toHaveBeenCalled();
    });

    it.each(['ready', 'failed', 'discarded', undefined])(
      'run %s: a model draft is edited and marked read',
      async (status) => {
        const run = status === undefined ? undefined : { status, step: 1 };
        const { service } = setup({ items: [item('a', 0)], run });
        await expect(service.update('a', { question: 'New?' })).resolves.toMatchObject({
          question: 'New?',
        });
        await expect(service.markRead('a')).resolves.toMatchObject({ status: 'read' });
      },
    );

    it('delete and reorder are not refused', async () => {
      const { service } = setup({ items: [item('a', 0), item('b', 1)], run: building(1) });
      await expect(service.reorder(V1, { ids: ['b', 'a'] })).resolves.toHaveLength(2);
      await expect(service.remove('a')).resolves.toBeUndefined();
    });
  });

  it('list: every status, by position then id, without bookVersionId', async () => {
    const { service, tx } = setup({
      items: [item('b', 1, { status: 'read' }), item('a', 1), item('c', 0)],
    });
    const list = await service.list(V1);
    expect(list.map((r) => r.id)).toEqual(['c', 'a', 'b']);
    expect(tx.faqItem.findMany).toHaveBeenCalledWith({
      where: { bookVersionId: V1 },
      select: {
        id: true,
        position: true,
        question: true,
        answer: true,
        isSpoiler: true,
        status: true,
        origin: true,
        keywordIds: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
      take: FAQ_ITEMS_MAX,
    });
  });
});
