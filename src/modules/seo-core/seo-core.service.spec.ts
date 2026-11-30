import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { SEO_CORE_MAX_KEYWORDS, SeoCoreService } from './seo-core.service';

/**
 * Ветки сервиса, до которых e2e не дотягивается объёмом (F09-1, круги ревью 1-2): потолок ядра
 * при ручном добавлении и затравке, места пятёрки под закреплёнными строками, условие
 * `editorLocked: false` при перераскладке, шаблоны героя только у `character`.
 */
describe('SeoCoreService (F09-1)', () => {
  const entity = (id: string, type: string, name: string) => ({
    id,
    type,
    key: id,
    name,
    aliases: null,
    aliasExclusions: null,
  });
  const version = {
    language: 'ru',
    title: 'Обломов',
    alternativeTitles: ['Сон Обломова', 42],
    author: 'Иван Гончаров',
    type: 'text',
    chapters: [{ id: 'c1' }],
    worldEntities: [
      entity('stolz', 'character', 'Андрей Штольц'),
      entity('oblomovka', 'place', 'Обломовка'),
      // имя короче WORLD_MIN_FORM_LETTERS: у readerNameForms его нет, правило 2 его не узнает
      entity('iya', 'character', 'Ия'),
    ],
  };

  const KEYWORD_ROW = {
    id: 'k1',
    phrase: 'p',
    target: 'main_faq',
    intent: 'question',
    origin: 'manual',
    volume: null,
    volumeCheckedAt: null,
    tier: null,
    excludeReason: null,
    gscImpressions: null,
    gscClicks: null,
    gscPosition: null,
    editorLocked: true,
    worldEntity: null,
  };

  interface Row {
    id: string;
    normalized: string;
    volume: number | null;
    tier: null;
    editorLocked: boolean;
    target: string;
    intent: string;
    worldEntityId: string | null;
    excludeReason: string | null;
  }

  function service(opts: { coreSize?: number; existing?: Row[]; keyword?: object } = {}) {
    const tx = {
      seoCore: {
        upsert: jest.fn().mockResolvedValue({ id: 'core-1' }),
        update: jest.fn().mockResolvedValue({}),
      },
      seoKeyword: {
        count: jest.fn().mockResolvedValue(opts.coreSize ?? 0),
        create: jest.fn().mockResolvedValue({ ...KEYWORD_ROW }),
        findMany: jest.fn().mockResolvedValue(opts.existing ?? []),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const prisma = {
      bookVersion: { findUnique: jest.fn().mockResolvedValue(version) },
      seoCore: { findUnique: jest.fn().mockResolvedValue(null) },
      seoKeyword: {
        findUnique: jest.fn().mockResolvedValue(opts.keyword ?? null),
        update: jest.fn().mockResolvedValue({ ...KEYWORD_ROW }),
      },
      $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    return { svc: new SeoCoreService(prisma as unknown as PrismaService), tx, prisma };
  }

  const row = (id: string, normalized: string, over: Partial<Row> = {}): Row => ({
    id,
    normalized,
    volume: null,
    tier: null,
    editorLocked: false,
    target: 'main_description',
    intent: 'find',
    worldEntityId: null,
    excludeReason: null,
    ...over,
  });

  it('refuses a manual keyword once the core is full', async () => {
    const { svc, tx } = service({ coreSize: SEO_CORE_MAX_KEYWORDS });
    await expect(svc.add('v1', { phrase: 'обломов диван', target: 'main_faq' })).rejects.toThrow(
      ConflictException,
    );
    expect(tx.seoKeyword.create).not.toHaveBeenCalled();
  });

  it('adds below the limit once, locked and with the intent of the chosen section', async () => {
    const { svc, tx } = service({ coreSize: SEO_CORE_MAX_KEYWORDS - 1 });
    await svc.add('v1', { phrase: '  обломов   диван ', target: 'main_faq' });
    expect(tx.seoKeyword.create).toHaveBeenCalledTimes(1);
    expect(tx.seoKeyword.create.mock.calls[0][0]).toMatchObject({
      data: {
        coreId: 'core-1',
        phrase: 'обломов диван',
        normalized: 'обломов диван',
        origin: 'manual',
        intent: 'question',
        target: 'main_faq',
        editorLocked: true,
      },
    });
  });

  it('seed: hero templates only for characters, fresh rows capped by the core limit', async () => {
    const { svc, tx } = service();
    await svc.seed('v1');
    const phrases = (
      tx.seoKeyword.createMany.mock.calls[0][0] as { data: { normalized: string }[] }
    ).data.map((d) => d.normalized);
    expect(phrases).toContain('андрей штольц характеристика');
    expect(phrases.some((p) => p.startsWith('обломовка '))).toBe(false);
    // герой, чьё имя не форма (readerNameForms его отбросил), в шаблоны {n} не идёт
    expect(phrases.some((p) => p.startsWith('ия '))).toBe(false);
    // альтернативное название идёт в те же шаблоны, что и основное (не-строки в поле пропускаются)
    expect(phrases).toContain('сон обломова отзывы');
    expect(phrases).toContain('сон обломова иван гончаров');

    const full = service({
      existing: Array.from({ length: SEO_CORE_MAX_KEYWORDS - 2 }, (_, i) =>
        row(`r${i}`, `фраза ${i}`, { editorLocked: true, target: 'main_faq' }),
      ),
    });
    await full.svc.seed('v1');
    expect(
      (full.tx.seoKeyword.createMany.mock.calls[0][0] as { data: unknown[] }).data,
    ).toHaveLength(2);
  });

  it('seed: re-places only unlocked rows, guarded by editorLocked: false', async () => {
    const { svc, tx } = service({
      existing: [
        row('a', 'обломов краткое содержание'),
        row('b', 'обломов цитаты', { editorLocked: true }),
      ],
    });
    await svc.seed('v1');
    const calls = tx.seoKeyword.updateMany.mock.calls.map(
      (c) => c[0] as { where: unknown; data: unknown },
    );
    expect(calls).toEqual([
      {
        where: { id: { in: ['a'] }, editorLocked: false },
        data: expect.objectContaining({ target: 'summary', intent: 'plot' }) as unknown,
      },
    ]);
  });

  it('seed and bulk run in a transaction with the SEO_CORE_TX timeouts', async () => {
    const { svc, prisma } = service();
    await svc.seed('v1');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // второй аргумент мок не объявляет, но jest пишет все переданные
    expect((prisma.$transaction.mock.calls[0] as unknown[])[1]).toEqual({
      timeout: 30_000,
      maxWait: 10_000,
    });
  });

  it('update: re-excluding an excluded row keeps its machine reason', async () => {
    const keyword = {
      normalized: 'обломов скачать торрент',
      target: 'excluded',
      excludeReason: 'piracy',
      core: { bookVersionId: 'v1' },
    };
    const { svc, prisma } = service({ keyword });
    await svc.update('k1', { target: 'excluded' });
    expect(prisma.seoKeyword.update).toHaveBeenCalledTimes(1);
    expect(prisma.seoKeyword.update.mock.calls[0][0]).toMatchObject({
      data: { target: 'excluded', excludeReason: 'piracy', editorLocked: true },
    });

    const explicit = service({ keyword });
    await explicit.svc.update('k1', { target: 'excluded', excludeReason: 'дубль' });
    expect(explicit.prisma.seoKeyword.update.mock.calls[0][0]).toMatchObject({
      data: { excludeReason: 'дубль' },
    });
  });

  it('update: a row deleted between read and write answers 404, not 500', async () => {
    const keyword = {
      normalized: 'обломов',
      target: 'main_meta',
      excludeReason: null,
      core: { bookVersionId: 'v1' },
    };
    const { svc, prisma } = service({ keyword });
    prisma.seoKeyword.update.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('gone', { code: 'P2025', clientVersion: 'x' }),
    );
    await expect(svc.update('k1', { target: 'main_faq' })).rejects.toThrow(NotFoundException);
  });

  it('bulk: upper-case ids match, excluded rows keep their reason', async () => {
    const id1 = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const id2 = '3f2504e0-4f89-41d3-9a0c-0305e82c3302';
    const { svc, tx } = service();
    tx.seoKeyword.findMany.mockResolvedValueOnce([
      { id: id1, normalized: 'обломов торрент', target: 'excluded' },
      { id: id2, normalized: 'обломов', target: 'main_meta' },
    ]);
    tx.seoKeyword.updateMany.mockResolvedValue({ count: 1 });
    const res = await svc.bulk('v1', { ids: [id1.toUpperCase(), id2], target: 'excluded' });
    expect(res).toEqual({ updated: 2 });
    expect(tx.seoKeyword.findMany.mock.calls[0][0]).toMatchObject({
      where: { id: { in: [id1, id2] } },
    });
    const calls = tx.seoKeyword.updateMany.mock.calls.map(
      (c) => c[0] as { where: { id: { in: string[] } }; data: Record<string, unknown> },
    );
    expect(calls).toHaveLength(2);
    const kept = calls.find((c) => c.where.id.in.includes(id1));
    const fresh = calls.find((c) => c.where.id.in.includes(id2));
    expect(kept?.data).not.toHaveProperty('excludeReason');
    expect(fresh?.data).toMatchObject({ excludeReason: 'editor', target: 'excluded' });
  });

  it('seed: locked main_meta rows take places of the five', async () => {
    const locked = Array.from({ length: 5 }, (_, i) =>
      row(`m${i}`, `обломов мета ${i}`, { editorLocked: true, target: 'main_meta' }),
    );
    const { svc, tx } = service({ existing: locked });
    await svc.seed('v1');
    const created = (
      tx.seoKeyword.createMany.mock.calls[0][0] as { data: { target: string }[] }
    ).data.map((d) => d.target);
    expect(created).not.toContain('main_meta');
    expect(created).toContain('main_description');
  });
});
