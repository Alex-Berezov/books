import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { CLOSE_GRACE_MS } from '../../shared/shutdown/graceful-close';
import { BOOK_WORLD_LIMITS } from '../book-world/dto/book-world-blocks.dto';
import { SUMMARY_SECTION_LIMITS } from '../book-summary/dto/create-book-summary-section.dto';
import { SEO_CORE_MAX_KEYWORDS } from './seo-core.limits';
import { SEO_CORE_TX } from './seo-core.lock';
import { SEO_USAGE_WAIT_MS, seoKeywordUsageOf, SeoUsageService } from './seo-usage.service';
import { seoBookNames } from './seo-normalize';

/**
 * Отметка покрытия строк ядра (F09-5): замок ядра первым шагом (L-019), текст раздела — принятый,
 * запись одним `updateMany` на значение отметки, без ядра — ни чтения текста, ни записи. Раскладка
 * страниц — `seo-pages.ts` (круг 1): «найден» у пересказа — только на главной (S5), абзацы HTML —
 * отдельные предложения, `refreshAll` снимает отметку вне разделов с текстом (S8).
 */
describe('SeoUsageService (F09-5)', () => {
  const NOW = '2026-12-01T10:00:00.000Z';
  const TX_OPTIONS = SEO_CORE_TX;
  const RANK_ORDER = [
    { volume: { sort: 'desc', nulls: 'last' } },
    { tier: { sort: 'asc', nulls: 'last' } },
    { id: 'asc' },
  ];

  beforeEach(() => {
    jest.useFakeTimers({
      now: new Date(NOW),
      // подменяются только часы `Date`: таймеры и очередь микрозадач живые
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  type Row = { id: string; phrase: string; volume: number | null; tier: null; entity?: string };
  const keyword = (id: string, phrase: string, volume: number, entity?: string): Row => ({
    id,
    phrase,
    volume,
    tier: null,
    entity,
  });

  interface Texts {
    summary?: { summary: string | null; brief: string | null } | null;
    sections?: Array<{ title: string; text: string }>;
    analysis?: Record<string, unknown> | null;
    entities?: Array<{
      key: string;
      name: string;
      short: string | null;
      blocks: unknown;
    }>;
    description?: string | null;
    meta?: { metaTitle: string | null; metaDescription: string | null } | null;
    faq?: Array<{ question: string; answer: string; status: 'draft' | 'read' }>;
    language?: 'en' | 'ru';
    names?: Array<{
      key: string;
      type: string;
      name: string;
      aliases: unknown;
      aliasExclusions: unknown;
    }>;
  }

  function setup(
    opts: {
      core?: { id: string } | null;
      keywords?: Partial<Record<string, Row[]>>;
      // Название и автор версии (решение `F09 | F09-5 круг 6`); по умолчанию — без слов маркеров.
      book?: { title: string; alternativeTitles?: string[]; author: string };
    } & Texts = {},
  ) {
    const order: string[] = [];
    const rowsOf = (target: string): Row[] =>
      opts.keywords?.[target] ??
      (target === 'summary' ? [keyword('a', 'oblomov sofa', 10), keyword('b', 'stolz', 5)] : []);
    const readVersion = (args: { select: Record<string, boolean> }) => {
      if (args.select.title) {
        order.push('names');
        const book = opts.book ?? { title: 'Silent Harbor', author: 'Mary Stone' };
        return Promise.resolve({ alternativeTitles: null, ...book });
      }
      if (args.select.seo) return Promise.resolve({ seo: opts.meta ?? null });
      return Promise.resolve(
        args.select.description
          ? { description: opts.description === undefined ? null : opts.description }
          : { language: opts.language ?? 'en' },
      );
    };
    const tx = {
      seoCore: {
        findUnique: jest
          .fn()
          .mockResolvedValue(opts.core === undefined ? { id: 'core1' } : opts.core),
      },
      $queryRaw: jest.fn().mockImplementation(() => {
        order.push('lock');
        return Promise.resolve([]);
      }),
      bookVersion: {
        findUnique: jest.fn(readVersion),
      },
      bookSummary: {
        findUnique: jest.fn().mockImplementation(() => {
          order.push('read');
          return Promise.resolve(
            opts.summary === undefined
              ? { summary: 'Oblomov sleeps on the sofa.', brief: null }
              : opts.summary,
          );
        }),
      },
      bookSummarySection: { findMany: jest.fn().mockResolvedValue(opts.sections ?? []) },
      faqItem: {
        findMany: jest.fn((args: { where: { status?: string } }) =>
          Promise.resolve(
            (opts.faq ?? [])
              .filter((f) => args.where.status === undefined || f.status === args.where.status)
              .map(({ question, answer }) => ({ question, answer })),
          ),
        ),
      },
      bookAnalysis: {
        findUnique: jest.fn().mockResolvedValue(opts.analysis === undefined ? null : opts.analysis),
      },
      bookWorldEntity: {
        findMany: jest.fn((args: { select: Record<string, boolean> }) =>
          Promise.resolve(args.select.aliases ? (opts.names ?? []) : (opts.entities ?? [])),
        ),
      },
      seoKeyword: {
        findMany: jest.fn((args: { where: { target: string } }) => {
          const rows = rowsOf(args.where.target);
          return Promise.resolve(
            args.where.target === 'world_entity'
              ? rows.map(({ entity, ...r }) => ({ ...r, worldEntity: { key: entity } }))
              : rows.map((r) => ({ id: r.id, phrase: r.phrase, volume: r.volume, tier: r.tier })),
          );
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const outside = { findMany: jest.fn(tx.seoKeyword.findMany) };
    const prisma = {
      $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
      seoKeyword: outside,
      // Название читается вне транзакции замка (L-020): отдельный счётчик вызовов.
      bookVersion: { findUnique: jest.fn(readVersion) },
      bookWorldEntity: tx.bookWorldEntity,
    };
    return {
      service: new SeoUsageService(prisma as unknown as PrismaService),
      tx,
      prisma,
      order,
    };
  }

  type UpdateArg = {
    where: { id: { in: string[] } };
    data: { usage: Record<string, unknown> };
  };
  const usageWrites = (tx: ReturnType<typeof setup>['tx']) =>
    (tx.seoKeyword.updateMany.mock.calls as Array<[UpdateArg]>)
      .filter(([arg]) => 'id' in arg.where)
      .map(([arg]) => ({ ids: arg.where.id.in, usage: arg.data.usage }));
  const usage = (found: boolean, exact: number, primary = true) => ({
    found,
    exact,
    primary,
    checkedAt: NOW,
  });

  it('the transaction options are those of every core writer (L-020)', () => {
    expect(SEO_CORE_TX).toEqual({ timeout: 30_000, maxWait: 10_000 });
  });

  it('locks the core before reading the accepted text and writes usage per keyword', async () => {
    const { service, tx, order, prisma } = setup();
    await service.refresh('v1', 'summary');
    // Название и автор — до замка ядра (L-020), не внутри транзакции.
    expect(order).toEqual(['names', 'lock', 'read']);
    expect(prisma.bookVersion.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), TX_OPTIONS);
    expect((prisma.$transaction.mock.calls[0] as unknown[])[1]).toBe(SEO_CORE_TX);
    expect(tx.seoKeyword.updateMany).toHaveBeenCalledTimes(2);
    expect(usageWrites(tx)).toEqual([
      { ids: ['a'], usage: usage(true, 0) },
      { ids: ['b'], usage: usage(false, 0) },
    ]);
  });

  it.each(['summary', 'analysis', 'main_description', 'main_faq'] as const)(
    '%s: keywords of the own section of the version, in rank order, every row of the core',
    async (target) => {
      const { service, tx } = setup();
      await service.refresh('v1', target);
      expect(tx.seoKeyword.findMany).toHaveBeenCalledTimes(1);
      expect(tx.seoKeyword.findMany).toHaveBeenCalledWith({
        where: { core: { bookVersionId: 'v1' }, target },
        select: { id: true, phrase: true, volume: true, tier: true },
        orderBy: RANK_ORDER,
        take: SEO_CORE_MAX_KEYWORDS,
      });
      // ни одного сброса строк вне `world_entity`
      expect(
        (tx.seoKeyword.updateMany.mock.calls as Array<[{ where: object }]>).filter(
          ([a]) => !('id' in a.where),
        ),
      ).toEqual([]);
    },
  );

  it('language of the version goes to the coverage (ru stems, not en)', async () => {
    const keywords = { summary: [keyword('a', 'обломов книги', 10)] };
    const ru = setup({
      keywords,
      language: 'ru',
      summary: { summary: 'Обломов и книга.', brief: null },
    });
    await ru.service.refresh('v1', 'summary');
    expect(usageWrites(ru.tx)).toEqual([{ ids: ['a'], usage: usage(true, 0) }]);
    const en = setup({
      keywords,
      language: 'en',
      summary: { summary: 'Обломов и книга.', brief: null },
    });
    await en.service.refresh('v1', 'summary');
    expect(usageWrites(en.tx)).toEqual([{ ids: ['a'], usage: usage(false, 0) }]);
  });

  it('no core - no text read and no write', async () => {
    const { service, tx } = setup({ core: null });
    await service.refresh('v1', 'summary');
    expect(tx.bookSummary.findUnique).toHaveBeenCalledTimes(0);
    expect(tx.seoKeyword.updateMany).toHaveBeenCalledTimes(0);
  });

  it('section without keywords writes nothing', async () => {
    const { service, tx } = setup({ keywords: { summary: [] } });
    await service.refresh('v1', 'summary');
    expect(tx.seoKeyword.updateMany).toHaveBeenCalledTimes(0);
  });

  // Круг 5 (tests): «главный» - первые `SEO_PRIMARY_LIMIT` строк раздела по рангу, шестая - нет.
  it('primary: the first five rows of the section in rank order, the sixth is not', async () => {
    const rows = [6, 5, 4, 3, 2, 1].map((n) => keyword(`k${n}`, `zz${n}`, n * 10));
    const { service, tx } = setup({ keywords: { summary: [...rows].reverse() } });
    await service.refresh('v1', 'summary');
    expect(usageWrites(tx)).toEqual([
      { ids: ['k6', 'k5', 'k4', 'k3', 'k2'], usage: usage(false, 0, true) },
      { ids: ['k1'], usage: usage(false, 0, false) },
    ]);
  });

  it('keywords with the same mark go in one write', async () => {
    const { service, tx } = setup({
      keywords: { summary: [keyword('a', 'oblomov', 10), keyword('b', 'sofa', 5)] },
    });
    await service.refresh('v1', 'summary');
    expect(tx.seoKeyword.updateMany).toHaveBeenCalledTimes(1);
    expect(usageWrites(tx)).toEqual([{ ids: ['a', 'b'], usage: usage(true, 1) }]);
  });

  describe('summary (S5)', () => {
    it('found only on the main page; sections count verbatim repeats only', async () => {
      const { service, tx } = setup({
        summary: { brief: 'Oblomov in short.', summary: 'Oblomov sleeps all day.' },
        sections: [
          { title: 'Part one', text: 'Stolz visits. Stolz visits. Stolz visits. Stolz visits.' },
        ],
        keywords: { summary: [keyword('a', 'oblomov', 10), keyword('b', 'stolz visits', 5)] },
      });
      await service.refresh('v1', 'summary');
      expect(tx.bookSummarySection.findMany).toHaveBeenCalledTimes(1);
      expect(tx.bookSummarySection.findMany).toHaveBeenCalledWith({
        where: { bookVersionId: 'v1' },
        select: { title: true, text: true },
        orderBy: { number: 'asc' },
        take: SUMMARY_SECTION_LIMITS.sectionsPerVersion,
      });
      expect(usageWrites(tx)).toEqual([
        { ids: ['a'], usage: usage(true, 2) },
        // слова ключа только в разделе — не найден, но дословные повторы раздела посчитаны
        { ids: ['b'], usage: usage(false, 4) },
      ]);
    });

    it('accepted HTML: words of a key in different paragraphs are not found', async () => {
      const { service, tx } = setup({
        summary: { brief: null, summary: '<p>Oblomov sleeps all day</p><p>The sofa is old</p>' },
        keywords: { summary: [keyword('a', 'oblomov sofa', 10)] },
      });
      await service.refresh('v1', 'summary');
      expect(usageWrites(tx)).toEqual([{ ids: ['a'], usage: usage(false, 0) }]);
    });

    it('accepted HTML: a link address is not text, entities are decoded', async () => {
      const { service, tx } = setup({
        summary: {
          brief: null,
          summary: '<p>Nick meets <a href="/en/gatsby">his neighbour</a> &amp; Daisy.</p>',
        },
        keywords: { summary: [keyword('a', 'gatsby', 10), keyword('b', 'neighbour daisy', 5)] },
      });
      await service.refresh('v1', 'summary');
      expect(usageWrites(tx)).toEqual([
        { ids: ['a'], usage: usage(false, 0) },
        { ids: ['b'], usage: usage(true, 1) },
      ]);
    });

    it('no summary yet: every keyword is marked not found', async () => {
      const { service, tx } = setup({ summary: null });
      await service.refresh('v1', 'summary');
      expect(usageWrites(tx)).toEqual([{ ids: ['a', 'b'], usage: usage(false, 0) }]);
    });
  });

  it('analysis: text fields of the analysis, service fields skipped', async () => {
    const { service, tx } = setup({
      analysis: {
        themes: [{ title: 'Apathy', text: 'Oblomov never leaves the sofa.', key: 'stolz' }],
        quotes: [{ quote: 'Life touches.', sourceUrl: 'https://x.y/zakhar' }],
      },
      keywords: {
        analysis: [
          keyword('a', 'oblomov sofa', 10),
          keyword('b', 'stolz', 5),
          keyword('c', 'zakhar', 1),
        ],
      },
    });
    await service.refresh('v1', 'analysis');
    expect(tx.bookAnalysis.findUnique).toHaveBeenCalledTimes(1);
    expect(tx.bookAnalysis.findUnique).toHaveBeenCalledWith({
      where: { bookVersionId: 'v1' },
      omit: { id: true, bookVersionId: true, createdAt: true, updatedAt: true, hasCore: true },
    });
    expect(usageWrites(tx)).toEqual([
      { ids: ['a'], usage: usage(true, 0) },
      { ids: ['b', 'c'], usage: usage(false, 0) },
    ]);
  });

  describe('world_entity', () => {
    const entities = [
      { key: 'stolz', name: 'Stolz', short: 'Stolz is a loyal friend.', blocks: [] },
      {
        key: 'olga',
        name: 'Olga',
        short: null,
        blocks: [{ title: 'Song', text: 'Olga sings Casta diva.' }],
      },
    ];
    const keywords = {
      world_entity: [
        keyword('s1', 'stolz friend', 10, 'stolz'),
        keyword('o1', 'olga casta diva', 7, 'olga'),
        keyword('o2', 'olga stolz', 3, 'olga'),
      ],
    };

    it('all entities: one keyword read for every entity, each page apart', async () => {
      const { service, tx } = setup({ entities, keywords });
      await service.refresh('v1', 'world_entity');
      expect(tx.bookWorldEntity.findMany).toHaveBeenCalledTimes(1);
      expect(tx.bookWorldEntity.findMany).toHaveBeenCalledWith({
        where: { bookVersionId: 'v1' },
        select: { key: true, name: true, short: true, blocks: true },
        orderBy: { key: 'asc' },
        take: BOOK_WORLD_LIMITS.entities,
      });
      expect(tx.seoKeyword.findMany).toHaveBeenCalledTimes(1);
      expect(tx.seoKeyword.findMany.mock.calls[0][0]).toMatchObject({
        where: {
          core: { bookVersionId: 'v1' },
          target: 'world_entity',
          worldEntity: { bookVersionId: 'v1' },
        },
      });
      expect(
        (tx.seoKeyword.findMany.mock.calls[0][0] as unknown as { where: { worldEntity: object } })
          .where.worldEntity,
      ).not.toHaveProperty('key');
      expect(tx.seoKeyword.findMany.mock.calls[0][0]).toMatchObject({
        orderBy: RANK_ORDER,
        take: SEO_CORE_MAX_KEYWORDS,
      });
      // Одна группа записи на раздел: одинаковая отметка разных сущностей — один `updateMany`
      expect(usageWrites(tx)).toEqual([
        { ids: ['s1', 'o1'], usage: usage(true, 0) },
        // «stolz» есть только на странице Штольца: страница Ольги его не даёт
        { ids: ['o2'], usage: usage(false, 0) },
      ]);
    });

    type ResetArg = { where: Record<string, unknown>; data: { usage: unknown } };
    const resetCalls = (t: ReturnType<typeof setup>['tx']) =>
      (t.seoKeyword.updateMany.mock.calls as Array<[ResetArg]>)
        .map(([a]) => a)
        .filter((a) => !('id' in a.where));

    // Круг 2 (S8): строки удалённых сущностей (`worldEntityId` снят `SetNull`) теряют отметку и
    // тогда, когда у оставшихся сущностей ключей нет вовсе.
    it.each([
      ['with keywords', keywords],
      ['without keywords', { world_entity: [] }],
    ])('all entities %s: rows of deleted entities lose usage (SQL NULL)', async (_, kw) => {
      const { service, tx } = setup({ entities, keywords: kw });
      await service.refresh('v1', 'world_entity');
      const resets = resetCalls(tx);
      expect(resets).toEqual([
        {
          where: {
            core: { bookVersionId: 'v1' },
            target: 'world_entity',
            worldEntityId: null,
            NOT: { usage: { equals: Prisma.AnyNull } },
          },
          data: { usage: Prisma.DbNull },
        },
      ]);
      // `toEqual` не различает классы пустых значений Prisma: SQL NULL, а не JSON `null`
      expect(resets[0].data.usage).toBe(Prisma.DbNull);
      expect((resets[0].where as { NOT: { usage: { equals: unknown } } }).NOT.usage.equals).toBe(
        Prisma.AnyNull,
      );
    });

    it('given keys: no reset of deleted entities, only the given pages', async () => {
      const { service, tx } = setup({ entities: [entities[1]], keywords });
      await service.refresh('v1', 'world_entity', ['olga']);
      expect(resetCalls(tx)).toEqual([]);
    });

    it('given keys: entities and keywords filtered by key in', async () => {
      const { service, tx } = setup({ entities: [entities[1]], keywords });
      await service.refresh('v1', 'world_entity', ['olga']);
      expect(tx.bookWorldEntity.findMany).toHaveBeenCalledTimes(1);
      expect(tx.bookWorldEntity.findMany.mock.calls[0][0]).toMatchObject({
        where: { bookVersionId: 'v1', key: { in: ['olga'] } },
      });
      expect(tx.seoKeyword.findMany).toHaveBeenCalledTimes(1);
      expect(tx.seoKeyword.findMany.mock.calls[0][0]).toMatchObject({
        where: { worldEntity: { bookVersionId: 'v1', key: { in: ['olga'] } } },
      });
      // строки Штольца в выборке мока есть, но его страница не читалась — отметки ему нет
      expect(usageWrites(tx)).toEqual([
        { ids: ['o1'], usage: usage(true, 0) },
        { ids: ['o2'], usage: usage(false, 0) },
      ]);
    });
  });

  it('main_description: accepted description of the version', async () => {
    const { service, tx } = setup({
      description: '<p>A novel about Oblomov.</p><p>His sofa is famous.</p>',
      keywords: {
        main_description: [keyword('a', 'novel oblomov', 10), keyword('b', 'oblomov sofa', 5)],
      },
    });
    await service.refresh('v1', 'main_description');
    expect(tx.bookVersion.findUnique).toHaveBeenCalledWith({
      where: { id: 'v1' },
      select: { description: true },
    });
    // язык версии под замком и текст описания — два чтения, не больше
    expect(tx.bookVersion.findUnique).toHaveBeenCalledTimes(2);
    expect(usageWrites(tx)).toEqual([
      { ids: ['a'], usage: usage(true, 0) },
      { ids: ['b'], usage: usage(false, 0) },
    ]);
  });

  // `F09-9` п.9: текст раздела `main_meta` — сохранённая мета версии.
  describe('main_meta', () => {
    const keywords = {
      main_meta: [
        keyword('a', 'oblomov novel', 10),
        keyword('b', 'oblomov sofa', 5),
        keyword('c', 'novel sofa', 3),
      ],
    };

    it('meta title and description; words of a key from both fields are not one sentence', async () => {
      const { service, tx } = setup({
        keywords,
        meta: { metaTitle: 'Oblomov novel', metaDescription: 'Oblomov on the sofa' },
      });
      await service.refresh('v1', 'main_meta');
      expect(tx.bookVersion.findUnique).toHaveBeenCalledWith({
        where: { id: 'v1' },
        select: { seo: { select: { metaTitle: true, metaDescription: true } } },
      });
      expect(usageWrites(tx)).toEqual([
        { ids: ['a'], usage: usage(true, 1) },
        { ids: ['b'], usage: usage(true, 0) },
        { ids: ['c'], usage: usage(false, 0) },
      ]);
    });

    it.each([
      ['no SEO row', null],
      ['empty fields', { metaTitle: null, metaDescription: null }],
    ])('%s: every keyword is marked not found', async (_, meta) => {
      const { service, tx } = setup({ keywords, meta });
      await service.refresh('v1', 'main_meta');
      expect(usageWrites(tx)).toEqual([{ ids: ['a', 'b', 'c'], usage: usage(false, 0) }]);
    });
  });

  // Круг 6 (арбитр): название версии доходит до покрытия — слово названия, совпавшее с маркером,
  // остаётся обязательным.
  // F09-7a (Q10): текст раздела `main_faq` — вопросы и ответы пар `read`; черновые пары не считаются.
  describe('main_faq', () => {
    const faq = [
      {
        question: 'Why does Oblomov lie on the sofa?',
        answer: 'He is afraid of life.',
        status: 'read',
      },
      { question: 'Who is Stolz?', answer: 'A friend of Oblomov.', status: 'draft' },
    ] as const;
    const keywords = {
      main_faq: [keyword('s', 'oblomov sofa', 10), keyword('z', 'stolz', 5)],
    };

    it('read pairs only: a keyword of a draft pair is not found', async () => {
      const { service, tx } = setup({ keywords, faq: [...faq] });
      await service.refresh('v1', 'main_faq');
      expect(tx.faqItem.findMany).toHaveBeenCalledWith({
        where: { bookVersionId: 'v1', status: 'read' },
        select: { question: true, answer: true },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        take: 12,
      });
      expect(usageWrites(tx)).toEqual([
        { ids: ['s'], usage: usage(true, 0) },
        { ids: ['z'], usage: usage(false, 0) },
      ]);
    });

    it('the draft pair once read counts', async () => {
      const { service, tx } = setup({
        keywords,
        faq: faq.map((f) => ({ ...f, status: 'read' as const })),
      });
      await service.refresh('v1', 'main_faq');
      expect(usageWrites(tx)).toEqual([
        { ids: ['s'], usage: usage(true, 0) },
        { ids: ['z'], usage: usage(true, 1) },
      ]);
    });

    it('markFaqUsageQuietly recounts main_faq and swallows a failure into the log', async () => {
      const ok = setup({ keywords, faq: [...faq] });
      await ok.service.markFaqUsageQuietly('v1');
      expect(ok.tx.faqItem.findMany).toHaveBeenCalledTimes(1);
      expect(usageWrites(ok.tx)).toHaveLength(2);

      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const failing = setup({ keywords, faq: [...faq] });
      failing.prisma.$transaction.mockRejectedValueOnce(new Error('pool timeout'));
      await expect(failing.service.markFaqUsageQuietly('v1')).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('main_faq');
    });
  });

  it('refresh: a title word that is a lexicon marker is still required', async () => {
    const phrase = 'the plot against america summary';
    const run = async (text: string) => {
      const { service, tx } = setup({
        book: { title: 'The Plot Against America', author: 'Philip Roth' },
        summary: { summary: text, brief: null },
        keywords: { summary: [keyword('p', phrase, 10)] },
      });
      await service.refresh('v1', 'summary');
      return usageWrites(tx);
    };
    expect(await run('Against America the story turns.')).toEqual([
      { ids: ['p'], usage: usage(false, 0) },
    ]);
    expect(await run('The plot against America turns.')).toEqual([
      { ids: ['p'], usage: usage(true, 0) },
    ]);
  });

  // Круг 7 (tests): название читается по своей версии и доходит до сводок черновика тоже.
  it('book names: read by the version id with the three fields; drafts use them too', async () => {
    const book = { title: 'The Plot Against America', author: 'Philip Roth' };
    const phrase = 'the plot against america summary';
    const { service, prisma } = setup({
      book,
      keywords: {
        summary: [keyword('p', phrase, 10)],
        world_entity: [keyword('e', 'the plot against america essay', 10, 'lindbergh')],
      },
    });
    const draft = await service.draftCoverage('v1', 'en', 'summary', ['Against America it turns.']);
    expect(draft?.keywords[0].found).toBe(false);
    expect(prisma.bookVersion.findUnique).toHaveBeenCalledWith({
      where: { id: 'v1' },
      select: { title: true, alternativeTitles: true, author: true },
    });
    const entity = await service.draftEntityCoverage(
      'v1',
      'en',
      new Map([['lindbergh', { page: 'Against America he flies.', name: 'Lindbergh' }]]),
    );
    expect(entity.get('lindbergh')?.keywords[0].found).toBe(false);
    const found = await service.draftEntityCoverage(
      'v1',
      'en',
      new Map([['lindbergh', { page: 'The plot against America grows.', name: 'Lindbergh' }]]),
    );
    expect(found.get('lindbergh')?.keywords[0].found).toBe(true);
  });

  describe('refreshAll (S8)', () => {
    it('drops usage outside the sections with text and refreshes all six in one transaction', async () => {
      const { service, tx, prisma, order } = setup({
        description: 'Oblomov.',
        keywords: { main_description: [keyword('d', 'oblomov', 1)] },
      });
      await service.refreshAll('v1');
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), TX_OPTIONS);
      // Название — один раз до замка ядра (L-020), замок — первым шагом транзакции.
      expect(order.slice(0, 2)).toEqual(['names', 'lock']);
      expect(prisma.bookVersion.findUnique).toHaveBeenCalledTimes(1);
      const calls = tx.seoKeyword.updateMany.mock.calls as Array<[Record<string, unknown>]>;
      expect(calls[0][0]).toEqual({
        where: {
          core: { bookVersionId: 'v1' },
          target: {
            notIn: [
              'summary',
              'analysis',
              'world_entity',
              'main_meta',
              'main_description',
              'main_faq',
            ],
          },
          NOT: { usage: { equals: Prisma.AnyNull } },
        },
        data: { usage: Prisma.DbNull },
      });
      // `toEqual` не различает классы пустых значений Prisma: SQL NULL, а не JSON `null`
      const reset = calls[0][0] as {
        where: { NOT: { usage: { equals: unknown } } };
        data: { usage: unknown };
      };
      expect(reset.data.usage).toBe(Prisma.DbNull);
      expect(reset.where.NOT.usage.equals).toBe(Prisma.AnyNull);
      const targets = (
        tx.seoKeyword.findMany.mock.calls as Array<[{ where: { target: string } }]>
      ).map(([a]) => a.where.target);
      expect(targets).toEqual([
        'summary',
        'analysis',
        'world_entity',
        'main_meta',
        'main_description',
        'main_faq',
      ]);
      expect(tx.bookSummary.findUnique).toHaveBeenCalledTimes(1);
      expect(tx.bookAnalysis.findUnique).toHaveBeenCalledTimes(1);
      expect(tx.bookWorldEntity.findMany).toHaveBeenCalledTimes(1);
      expect(usageWrites(tx)).toEqual([
        { ids: ['a'], usage: usage(true, 0) },
        { ids: ['b'], usage: usage(false, 0) },
        { ids: ['d'], usage: usage(true, 1) },
      ]);
    });

    it('no core - nothing is reset', async () => {
      const { service, tx } = setup({ core: null });
      await service.refreshAll('v1');
      expect(tx.seoKeyword.updateMany).toHaveBeenCalledTimes(0);
      expect(tx.seoKeyword.findMany).toHaveBeenCalledTimes(0);
    });
  });

  describe('quiet wrappers: a failure goes to the log, not to the caller', () => {
    it.each([
      ['refreshQuietly', (s: SeoUsageService) => s.refreshQuietly('v1', 'summary')],
      ['refreshAllQuietly', (s: SeoUsageService) => s.refreshAllQuietly('v1')],
      ['refreshAllSoon', (s: SeoUsageService) => s.refreshAllSoon('v1')],
    ] as const)('%s', async (_, call) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { service, prisma } = setup();
      prisma.$transaction.mockRejectedValueOnce(new Error('pool timeout'));
      await expect(call(service)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('pool timeout');
      expect(warn.mock.calls[0][0]).toContain('v1');
    });

    it('refreshQuietly passes the entity keys through', async () => {
      const { service, tx } = setup();
      await service.refreshQuietly('v1', 'world_entity', ['olga']);
      expect(tx.bookWorldEntity.findMany.mock.calls[0][0]).toMatchObject({
        where: { key: { in: ['olga'] } },
      });
    });

    it('quietly: a failure is a warning with the subject, not an exception', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { service } = setup();
      await expect(
        service.quietly('summary run r1', () => Promise.reject(new Error('tx aborted'))),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('summary run r1');
      expect(warn.mock.calls[0][0]).toContain('tx aborted');
    });

    it('quietly: success runs once, no warning', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { service } = setup();
      const run = jest.fn().mockResolvedValue({ ok: true });
      await expect(service.quietly('x', run)).resolves.toBeUndefined();
      expect(run).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(0);
    });

    it('draftCoverageQuietly is gone: one wrapper for every run', () => {
      const { service } = setup();
      expect('draftCoverageQuietly' in service).toBe(false);
    });
  });

  /** `LEGACY-511`: замок ядра держит сборка - ответ на сохранение текста её не ждёт. */
  describe('the core lock is busy', () => {
    function busy() {
      const s = setup();
      let unlock: () => void = () => undefined;
      const lock = new Promise<void>((resolve) => (unlock = resolve));
      s.tx.$queryRaw.mockImplementation(() => lock.then(() => []));
      return { ...s, unlock: () => unlock() };
    }
    const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

    beforeEach(() => jest.useFakeTimers({ now: new Date(NOW), doNotFake: ['setImmediate'] }));

    it.each([
      ['refreshQuietly', (s: SeoUsageService) => s.refreshQuietly('v1', 'summary')],
      ['markFaqUsageQuietly', (s: SeoUsageService) => s.markFaqUsageQuietly('v1')],
      ['refreshAllSoon', (s: SeoUsageService) => s.refreshAllSoon('v1')],
    ] as const)('%s lets the caller go after a second, the marks land later', async (_, call) => {
      expect(SEO_USAGE_WAIT_MS).toBe(1_000);
      const { service, tx, unlock } = busy();
      tx.seoKeyword.findMany.mockResolvedValue([
        { id: 'a', phrase: 'sofa', volume: 1, tier: null },
      ]);
      let answered = false;
      const answer = call(service).then(() => (answered = true));
      await jest.advanceTimersByTimeAsync(SEO_USAGE_WAIT_MS - 1);
      expect(answered).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await answer;
      expect(usageWrites(tx)).toEqual([]);
      unlock();
      await service.onModuleDestroy();
      expect(usageWrites(tx).length).toBeGreaterThan(0);
    });

    it('refreshAllQuietly (writers of the core) waits to the end', async () => {
      const { service, unlock } = busy();
      let answered = false;
      const answer = service.refreshAllQuietly('v1').then(() => (answered = true));
      await jest.advanceTimersByTimeAsync(SEO_USAGE_WAIT_MS * 20);
      expect(answered).toBe(false);
      unlock();
      await answer;
    });

    it('module destroy waits for the pass in progress', async () => {
      const { service, unlock } = busy();
      void service.refreshQuietly('v1', 'summary');
      let closed = false;
      const closing = service.onModuleDestroy().then(() => (closed = true));
      await tick();
      expect(closed).toBe(false);
      unlock();
      await closing;
    });

    it('module destroy does not hang on a lock nobody releases', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { service } = busy();
      void service.refreshQuietly('v1', 'summary');
      const closing = service.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
      await closing;
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('SEO usage queue');
    });
  });

  it('a free lock: the marks are written before the answer, no timer is left', async () => {
    jest.useFakeTimers({ now: new Date(NOW) });
    const { service, tx } = setup();
    await service.refreshQuietly('v1', 'summary');
    expect(usageWrites(tx)).toHaveLength(2);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('one pass, a failed section does not cancel the next one', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { service, tx, prisma } = setup();
    prisma.$transaction.mockRejectedValueOnce(new Error('pool timeout'));
    await Promise.all([
      service.refreshQuietly('v1', 'analysis'),
      service.refreshQuietly('v1', 'summary'),
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('analysis of version v1');
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(usageWrites(tx)).toHaveLength(2);
  });

  describe('draftEntityCoverage', () => {
    const keywords = {
      world_entity: [
        keyword('s1', 'stolz friend', 10, 'stolz'),
        keyword('o1', 'olga sings', 7, 'olga'),
      ],
    };

    it('one keyword read for every entity; an entity without keywords is null', async () => {
      const { service, prisma } = setup({ keywords });
      const pages = new Map([
        ['stolz', { page: 'Stolz is a loyal friend.', name: 'Stolz' }],
        ['olga', { page: 'Olga is quiet.', name: 'Olga' }],
        ['zakhar', { page: 'Zakhar sleeps.', name: 'Zakhar' }],
      ]);
      const out = await service.draftEntityCoverage('v1', 'en', pages);
      expect(prisma.seoKeyword.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.seoKeyword.findMany.mock.calls[0][0]).toMatchObject({
        where: {
          core: { bookVersionId: 'v1' },
          target: 'world_entity',
          worldEntity: { bookVersionId: 'v1', key: { in: ['stolz', 'olga', 'zakhar'] } },
        },
        orderBy: RANK_ORDER,
      });
      expect([...out.keys()]).toEqual(['stolz', 'olga', 'zakhar']);
      expect(out.get('stolz')?.keywords.map((k) => [k.id, k.found])).toEqual([['s1', true]]);
      expect(out.get('olga')?.keywords.map((k) => [k.id, k.found])).toEqual([['o1', false]]);
      expect(out.get('olga')?.warnings).toEqual([
        { kind: 'primary_missing', phrase: 'olga sings' },
      ]);
      expect(out.get('zakhar')).toBeNull();
    });

    it('reads through the given db (transaction of the run), not through prisma (B09)', async () => {
      const { service, prisma } = setup({ keywords });
      const findMany = jest
        .fn()
        .mockResolvedValue([{ ...keyword('s1', 'stolz', 1), worldEntity: { key: 'stolz' } }]);
      const names = jest.fn().mockResolvedValue([]);
      const version = jest
        .fn()
        .mockResolvedValue({ title: 'Oblomov', alternativeTitles: null, author: 'Goncharov' });
      const db = {
        seoKeyword: { findMany },
        bookWorldEntity: { findMany: names },
        bookVersion: { findUnique: version },
      } as unknown as Parameters<SeoUsageService['draftEntityCoverage']>[3];
      const out = await service.draftEntityCoverage(
        'v1',
        'en',
        new Map([['stolz', { page: 'Stolz.', name: 'Stolz' }]]),
        db,
      );
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(names).toHaveBeenCalledTimes(1);
      expect(version).toHaveBeenCalledTimes(1);
      expect(prisma.seoKeyword.findMany).toHaveBeenCalledTimes(0);
      expect(prisma.bookWorldEntity.findMany).toHaveBeenCalledTimes(0);
      expect(prisma.bookVersion.findUnique).toHaveBeenCalledTimes(0);
      expect(out.get('stolz')?.primaryUsed).toBe(1);
    });

    // Решение `F09 | F09-5 круг 3` D: ключ — имя или форма сущности её страницы — вне лимита
    // повторов и доли; «найден» как обычно; многословный ключ с именем лимит держит.
    const tenTimes = Array.from({ length: 10 }, () => 'Kurtz speaks.').join(' ');
    const kurtz = {
      key: 'kurtz',
      type: 'character',
      name: 'Mr Kurtz',
      aliases: ['Kurtz'],
      aliasExclusions: null,
    };

    it('own name of the entity (alias form): no overuse and no density, still found', async () => {
      const { service, tx } = setup({
        keywords: { world_entity: [keyword('k1', 'kurtz', 10, 'kurtz')] },
        names: [kurtz],
      });
      const out = await service.draftEntityCoverage(
        'v1',
        'en',
        new Map([['kurtz', { page: tenTimes, name: 'Mr Kurtz' }]]),
      );
      expect(tx.bookWorldEntity.findMany).toHaveBeenCalledWith({
        where: { bookVersionId: 'v1', key: { in: ['kurtz'] } },
        select: { type: true, key: true, name: true, aliases: true, aliasExclusions: true },
        take: BOOK_WORLD_LIMITS.entities,
      });
      expect(tx.bookWorldEntity.findMany).toHaveBeenCalledTimes(1);
      const c = out.get('kurtz');
      expect(c?.keywords.map((k) => [k.found, k.exact])).toEqual([[true, 10]]);
      expect(c?.warnings).toEqual([]);
    });

    it('a name taken from the draft only (new entity) is exempt too', async () => {
      const { service } = setup({
        keywords: { world_entity: [keyword('k1', 'kurtz', 10, 'kurtz')] },
        names: [],
      });
      const out = await service.draftEntityCoverage(
        'v1',
        'en',
        new Map([['kurtz', { page: tenTimes, name: 'Kurtz' }]]),
      );
      expect(out.get('kurtz')?.warnings).toEqual([]);
    });

    it('a multi-word key with the name keeps the limit; the name next to it does not', async () => {
      const page = Array.from({ length: 4 }, () => 'Kurtz speaks.').join(' ');
      const { service } = setup({
        keywords: {
          world_entity: [
            keyword('k1', 'kurtz', 10, 'kurtz'),
            keyword('k2', 'kurtz speaks', 5, 'kurtz'),
          ],
        },
        names: [kurtz],
      });
      const out = await service.draftEntityCoverage(
        'v1',
        'en',
        new Map([['kurtz', { page, name: 'Mr Kurtz' }]]),
      );
      const kinds = out.get('kurtz')?.warnings.map((w) => [w.kind, 'phrase' in w ? w.phrase : '']);
      expect(kinds).toEqual([
        ['overuse', 'kurtz speaks'],
        ['density', ''],
      ]);
    });

    it('no keywords at all - entity names are not read', async () => {
      const { service, tx } = setup({ keywords: { world_entity: [] }, names: [kurtz] });
      await service.draftEntityCoverage('v1', 'en', new Map([['kurtz', { page: 'x', name: 'x' }]]));
      expect(tx.bookWorldEntity.findMany).toHaveBeenCalledTimes(0);
    });
  });

  describe('draftCoverage', () => {
    // `F09-12`, решение арбитра `F09 | F09-12 круг 2` K5: названия, по которым считалось «найден», -
    // из того же одного чтения версии; ключей нет - ни сводки, ни чтения версии.
    it('draftCoverageWithNames: the coverage and the names of one read of the version', async () => {
      const empty = setup({ keywords: { summary: [] } });
      expect(await empty.service.draftCoverageWithNames('v1', 'en', 'summary', ['text'])).toEqual({
        coverage: null,
        names: null,
      });
      expect(empty.prisma.bookVersion.findUnique).not.toHaveBeenCalled();
      const { service, prisma } = setup({ book: { title: 'Oblomov', author: 'Ivan Goncharov' } });
      const both = await service.draftCoverageWithNames('v1', 'en', 'summary', [
        'Oblomov on the sofa.',
      ]);
      // Один вызов - одно чтение версии, своей, тремя полями названий.
      expect(prisma.bookVersion.findUnique).toHaveBeenCalledTimes(1);
      expect(prisma.bookVersion.findUnique).toHaveBeenCalledWith({
        where: { id: 'v1' },
        select: { title: true, alternativeTitles: true, author: true },
      });
      expect(both.names).toEqual(
        seoBookNames({ title: 'Oblomov', alternativeTitles: null, author: 'Ivan Goncharov' }),
      );
      expect(both.coverage).toEqual(
        await service.draftCoverage('v1', 'en', 'summary', ['Oblomov on the sofa.']),
      );
    });

    it('without keywords is null, with keywords - the coverage', async () => {
      const empty = setup({ keywords: { summary: [] } });
      expect(await empty.service.draftCoverage('v1', 'en', 'summary', ['text'])).toBeNull();
      const { service } = setup();
      const c = await service.draftCoverage('v1', 'en', 'summary', ['Oblomov on the sofa.']);
      expect(c?.primaryUsed).toBe(1);
      expect(c?.primaryTotal).toBe(2);
      expect(c?.keywords.map((k) => [k.id, k.found, k.exact])).toEqual([
        ['a', true, 0],
        ['b', false, 0],
      ]);
    });

    it('foundPages: words only past the first pages are not found', async () => {
      const { service } = setup();
      const c = await service.draftCoverage(
        'v1',
        'en',
        'summary',
        ['Nothing here.', 'Oblomov on the sofa.'],
        { foundPages: 1 },
      );
      expect(c?.keywords[0].found).toBe(false);
    });

    it('reads through the given db (transaction of the run), not through prisma (B09)', async () => {
      const { service, prisma } = setup();
      const findMany = jest.fn().mockResolvedValue([keyword('x', 'oblomov', 1)]);
      const findUnique = jest
        .fn()
        .mockResolvedValue({ title: 'Oblomov', alternativeTitles: null, author: 'Goncharov' });
      const db = { seoKeyword: { findMany }, bookVersion: { findUnique } };
      const c = await service.draftCoverage('v1', 'en', 'summary', ['Oblomov.'], {
        db: db as never,
      });
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(findUnique).toHaveBeenCalledTimes(1);
      expect(prisma.seoKeyword.findMany).toHaveBeenCalledTimes(0);
      expect(prisma.bookVersion.findUnique).toHaveBeenCalledTimes(0);
      expect(c?.keywords).toEqual([
        { id: 'x', phrase: 'oblomov', primary: true, found: true, exact: 1 },
      ]);
    });
  });
});

// F09-6: отметка `usage` уходит в ответ ядра — только верной формы, иначе `null`, а не сырой Json.
describe('seoKeywordUsageOf (F09-6)', () => {
  const ok = { found: true, exact: 3, primary: false, checkedAt: '2026-12-04T10:00:00.000Z' };

  it('a mark of the right shape comes out as is', () => {
    expect(seoKeywordUsageOf(ok)).toEqual(ok);
  });

  it.each<[string, Prisma.JsonValue | null]>([
    ['null', null],
    ['an array', [ok]],
    ['a string', 'found'],
    ['a number', 3],
    ['found as a string', { ...ok, found: 'yes' }],
    ['exact as a string', { ...ok, exact: '3' }],
    ['exact missing', { found: true, primary: false, checkedAt: ok.checkedAt }],
    ['primary as null', { ...ok, primary: null }],
    ['checkedAt as a number', { ...ok, checkedAt: 0 }],
  ])('%s is no mark', (_, value) => {
    expect(seoKeywordUsageOf(value)).toBeNull();
  });
});
