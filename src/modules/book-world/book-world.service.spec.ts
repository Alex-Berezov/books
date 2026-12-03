import { createHash } from 'crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { ModeratorRolesService } from '../../common/roles/moderator-roles.service';
import type { PrismaService } from '../../prisma/prisma.service';
import { BookWorldService, WORLD_QUOTE_CHAPTERS_BATCH } from './book-world.service';
import { WorldGeoPass, type WorldGeoService } from './world-geo.service';
import type { WorldMapService } from './world-map.service';
import type { SeoUsageService } from '../seo-core/seo-usage.service';
import { geoFingerprint } from './world-geo';
import { BOOK_WORLD_LIMITS } from './dto/book-world-blocks.dto';
import type { UpdateBookWorldDto, UpdateBookWorldEntityDto } from './dto/update-book-world.dto';

/**
 * F08-1: ветки проверки импорта (`plan`) на подменённой базе. Полный путь с базой —
 * `test/book-world.e2e-spec.ts`; здесь только то, что e2e различает дорого: порции глав и правка
 * главы между проверкой до транзакции и записью под замком.
 */
type Row = Record<string, unknown>;

const savedRow = (key: string, over: Row = {}): Row => ({
  key,
  type: 'character',
  name: 'Saved',
  role: 'main',
  short: null,
  aliases: null,
  blocks: null,
  sources: null,
  mentions: null,
  hasCore: false,
  isIndexable: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  isListed: false,
  isVisible: true,
  readAt: null,
  autoTextAt: null,
  firstPublishedAt: null,
  coreMissing: [],
  ...over,
});

const md5 = (text: string) => createHash('md5').update(text).digest('hex');

