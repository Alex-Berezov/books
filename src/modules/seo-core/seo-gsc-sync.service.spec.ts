import { Logger } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';
import { SEO_LEXICONS } from './lexicon';
import type { GscClient, GscRow } from './providers/gsc.client';
import { SeoProviderError } from './providers/provider-http';
import type { SeoProvidersConfig } from './providers/seo-providers.config';
import { SEO_CORE_MAX_KEYWORDS, SEO_GSC_PHRASES_MAX, SEO_GSC_ROWS_MAX } from './seo-core.limits';
import { SEO_CORE_TX } from './seo-core.lock';
import type { SeoCoreService } from './seo-core.service';
import {
  SEO_GSC_SYNC_BATCH,
  SEO_GSC_SYNC_EVERY_MS,
  SEO_GSC_SYNC_MAX_FAILURES,
  SEO_GSC_SYNC_PAUSE_MS,
  SEO_GSC_SYNC_RETRY_MS,
  SeoGscSyncService,
} from './seo-gsc-sync.service';
import type { SeoUsageService } from './seo-usage.service';

/**
 * Еженедельная подтяжка GSC (`F09-8`; решения арбитра `F09 | F09-8` Q6, Q7, Q10): выборка, порция
 * и пауза, отказ одной версии, выключенный GSC; прежним строкам — только колонки GSC.
 */
const NOW = new Date('2026-12-07T12:00:00.000Z');

interface Existing {
  id: string;
  normalized: string;
  target: string;
  origin?: string;
}

const gscRow = (query: string, impressions = 10): GscRow => ({
  query,
  page: 'https://bibliaris.com/ru/book/oblomov',
  impressions,
  clicks: 1,
  position: 3,
});

function setup(
  opts: {
    isOff?: boolean;
    due?: string[];
    rows?: GscRow[];
    existing?: Existing[];
    hasCore?: boolean;
    gscSyncedAt?: Date;
  } = {},
) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRaw: jest.fn().mockResolvedValue(0),
    bookWorldEntity: { findMany: jest.fn().mockResolvedValue([]) },
    seoCore: {
      findUnique: jest.fn().mockResolvedValue(opts.hasCore === false ? null : { id: 'core-1' }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ gscSyncedAt: opts.gscSyncedAt ?? null }),
      update: jest.fn().mockResolvedValue({}),
    },
    seoKeyword: {
      findMany: jest.fn().mockResolvedValue(opts.existing ?? []),
      createMany: jest.fn((args: { data: Array<Record<string, unknown>> }) =>
        Promise.resolve({ count: args.data.length }),
      ),
    },
  };
  const prisma = {
    seoCore: {
      findMany: jest
        .fn()
        .mockResolvedValue((opts.due ?? ['v1']).map((bookVersionId) => ({ bookVersionId }))),
    },
    $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  const providers = {
    gsc: jest.fn(() =>
      opts.isOff ? null : { clientEmail: 'e', privateKey: 'k', siteUrl: 'sc-domain:x' },
    ),
  };
  const gsc = { queriesForPages: jest.fn().mockResolvedValue(opts.rows ?? []) };
  const seoCore = {
    buildInput: jest.fn().mockResolvedValue({
      bookPath: '/ru/book/oblomov',
      entities: [],
      ctx: {
        lexicon: SEO_LEXICONS.ru,
        title: 'обломов',
        altTitles: [],
        author: 'иван гончаров',
        hasReader: true,
        entities: [],
      },
    }),
  };
  const usage = { refreshAllQuietly: jest.fn().mockResolvedValue(undefined) };
  const service = new SeoGscSyncService(
    prisma as unknown as PrismaService,
    providers as unknown as SeoProvidersConfig,
    gsc as unknown as GscClient,
    seoCore as unknown as SeoCoreService,
    usage as unknown as SeoUsageService,
  );
  const stop = new AbortController();
  return { service, prisma, providers, gsc, usage, tx, stop };
}