function setup(opts: { saved?: Row[]; chapters?: Record<number, string> } = {}) {
  const saved = opts.saved ?? [];
  const chapters: Record<number, string> = { ...(opts.chapters ?? {}) };
  const chapterFindMany = jest.fn((args: { where: { number: { in: number[] } } }) =>
    Promise.resolve(args.where.number.in.filter((n) => n in chapters).map((n) => ({ number: n }))),
  );
  /**
   * Сырые запросы: тексты глав с отпечатком, отпечатки под замком, замки; подсчёт присутствия
   * (F08-2) — порция глав по номеру после `after` (`ORDER BY ... LIMIT`).
   */
  const queryRaw = jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?');
    if (!sql.includes('md5')) return Promise.resolve([]);
    if (sql.includes('ORDER BY')) {
      const [, after, limit] = values as [string, number, number];
      return Promise.resolve(
        Object.keys(chapters)
          .map(Number)
          .sort((a, b) => a - b)
          .filter((n) => n > after)
          .slice(0, limit)
          .map((n) => ({ number: n, content: chapters[n], digest: md5(chapters[n]) })),
      );
    }
    const numbers = (values.find(Array.isArray) as number[]).filter((n) => n in chapters);
    const withContent = sql.includes('"content",');
    return Promise.resolve(
      numbers.map((n) => ({
        number: n,
        digest: md5(chapters[n]),
        ...(withContent ? { content: chapters[n] } : {}),
      })),
    );
  });
  /** Чтения текста глав сверкой цитат (`checkChapters`), без подсчёта присутствия. */
  const textCalls = () =>
    queryRaw.mock.calls.filter(([strings]) => {
      const sql = strings.join('?');
      return sql.includes('"content",') && !sql.includes('ORDER BY');
    });
  const countCalls = () =>
    queryRaw.mock.calls.filter(([strings]) => strings.join('?').includes('ORDER BY'));
  let between: () => void = () => {};
  const prisma = {
    bookVersion: {
      findUnique: jest.fn().mockResolvedValue({ language: 'en', status: 'published' }),
      // Кластер hreflang ответа записи (F08-3a, `world-alternates.ts`): соседей нет.
      findMany: jest.fn().mockResolvedValue([]),
    },
    seo: { findMany: jest.fn().mockResolvedValue([]) },
    bookAnalysis: { findUnique: jest.fn().mockResolvedValue(null) },
    bookWorldEntity: {
      // `key.in` — строки тела; `key.notIn` — соседи-герои вне подсчёта (F08-2); без `key` — ключи версии.
      findMany: jest.fn((args: { where: { key?: { in?: string[]; notIn?: string[] } } }) => {
        const key = args.where.key;
        if (key?.in) return Promise.resolve(saved.filter((r) => key.in!.includes(r.key as string)));
        if (key?.notIn) {
          return Promise.resolve(
            saved
              .filter((r) => r.type === 'character' && !key.notIn!.includes(r.key as string))
              .map((r) => ({ key: r.key, mentions: r.mentions })),
          );
        }
        return Promise.resolve(saved.map((r) => ({ key: r.key })));
      }),
      findFirst: jest.fn().mockResolvedValue(null),
      // Сверка записи сущности (`select.updatedAt`) и перечитывание точки после проверки (F08-12a).
      findUnique: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(saved.length),
      create: jest.fn((args: { data: Row }) => Promise.resolve(savedRow('x', args.data))),
      update: jest.fn((args: { data: Row }) => Promise.resolve(savedRow('x', args.data))),
      delete: jest.fn().mockResolvedValue({}),
    },
    chapter: { findMany: chapterFindMany },
    $queryRaw: queryRaw,
    $executeRaw: jest.fn().mockResolvedValue(1),
    // Между проверкой до транзакции и транзакцией — `between` (правка главы чужим писателем).
    $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) => {
      between();
      return fn(prisma);
    }),
  };
  const geo = { refresh: jest.fn().mockResolvedValue(0) };
  const worldMap = { buildBookMap: jest.fn(), buildPlaceMap: jest.fn() };
  const seoUsage = {
    refresh: jest.fn<Promise<void>, [string, string, string[]?]>().mockResolvedValue(undefined),
    refreshQuietly: jest
      .fn<Promise<void>, [string, string, string[]?]>()
      .mockResolvedValue(undefined),
  };
  const service = new BookWorldService(
    prisma as unknown as PrismaService,
    { isModerator: jest.fn() } as unknown as ModeratorRolesService,
    geo as unknown as WorldGeoService,
    // Запись тайлы OSM не берёт (`F08-12d`): карта в ответе записи всегда null.
    worldMap as unknown as WorldMapService,
    seoUsage as unknown as SeoUsageService,
  );
  const save = (entities: Row[], dryRun = true) =>
    service.saveVersion(
      'v1',
      { language: 'en', entities } as unknown as UpdateBookWorldDto,
      dryRun,
    );
  const messages = async (entities: Row[], dryRun = true) => {
    try {
      await save(entities, dryRun);
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException);
      return (e as BadRequestException).getResponse() as { message: string[] };
    }
    throw new Error('expected 400');
  };
  const onTransaction = (fn: () => void) => {
    between = fn;
  };
  return {
    prisma,
    chapters,
    textCalls,
    countCalls,
    save,
    messages,
    onTransaction,
    geo,
    worldMap,
    seoUsage,
    service,
  };
}

const hero = (key: string, over: Row = {}): Row => ({
  key,
  type: 'character',
  name: 'Hero',
  ...over,
});

describe('BookWorldService.plan (F08-1)', () => {
  it('неизвестная ссылка — 400 с путём сущности тела', async () => {
    const { messages } = setup();
    const res = await messages([hero('a', { relations: [{ to: 'ghost', label: 'x' }] })]);
    expect(res.message).toEqual([
      'entities.0.relations.0.to: unknown entity or character key "ghost"',
    ]);
  });

  it('глава не из версии — 400 с путём; текст главы не читается', async () => {
    const { messages, textCalls } = setup({ chapters: { 1: '<p>A</p>' } });
    const res = await messages([hero('a', { scenes: [{ chapter: 7, title: 't', text: 's' }] })]);
    expect(res.message).toEqual(['entities.0.scenes.0.chapter: chapter 7 is not in this version']);
    expect(textCalls()).toEqual([]);
  });

  it(`предел ${BOOK_WORLD_LIMITS.entities} сущностей на слитом наборе версии`, async () => {
    const saved = Array.from({ length: BOOK_WORLD_LIMITS.entities }, (_, i) => savedRow(`s${i}`));
    const { messages, save } = setup({ saved });
    const res = await messages([hero('extra')]);
    expect(res.message).toEqual([
      `entities: the version would hold ${BOOK_WORLD_LIMITS.entities + 1} entities, at most ${BOOK_WORLD_LIMITS.entities}`,
    ]);
    // Правка уже сохранённой сущности предел не трогает.
    await expect(save([hero('s0')])).resolves.toMatchObject({ world: null });
  });

  it('имя: у сохранённой сущности очистка — «cannot be cleared», у новой — «required»', async () => {
    const { messages } = setup({ saved: [savedRow('a')] });
    const res = await messages([
      { key: 'a', type: 'character', name: null },
      { key: 'b', type: 'character' },
    ]);
    expect(res.message).toEqual([
      'entities.0.name: name cannot be cleared',
      'entities.1.name: name is required for a new entity',
    ]);
  });

  it(`тексты глав для цитат читаются порциями по ${WORLD_QUOTE_CHAPTERS_BATCH}`, async () => {
    const count = WORLD_QUOTE_CHAPTERS_BATCH * 2 + 1;
    const chapters = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [i + 1, `<p>Line ${i + 1}.</p>`]),
    );
    const entities = Array.from({ length: Math.ceil(count / BOOK_WORLD_LIMITS.quotes) }, (_, e) =>
      hero(`h${e}`, {
        quotes: Array.from({ length: BOOK_WORLD_LIMITS.quotes }, (_, j) => e * 12 + j + 1)
          .filter((n) => n <= count)
          .map((n) => ({ text: `Line ${n}.`, chapter: n, interpretation: 'i' })),
      }),
    );
    const { save, textCalls } = setup({ chapters });
    await save(entities);
    expect(
      textCalls().map((call) => (call.slice(1).find(Array.isArray) as number[]).length),
    ).toEqual([WORLD_QUOTE_CHAPTERS_BATCH, WORLD_QUOTE_CHAPTERS_BATCH, 1]);
  });

  const quoted = () =>
    hero('a', { quotes: [{ text: 'He lay on the sofa.', chapter: 1, interpretation: 'i' }] });

  it('глава изменена между проверкой и записью — под замком цитата сверяется заново: 400 с путём', async () => {
    const { messages, onTransaction, chapters, prisma } = setup({
      chapters: { 1: '<p>He lay on the sofa.</p>' },
    });
    onTransaction(() => {
      chapters[1] = '<p>He stood up.</p>';
    });
    const res = await messages([quoted()], false);
    expect(res.message).toEqual([
      'entities.0.quotes.0.text: the quote is not found verbatim in chapter 1',
    ]);
    expect(prisma.bookWorldEntity.create).not.toHaveBeenCalled();
  });

  it('глава удалена между проверкой и записью — 400 с путём', async () => {
    const { messages, onTransaction, chapters } = setup({
      chapters: { 1: '<p>He lay on the sofa.</p>' },
    });
    onTransaction(() => {
      delete chapters[1];
    });
    const res = await messages([quoted()], false);
    expect(res.message).toEqual(['entities.0.quotes.0.chapter: chapter 1 is not in this version']);
  });

  it('глава не менялась — текст под замком не перечитывается, запись идёт', async () => {
    const { save, textCalls, prisma } = setup({ chapters: { 1: '<p>He lay on the sofa.</p>' } });
    await save([quoted()], false);
    expect(textCalls()).toHaveLength(1);
    expect(prisma.bookWorldEntity.create).toHaveBeenCalledTimes(1);
  });
});