describe('SeoGscSyncService (F09-8)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
    jest.useRealTimers();
  });

  it('GSC off: no read, no request, no write', async () => {
    const t = setup({ isOff: true });
    await expect(t.service.syncDue(t.stop.signal)).resolves.toBe(0);
    expect(t.prisma.seoCore.findMany).not.toHaveBeenCalled();
    expect(t.gsc.queriesForPages).not.toHaveBeenCalled();
  });

  it('takes published versions with a built core, a week old or never synced, in a batch', async () => {
    const t = setup({ due: [] });
    await t.service.syncDue(t.stop.signal);
    expect(t.prisma.seoCore.findMany).toHaveBeenCalledTimes(1);
    expect(t.prisma.seoCore.findMany).toHaveBeenCalledWith({
      where: {
        bookVersionId: { notIn: [] },
        bookVersion: { status: 'published' },
        builtAt: { not: null },
        OR: [
          { gscSyncedAt: null },
          { gscSyncedAt: { lt: new Date(NOW.getTime() - SEO_GSC_SYNC_EVERY_MS) } },
        ],
      },
      select: { bookVersionId: true },
      orderBy: { gscSyncedAt: { sort: 'asc', nulls: 'first' } },
      take: SEO_GSC_SYNC_BATCH,
    });
  });

  it('old rows get only the GSC columns, a vanished query gets nulls; new rows are placed by the rules', async () => {
    const meta = Array.from({ length: 5 }, (_, i) => ({
      id: `m${i}`,
      normalized: `мета ${i}`,
      target: 'main_meta',
    }));
    const t = setup({
      existing: [{ id: 'k1', normalized: 'обломов цитаты', target: 'excluded' }, ...meta],
      rows: [gscRow('обломов цитаты', 7), gscRow('обломов'), gscRow('обломов краткое содержание')],
    });
    await expect(t.service.syncDue(t.stop.signal)).resolves.toBe(1);
    expect(t.tx.$executeRaw).toHaveBeenCalledTimes(1);
    const call = t.tx.$executeRaw.mock.calls[0] as unknown[];
    expect((call[0] as string[]).join('?')).not.toMatch(/"target"|"tier"|"volume"/);
    expect(call[1]).toEqual(['k1', 'm0', 'm1', 'm2', 'm3', 'm4']);
    expect(call[2]).toEqual([7, null, null, null, null, null]);
    expect(t.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(t.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), SEO_CORE_TX);
    // Все строки ядра, закреплённые тоже.
    expect(t.tx.seoKeyword.findMany).toHaveBeenCalledTimes(1);
    expect(t.tx.seoKeyword.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { coreId: 'core-1' }, take: SEO_CORE_MAX_KEYWORDS }),
    );
    expect(t.tx.seoKeyword.createMany).toHaveBeenCalledTimes(1);
    const created = t.tx.seoKeyword.createMany.mock.calls[0][0].data;
    // Пятёрка занята прежними строками: название книги идёт в описание, а не шестым в мету.
    expect(created.map((r) => [r.normalized, r.target, r.origin])).toEqual([
      ['обломов', 'main_description', 'gsc'],
      ['обломов краткое содержание', 'summary', 'gsc'],
    ]);
    // Сборки не было: `builtAt`, `volumeSource`, `lastCostUsd` не пишутся.
    expect(t.tx.seoCore.update).toHaveBeenCalledTimes(1);
    expect(t.tx.seoCore.update).toHaveBeenCalledWith({
      where: { id: 'core-1' },
      data: { gscSyncedAt: NOW },
    });
    expect(t.usage.refreshAllQuietly).toHaveBeenCalledTimes(1);
  });

  it('adds at most the cap by impressions, and nothing to a full core', async () => {
    const rows = Array.from({ length: SEO_GSC_PHRASES_MAX + 5 }, (_, i) =>
      gscRow(`обломов фраза ${i}`, i + 1),
    );
    const t = setup({ rows });
    await t.service.syncDue(t.stop.signal);
    const created = t.tx.seoKeyword.createMany.mock.calls[0][0].data;
    expect(created).toHaveLength(SEO_GSC_PHRASES_MAX);
    expect(created[0].gscImpressions).toBe(SEO_GSC_PHRASES_MAX + 5);
    const full = setup({
      rows,
      existing: Array.from({ length: SEO_CORE_MAX_KEYWORDS }, (_, i) => ({
        id: `k${i}`,
        normalized: `k${i}`,
        target: 'main_faq',
      })),
    });
    await full.service.syncDue(full.stop.signal);
    expect(full.tx.seoKeyword.createMany).not.toHaveBeenCalled();
    expect(full.tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  // Решение `F09 | F09-8` R6: потолок строк GSC в ядре; колонки GSC обновляются и после него.
  it.each([
    [SEO_GSC_ROWS_MAX - 3, 3],
    [SEO_GSC_ROWS_MAX, 0],
    [SEO_GSC_ROWS_MAX + 50, 0],
  ])('a core with %s GSC rows takes %s new ones', async (held, added) => {
    const t = setup({
      rows: Array.from({ length: 10 }, (_, i) => gscRow(`обломов фраза ${i}`)),
      existing: Array.from({ length: held }, (_, i) => ({
        id: `k${i}`,
        normalized: `k${i}`,
        target: 'excluded',
        origin: 'gsc',
      })),
    });
    await t.service.syncDue(t.stop.signal);
    const created = t.tx.seoKeyword.createMany.mock.calls.flatMap((c) => c[0].data);
    expect(created).toHaveLength(added);
    expect(t.tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('a build wrote a newer GSC answer meanwhile - nothing is written', async () => {
    const t = setup({ rows: [gscRow('обломов сон')], gscSyncedAt: new Date(NOW.getTime() + 1) });
    await expect(t.service.syncDue(t.stop.signal)).resolves.toBe(0);
    expect(t.tx.$executeRaw).toHaveBeenCalledTimes(0);
    expect(t.tx.seoKeyword.createMany).toHaveBeenCalledTimes(0);
    expect(t.tx.seoCore.update).toHaveBeenCalledTimes(0);
  });

  it('gscSyncedAt is the time of the request, not of the write', async () => {
    const t = setup();
    t.gsc.queriesForPages.mockImplementationOnce(() => {
      jest.setSystemTime(NOW.getTime() + 60_000);
      return Promise.resolve([]);
    });
    await t.service.syncDue(t.stop.signal);
    expect(t.tx.seoCore.update).toHaveBeenCalledTimes(1);
    expect(t.tx.seoCore.update).toHaveBeenCalledWith({
      where: { id: 'core-1' },
      data: { gscSyncedAt: NOW },
    });
  });

  it('pauses between versions', async () => {
    const t = setup({ due: ['v1', 'v2'] });
    const pass = t.service.syncDue(t.stop.signal);
    await jest.advanceTimersByTimeAsync(SEO_GSC_SYNC_PAUSE_MS - 1);
    expect(t.gsc.queriesForPages).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await expect(pass).resolves.toBe(2);
    expect(t.gsc.queriesForPages).toHaveBeenCalledTimes(2);
  });

  it('a refused version writes nothing, does not stop the next one and waits a day', async () => {
    const t = setup({ due: ['bad', 'good'] });
    t.gsc.queriesForPages.mockRejectedValueOnce(new SeoProviderError('HTTP 403'));
    const pass = t.service.syncDue(t.stop.signal);
    await jest.advanceTimersByTimeAsync(SEO_GSC_SYNC_PAUSE_MS);
    await expect(pass).resolves.toBe(1);
    expect(t.prisma.$transaction).toHaveBeenCalledTimes(1);
    const excluded = () =>
      (
        t.prisma.seoCore.findMany.mock.lastCall as [
          { where: { bookVersionId: { notIn: string[] } } },
        ]
      )[0].where.bookVersionId.notIn;
    t.prisma.seoCore.findMany.mockResolvedValue([]);
    await t.service.syncDue(t.stop.signal);
    expect(excluded()).toEqual(['bad']);
    await jest.advanceTimersByTimeAsync(SEO_GSC_SYNC_RETRY_MS);
    await t.service.syncDue(t.stop.signal);
    expect(excluded()).toEqual([]);
  });

  it('several refusals in a row end the pass', async () => {
    const t = setup({ due: ['a', 'b', 'c', 'd', 'e'] });
    t.gsc.queriesForPages.mockRejectedValue(new SeoProviderError('HTTP 500'));
    const pass = t.service.syncDue(t.stop.signal);
    await jest.advanceTimersByTimeAsync(SEO_GSC_SYNC_PAUSE_MS * 5);
    await expect(pass).resolves.toBe(0);
    expect(t.gsc.queriesForPages).toHaveBeenCalledTimes(SEO_GSC_SYNC_MAX_FAILURES);
  });

  it('a stop of the process ends the pause at once and is not a refusal', async () => {
    const t = setup({ due: ['v1', 'v2'] });
    const pass = t.service.syncDue(t.stop.signal);
    await jest.advanceTimersByTimeAsync(1);
    t.stop.abort();
    await expect(pass).resolves.toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a deleted core is skipped, not created', async () => {
    const t = setup({ hasCore: false, rows: [gscRow('обломов')] });
    await expect(t.service.syncDue(t.stop.signal)).resolves.toBe(0);
    expect(t.tx.seoKeyword.createMany).not.toHaveBeenCalled();
    expect(t.usage.refreshAllQuietly).not.toHaveBeenCalled();
  });
});