describe('BookWorldService: запись сущности и присутствие (F08-2, решения арбитра R2, R4)', () => {
  const dirtyVersions = (prisma: ReturnType<typeof setup>['prisma']): unknown[] =>
    (prisma.$executeRaw.mock.calls as unknown[][])
      .filter(([strings]) => (strings as string[]).join('?').includes('"WorldMentionsPending"'))
      .map(([, id]) => id);

  it('новая сущность: присутствие в записи не считается и не пишется; версия встаёт в очередь', async () => {
    const { save, prisma, countCalls } = setup({
      chapters: { 1: '<p>Hero came.</p>', 2: '<p>Hero left.</p>' },
    });
    await save([hero('a', { aliasExclusions: ['Herald'] })], false);
    const data = prisma.bookWorldEntity.create.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('mentions');
    expect(data).not.toHaveProperty('mentionsAt');
    expect(data).not.toHaveProperty('mentionChapters');
    expect(data.aliasExclusions).toEqual(['Herald']);
    expect(data.coreMissing).toContain('mentions');
    expect(countCalls()).toEqual([]);
    expect(dirtyVersions(prisma)).toEqual(['v1']);
  });

  it('герои и пара одним телом: герои записываются раньше пар, пара в теле первой (F08-8c Q3)', async () => {
    const { save, prisma } = setup({ chapters: { 1: '<p>Hero came.</p>' } });
    prisma.bookAnalysis.findUnique.mockResolvedValue({
      characters: [{ key: 'a', relations: [{ to: 'b' }] }],
    });
    await save([{ key: 'a--b', type: 'pair', name: 'A and B' }, hero('b'), hero('a')], false);
    const written = prisma.bookWorldEntity.create.mock.calls.map(
      ([args]: [{ data: Row }]) => `${String(args.data.type)}:${String(args.data.key)}`,
    );
    // Герои в порядке тела, пара — после обоих (её isListed читает уже записанных героев).
    expect(written).toEqual(['character:b', 'character:a', 'pair:a--b']);
  });

  it('точки мест проверяются после записи и только у мест тела (F08-12a, Q2); dryRun — без проверки', async () => {
    const { save, geo, worldMap } = setup({ chapters: { 1: '<p>Hero came.</p>' } });
    const place = { key: 'town', type: 'place', name: 'Town', kind: 'real', wikidataId: 'Q1' };
    await save([hero('a'), place]);
    expect(geo.refresh).not.toHaveBeenCalled();
    const saved = await save([hero('a'), place], false);
    expect(geo.refresh).toHaveBeenCalledTimes(1);
    expect(geo.refresh).toHaveBeenCalledWith('v1', 'en', ['town']);
    // Запись тайлы OSM не берёт (F08-12d, Р3): карта ответа записи - null без вызова карты.
    expect(saved.world?.map).toBeNull();
    expect(worldMap.buildBookMap).not.toHaveBeenCalled();
    expect(worldMap.buildPlaceMap).not.toHaveBeenCalled();
  });

  // F09-5 (`tech.md` §6): ручное сохранение пересчитывает отметку `usage` ключей после коммита
  // записи; запись хода мира (`within`) ведёт учёт сама; dryRun и отказ - без пересчёта.
  describe('отметка покрытия SEO после ручного сохранения (F09-5)', () => {
    const body = {
      language: 'en',
      type: 'character',
      name: 'Hero',
    } as unknown as UpdateBookWorldEntityDto;

    it('сохранение сущности - refresh по её ключу, после записи', async () => {
      const ctx = setup({ chapters: { 1: '<p>Hero.</p>' } });
      await ctx.service.saveEntity('v1', 'a', body, false);
      expect(ctx.seoUsage.refreshQuietly).toHaveBeenCalledWith('v1', 'world_entity', ['a']);
      expect(ctx.seoUsage.refreshQuietly).toHaveBeenCalledTimes(1);
      expect(ctx.prisma.bookWorldEntity.create.mock.invocationCallOrder[0]).toBeLessThan(
        ctx.seoUsage.refreshQuietly.mock.invocationCallOrder[0],
      );
    });

    it('импорт версии - refresh только записанных импортом сущностей, после записи', async () => {
      const ctx = setup({
        chapters: { 1: '<p>Hero came.</p>' },
        saved: [savedRow('c', { firstPublishedAt: new Date() })],
      });
      await ctx.save([hero('a'), hero('b')], false);
      // Ключи импорта одной транзакцией; сущность версии вне тела (`c`) не пересчитывается.
      expect(ctx.seoUsage.refreshQuietly).toHaveBeenCalledWith('v1', 'world_entity', ['a', 'b']);
      expect(ctx.seoUsage.refreshQuietly).toHaveBeenCalledTimes(1);
      expect(ctx.prisma.bookWorldEntity.create.mock.invocationCallOrder[1]).toBeLessThan(
        ctx.seoUsage.refreshQuietly.mock.invocationCallOrder[0],
      );
    });

    it('dryRun, отказ проверки и запись хода мира (within) - без пересчёта', async () => {
      const ctx = setup({ chapters: { 1: '<p>Hero.</p>' } });
      await ctx.service.saveEntity('v1', 'a', body, true);
      await ctx.save([hero('a')]);
      await ctx.messages([hero('a', { relations: [{ to: 'ghost', label: 'x' }] })], false);
      await ctx.service.saveEntity('v1', 'a', body, false, {}, () => Promise.resolve());
      expect(ctx.seoUsage.refreshQuietly).not.toHaveBeenCalled();
    });

    it('удаление сущности - refresh раздела без ключей после удаления: строки удалённой теряют usage', async () => {
      const ctx = setup({ chapters: { 1: '<p>Hero.</p>' } });
      ctx.prisma.bookWorldEntity.findUnique.mockResolvedValue({
        isListed: false,
        firstPublishedAt: null,
      });
      await ctx.service.remove('v1', 'a');
      expect(ctx.prisma.bookWorldEntity.delete).toHaveBeenCalledTimes(1);
      expect(ctx.seoUsage.refreshQuietly).toHaveBeenCalledWith('v1', 'world_entity');
      expect(ctx.seoUsage.refreshQuietly).toHaveBeenCalledTimes(1);
      expect(ctx.seoUsage.refreshQuietly.mock.calls[0]).toHaveLength(2);
      expect(ctx.prisma.bookWorldEntity.delete.mock.invocationCallOrder[0]).toBeLessThan(
        ctx.seoUsage.refreshQuietly.mock.invocationCallOrder[0],
      );
    });

    it('отказ удаления (была на сайте) - без пересчёта', async () => {
      const ctx = setup({ chapters: { 1: '<p>Hero.</p>' } });
      ctx.prisma.bookWorldEntity.findUnique.mockResolvedValue({
        isListed: false,
        firstPublishedAt: new Date(),
      });
      await expect(ctx.service.remove('v1', 'a')).rejects.toBeInstanceOf(ConflictException);
      expect(ctx.prisma.bookWorldEntity.delete).not.toHaveBeenCalled();
      expect(ctx.seoUsage.refreshQuietly).not.toHaveBeenCalled();
    });

    it('учёт - общей обёрткой refreshQuietly (сбой в лог - её дело), а не голым refresh', async () => {
      const ctx = setup({ chapters: { 1: '<p>Hero.</p>' } });
      ctx.seoUsage.refresh.mockRejectedValue(new Error('db down'));
      await expect(ctx.service.saveEntity('v1', 'a', body, false)).resolves.toMatchObject({
        entity: { key: 'a' },
      });
      await ctx.save([hero('a')], false);
      expect(ctx.seoUsage.refresh).not.toHaveBeenCalled();
      expect(ctx.seoUsage.refreshQuietly).toHaveBeenCalledTimes(2);
    });
  });

  describe('ответ записи места после проверки точки (F08-12a, ревью круга 2-3)', () => {
    const STORED_GEO = {
      wikidataId: 'Q1',
      checkedFor: geoFingerprint({ wikidataId: 'Q1', language: 'en', names: ['Town'] }),
      language: 'en',
      checkedAt: 't',
      point: { lat: 1, lng: 2 },
      reason: null,
    };
    const placeBody = {
      language: 'en',
      type: 'place',
      name: 'Town',
      kind: 'real',
      wikidataId: 'Q1',
    } as unknown as UpdateBookWorldEntityDto;
    const run = async (sameUpdatedAt: boolean) => {
      const ctx = setup({ chapters: { 1: '<p>Town.</p>' } });
      ctx.geo.refresh.mockResolvedValue(1);
      ctx.prisma.bookWorldEntity.findUnique.mockImplementation(
        async (args: { select: Record<string, boolean> }) => {
          if (!args.select.geo) return null;
          const created = (await ctx.prisma.bookWorldEntity.create.mock.results[0].value) as Row;
          const at = created.updatedAt as Date;
          return {
            geo: STORED_GEO,
            updatedAt: sameUpdatedAt ? at : new Date(at.getTime() + 1000),
          };
        },
      );
      const res = await ctx.service.saveEntity('v1', 'town', placeBody, false);
      return { res, ctx };
    };

    // F08-12b (Q3/R2): проход хода мира доходит до проверки точки тем же объектом.
    it('проход хода мира (WorldGeoPass) передаётся в проверку точки как есть', async () => {
      const ctx = setup({ chapters: { 1: '<p>Town.</p>' } });
      const pass = new WorldGeoPass();
      await ctx.service.saveEntity('v1', 'town', placeBody, false, {}, undefined, pass);
      expect(ctx.geo.refresh).toHaveBeenCalledTimes(1);
      expect(ctx.geo.refresh.mock.calls[0][3]).toBe(pass);
    });

    it('строку после записи никто не правил — в ответ берётся записанная точка', async () => {
      const { res, ctx } = await run(true);
      expect(ctx.geo.refresh).toHaveBeenCalledTimes(1);
      expect(ctx.geo.refresh).toHaveBeenCalledWith('v1', 'en', ['town'], null);
      // Перечитывается только колонка точки этой строки этой версии — один раз.
      const geoReads = (
        ctx.prisma.bookWorldEntity.findUnique.mock.calls as [{ select: Record<string, boolean> }][]
      ).filter(([args]) => args.select.geo);
      expect(geoReads).toHaveLength(1);
      expect(ctx.prisma.bookWorldEntity.findUnique).toHaveBeenCalledWith({
        where: { bookVersionId_key: { bookVersionId: 'v1', key: 'town' } },
        select: { geo: true, updatedAt: true },
      });
      expect(res.entity?.point).toEqual({
        lat: 1,
        lng: 2,
        sourceUrl: 'https://www.wikidata.org/wiki/Q1',
      });
      expect(res.entity?.editor?.geo).toMatchObject({ wikidataId: 'Q1', reason: null });
    });

    it('проверка ничего не записала — строка не перечитывается', async () => {
      const ctx = setup({ chapters: { 1: '<p>Town.</p>' } });
      await ctx.service.saveEntity('v1', 'town', placeBody, false);
      expect(ctx.geo.refresh).toHaveBeenCalledTimes(1);
      const geoReads = (
        ctx.prisma.bookWorldEntity.findUnique.mock.calls as [{ select: Record<string, boolean> }][]
      ).filter(([args]) => args.select.geo);
      expect(geoReads).toEqual([]);
    });

    it('проверка сняла точку (geo null) — в ответе точки нет, причина unavailable', async () => {
      const ctx = setup({ chapters: { 1: '<p>Town.</p>' } });
      ctx.geo.refresh.mockResolvedValue(1);
      ctx.prisma.bookWorldEntity.findUnique.mockImplementation(
        async (args: { select: Record<string, boolean> }) => {
          if (!args.select.geo) return null;
          const created = (await ctx.prisma.bookWorldEntity.create.mock.results[0].value) as Row;
          return { geo: null, updatedAt: created.updatedAt };
        },
      );
      const res = await ctx.service.saveEntity('v1', 'town', placeBody, false);
      expect(res.entity?.point).toBeNull();
      expect(res.entity?.editor?.geo).toEqual({
        wikidataId: 'Q1',
        checkedAt: null,
        reason: 'unavailable',
      });
    });

    it('строку успели править — ответ из своей записи, чужое содержимое не берётся', async () => {
      const { res } = await run(false);
      const created = res.entity!;
      // Ответ — своя запись: её имя и номер, без точки чужой версии строки.
      expect(created).toMatchObject({ key: 'town', name: 'Town', wikidataId: 'Q1', kind: 'real' });
      expect(created.point).toBeNull();
      expect(created.editor?.geo).toMatchObject({ reason: 'unavailable', checkedAt: null });
    });
  });

  it('dryRun ничего не ставит в очередь и глав для присутствия не читает', async () => {
    const { save, prisma, countCalls } = setup({ chapters: { 1: '<p>Hero came.</p>' } });
    await save([hero('a')]);
    expect(dirtyVersions(prisma)).toEqual([]);
    expect(countCalls()).toEqual([]);
  });

  it('смена форм имени у посчитанной сущности: прежнее присутствие остаётся до пересчёта', async () => {
    const mentions = { chapters: [1], first: 1, stale: [] };
    const { save, prisma } = setup({
      saved: [savedRow('a', { name: 'Hope', mentions, mentionChapters: 1 })],
      chapters: { 1: '<p>Hope is a word.</p>' },
    });
    await save([{ key: 'a', type: 'character', aliases: ['Hopey'] }], false);
    const data = prisma.bookWorldEntity.update.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('mentions');
    expect(data.coreMissing).not.toContain('mentions');
    expect(dirtyVersions(prisma)).toEqual(['v1']);
  });

  it('правка только исключений — не текст модели: autoTextAt не ставится, очередь ставится (Q4, R4)', async () => {
    const { save, prisma } = setup({
      saved: [savedRow('a', { name: 'Hope', mentions: { chapters: [1], first: 1 } })],
      chapters: { 1: '<p>Hope is a word.</p>' },
    });
    await save([{ key: 'a', type: 'character', aliasExclusions: ['hope'] }], false);
    const data = prisma.bookWorldEntity.update.mock.calls[0][0].data;
    expect(data.aliasExclusions).toEqual(['hope']);
    expect(data).not.toHaveProperty('autoTextAt');
    expect(dirtyVersions(prisma)).toEqual(['v1']);
  });

  it('правка цитаты пишет сущность, но очередь не ставит (R4, S2)', async () => {
    const { save, prisma } = setup({
      saved: [savedRow('a', { name: 'Hope', mentions: { chapters: [1], first: 1, stale: [] } })],
      chapters: { 1: '<p>Hope is a word.</p>' },
    });
    await save(
      [
        {
          key: 'a',
          type: 'character',
          quotes: [{ text: 'Hope is a word.', chapter: 1, interpretation: 'i' }],
        },
      ],
      false,
    );
    expect(prisma.bookWorldEntity.update).toHaveBeenCalledTimes(1);
    expect(dirtyVersions(prisma)).toEqual([]);
  });

  it('перестановка форм имени пишет сущность, но очередь не ставит: формы сравниваются без порядка (S7)', async () => {
    const { save, prisma } = setup({
      saved: [
        savedRow('a', {
          name: 'Hope',
          aliases: ['Hopey', 'Hopeful'],
          mentions: { chapters: [1], first: 1, stale: [] },
        }),
      ],
      chapters: { 1: '<p>Hope is a word.</p>' },
    });
    await save([{ key: 'a', type: 'character', aliases: ['Hopeful', 'Hopey'] }], false);
    expect(prisma.bookWorldEntity.update).toHaveBeenCalledTimes(1);
    expect(dirtyVersions(prisma)).toEqual([]);
  });

  it('исключение формы, которой среди форм нет, пишется без очереди (S7)', async () => {
    const { save, prisma } = setup({
      saved: [savedRow('a', { name: 'Hope', mentions: { chapters: [1], first: 1, stale: [] } })],
      chapters: { 1: '<p>Hope is a word.</p>' },
    });
    await save([{ key: 'a', type: 'character', aliasExclusions: ['Nobody'] }], false);
    expect(prisma.bookWorldEntity.update.mock.calls[0][0].data.aliasExclusions).toEqual(['Nobody']);
    expect(dirtyVersions(prisma)).toEqual([]);
  });

  describe('исключённые главы у формы (F08-8a, решение арбитра `F08 | F08-8a`)', () => {
    const counted = (over: Row = {}) =>
      savedRow('a', {
        name: 'Hope',
        mentions: { chapters: [1], first: 1, stale: [] },
        coreMissing: ['short', 'character', 'arc', 'quotes', 'scenes'],
        ...over,
      });

    it('правка исключённых глав пишется слитой и ставит очередь; autoTextAt не ставится', async () => {
      const { save, prisma } = setup({ saved: [counted()], chapters: { 1: '<p>Hope.</p>' } });
      await save(
        [
          {
            key: 'a',
            type: 'character',
            aliasChapterExclusions: [
              { form: ' Hope ', chapters: [3, 1] },
              { form: 'HOPE', chapters: [1, 2] },
            ],
          },
        ],
        false,
      );
      expect(prisma.bookWorldEntity.update).toHaveBeenCalledTimes(1);
      const data = prisma.bookWorldEntity.update.mock.calls[0][0].data;
      expect(data.aliasChapterExclusions).toEqual([{ form: 'Hope', chapters: [1, 2, 3] }]);
      expect(data).not.toHaveProperty('autoTextAt');
      expect(dirtyVersions(prisma)).toEqual(['v1']);
    });

    it('очистка исключённых глав пишет null и ставит очередь', async () => {
      const { save, prisma } = setup({
        saved: [counted({ aliasChapterExclusions: [{ form: 'Hope', chapters: [1] }] })],
        chapters: { 1: '<p>Hope.</p>' },
      });
      await save([{ key: 'a', type: 'character', aliasChapterExclusions: [] }], false);
      expect(prisma.bookWorldEntity.update.mock.calls[0][0].data.aliasChapterExclusions).toBe(
        Prisma.DbNull,
      );
      expect(dirtyVersions(prisma)).toEqual(['v1']);
    });

    it('те же главы в другом порядке и регистре формы — пишется, но очередь не ставится (S7)', async () => {
      const { save, prisma } = setup({
        saved: [counted({ aliasChapterExclusions: [{ form: 'Hope', chapters: [1, 2] }] })],
        chapters: { 1: '<p>Hope.</p>' },
      });
      await save(
        [
          {
            key: 'a',
            type: 'character',
            aliasChapterExclusions: [{ form: 'hope', chapters: [2, 1] }],
          },
        ],
        false,
      );
      expect(prisma.bookWorldEntity.update).toHaveBeenCalledTimes(1);
      expect(dirtyVersions(prisma)).toEqual([]);
    });

    it('запись о форме, которой среди форм нет, сохраняется без очереди (п.3)', async () => {
      const { save, prisma } = setup({ saved: [counted()], chapters: { 1: '<p>Hope.</p>' } });
      await save(
        [
          {
            key: 'a',
            type: 'character',
            aliasChapterExclusions: [{ form: 'Nobody', chapters: [9] }],
          },
        ],
        false,
      );
      expect(prisma.bookWorldEntity.update.mock.calls[0][0].data.aliasChapterExclusions).toEqual([
        { form: 'Nobody', chapters: [9] },
      ]);
      expect(dirtyVersions(prisma)).toEqual([]);
    });

    it('поле не пришло — сохранённые исключения остаются, записи и очереди нет', async () => {
      const { save, prisma } = setup({
        saved: [counted({ aliasChapterExclusions: [{ form: 'Hope', chapters: [1] }] })],
        chapters: { 1: '<p>Hope.</p>' },
      });
      await save([{ key: 'a', type: 'character' }], false);
      expect(prisma.bookWorldEntity.update).not.toHaveBeenCalled();
      expect(dirtyVersions(prisma)).toEqual([]);
    });
  });

  it('повторный импорт без изменений: записи нет и очереди нет (R4)', async () => {
    const { save, prisma } = setup({
      saved: [
        savedRow('a', {
          name: 'Hero',
          type: 'character',
          coreMissing: ['short', 'character', 'arc', 'quotes', 'scenes', 'mentions'],
        }),
      ],
    });
    await save([{ key: 'a', type: 'character' }], false);
    expect(prisma.bookWorldEntity.update).not.toHaveBeenCalled();
    expect(dirtyVersions(prisma)).toEqual([]);
  });
});
