import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import type { SeoModelVerdict } from './seo-distribute';
import { SEO_CORE_MAX_KEYWORDS, SeoCoreService } from './seo-core.service';

/**
 * Ветки сервиса, до которых e2e не дотягивается объёмом (F09-1, круги ревью 1-2; F09-3): потолок
 * ядра при ручном добавлении и записи сборки, места пятёрки под закреплёнными строками, условие
 * `editorLocked: false` при перераскладке, шаблоны героя только у видимого `character`, замок ядра
 * первым шагом каждого писателя (L-019), ответ модели в записи сборки.
 */
describe('SeoCoreService (F09-1, F09-3)', () => {
  const entity = (id: string, type: string, name: string, isVisible = true) => ({
    id,
    type,
    key: id,
    name,
    aliases: null,
    aliasExclusions: null,
    isVisible,
  });
  const version = {
    language: 'ru',
    title: 'Обломов',
    alternativeTitles: ['Сон Обломова', 42],
    author: 'Иван Гончаров',
    type: 'text',
    firstPublishedYear: 1859,
    chapters: [{ id: 'c1' }],
    worldEntities: [
      entity('stolz', 'character', 'Андрей Штольц'),
      entity('oblomovka', 'place', 'Обломовка'),
      // имя короче WORLD_MIN_FORM_LETTERS: у readerNameForms его нет, правило 2 его не узнает
      entity('iya', 'character', 'Ия'),
      // скрытый герой (Q5): шаблонов нет, правило 2 даёт `world` с «нет страницы»
      entity('zakhar', 'character', 'Захар Трофимович', false),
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
    noPage: false,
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
    noPage: boolean;
  }

  function service(
    opts: { coreSize?: number; existing?: Row[]; keyword?: object; current?: object | null } = {},
  ) {
    const order: string[] = [];
    const read = <T>(value: T) => {
      order.push('read');
      return Promise.resolve(value);
    };
    const tx = {
      $queryRaw: jest.fn(() => {
        order.push('lock');
        return Promise.resolve([]);
      }),
      bookWorldEntity: {
        // Видимые сущности под замком ядра — все видимые из версии ниже.
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 'stolz' }, { id: 'oblomovka' }, { id: 'iya' }]),
      },
      seoCore: {
        upsert: jest.fn().mockResolvedValue({ id: 'core-1' }),
        update: jest.fn().mockResolvedValue({}),
      },
      seoKeyword: {
        count: jest.fn(() => read(opts.coreSize ?? 0)),
        create: jest.fn().mockResolvedValue({ ...KEYWORD_ROW }),
        findMany: jest.fn(() => read<unknown[]>(opts.existing ?? [])),
        findUnique: jest.fn(() => read(opts.current === undefined ? opts.keyword : opts.current)),
        update: jest.fn().mockResolvedValue({ ...KEYWORD_ROW }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        createMany: jest.fn((args: { data: unknown[] }) =>
          Promise.resolve({ count: args.data.length }),
        ),
      },
    };
    const prisma = {
      bookVersion: { findUnique: jest.fn().mockResolvedValue(version) },
      seoCore: { findUnique: jest.fn().mockResolvedValue(null) },
      seoKeyword: { findUnique: jest.fn().mockResolvedValue(opts.keyword ?? null) },
      $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    return { svc: new SeoCoreService(prisma as unknown as PrismaService), tx, prisma, order };
  }

  /** Сборка без модели: затравка шаблонами и одна фраза правила 8 — ответ модели по `normalized`. */
  async function build(
    svc: SeoCoreService,
    model: Partial<Record<string, SeoModelVerdict>> = {},
  ): Promise<void> {
    const input = await svc.buildInput('v1');
    const phrases = [
      ...input.templates,
      { phrase: 'обломов экранизация', normalized: 'обломов экранизация' },
    ];
    await svc.writeBuild(
      'v1',
      phrases.map((t) => ({
        ...t,
        origin: 'template' as const,
        tier: null,
        model: model[t.normalized] ?? null,
      })),
      new Prisma.Decimal('0.0123'),
    );
  }

  const verdict = (over: Partial<SeoModelVerdict>): SeoModelVerdict => ({
    excludeReason: null,
    target: 'analysis',
    intent: 'meaning',
    worldEntityId: null,
    noPage: false,
    ...over,
  });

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
    noPage: false,
    ...over,
  });

  const createdRows = (tx: ReturnType<typeof service>['tx']) =>
    (
      tx.seoKeyword.createMany.mock.calls[0][0] as {
        data: Array<{ normalized: string; target: string } & Record<string, unknown>>;
      }
    ).data;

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

  it('build: hero templates only for visible characters, fresh rows capped by the core limit', async () => {
    const { svc, tx } = service();
    await build(svc);
    const phrases = createdRows(tx).map((d) => d.normalized);
    expect(phrases).toContain('андрей штольц характеристика');
    expect(phrases.some((p) => p.startsWith('обломовка '))).toBe(false);
    // герой, чьё имя не форма (readerNameForms его отбросил), в шаблоны {n} не идёт
    expect(phrases.some((p) => p.startsWith('ия '))).toBe(false);
    // скрытый герой — страницы нет (Q5): шаблонов по нему нет
    expect(phrases.some((p) => p.startsWith('захар '))).toBe(false);
    // альтернативное название идёт в те же шаблоны, что и основное (не-строки в поле пропускаются)
    expect(phrases).toContain('сон обломова отзывы');
    expect(phrases).toContain('сон обломова иван гончаров');

    const full = service({
      existing: Array.from({ length: SEO_CORE_MAX_KEYWORDS - 2 }, (_, i) =>
        row(`r${i}`, `фраза ${i}`, { editorLocked: true, target: 'main_faq' }),
      ),
    });
    await build(full.svc);
    expect(createdRows(full.tx)).toHaveLength(2);
  });

  it('build: re-places only unlocked rows, guarded by editorLocked: false', async () => {
    const { svc, tx } = service({
      existing: [
        row('a', 'обломов краткое содержание'),
        row('b', 'обломов цитаты', { editorLocked: true }),
      ],
    });
    await build(svc);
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

  // L-019 (решение `F09 | F09-3` Q10): каждый писатель ядра — в транзакции SEO_CORE_TX, замок ядра —
  // первым шагом, до чтения потолка, закреплённых строк или самой строки.
  it.each([
    ['writeBuild', (svc: SeoCoreService) => build(svc)],
    [
      'add',
      (svc: SeoCoreService) => svc.add('v1', { phrase: 'обломов диван', target: 'main_faq' }),
    ],
    ['update', (svc: SeoCoreService) => svc.update('k1', { target: 'main_faq' })],
    ['bulk', (svc: SeoCoreService) => svc.bulk('v1', { ids: [], target: 'main_faq' })],
  ] as const)('%s: one SEO_CORE_TX transaction, the core lock before any read', async (_, call) => {
    const keyword = {
      normalized: 'обломов',
      target: 'main_meta',
      excludeReason: null,
      core: { bookVersionId: 'v1' },
    };
    const { svc, prisma, tx, order } = service({ keyword });
    await call(svc);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // второй аргумент мок не объявляет, но jest пишет все переданные
    expect((prisma.$transaction.mock.calls[0] as unknown[])[1]).toEqual({
      timeout: 30_000,
      maxWait: 10_000,
    });
    expect(tx.seoCore.upsert).toHaveBeenCalledTimes(1);
    expect(order[0]).toBe('lock');
    const sql = (tx.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray])[0].join('?');
    expect(sql).toContain('FOR UPDATE');
  });

  it('build: the model verdict places a rule 8 row, never a rule 1-7 one; the core gets its cost', async () => {
    const { svc, tx } = service();
    await build(svc, {
      // правило 8 («название + другое слово»): раздел модели
      'обломов экранизация': verdict({ target: 'world', intent: 'character', noPage: true }),
      // правило 4 (пересказ): модель раздел не меняет
      'обломов краткое содержание': verdict({ target: 'analysis' }),
    });
    const created = createdRows(tx);
    expect(created.find((d) => d.normalized === 'обломов экранизация')).toMatchObject({
      target: 'world',
      noPage: true,
    });
    expect(created.find((d) => d.normalized === 'обломов краткое содержание')).toMatchObject({
      target: 'summary',
    });
    expect(tx.seoCore.update).toHaveBeenCalledWith({
      where: { id: 'core-1' },
      data: {
        builtAt: expect.any(Date) as unknown,
        volumeSource: 'estimate',
        lastCostUsd: new Prisma.Decimal('0.0123'),
      },
    });
  });

  it('build: a phrase about a hidden character goes to world with no page (rule 2, Q5)', async () => {
    const { svc, tx } = service();
    const phrase = 'захар трофимович характеристика';
    await svc.writeBuild(
      'v1',
      [{ phrase, normalized: phrase, origin: 'llm', tier: null, model: null }],
      new Prisma.Decimal(0),
    );
    expect(createdRows(tx)[0]).toMatchObject({
      target: 'world',
      worldEntityId: null,
      noPage: true,
      intent: 'character',
    });
  });

  // Ревью F09-3 (books-data, books-correctness): сущность из ответа модели удалили или скрыли за
  // время хода — под замком ядра строка уходит в `world` с «нет страницы», а не падает на P2003.
  it('build: an entity gone or hidden since the classification goes to world with no page', async () => {
    const { svc, tx } = service();
    tx.bookWorldEntity.findMany.mockResolvedValue([{ id: 'oblomovka' }]);
    await build(svc, {
      'обломов экранизация': verdict({
        target: 'world_entity',
        intent: 'character',
        worldEntityId: 'stolz',
      }),
    });
    expect(createdRows(tx).find((d) => d.normalized === 'обломов экранизация')).toMatchObject({
      target: 'world',
      worldEntityId: null,
      noPage: true,
    });
    // правило 2 по форме имени тоже не привязывает к сущности, которой уже нет
    expect(
      createdRows(tx).find((d) => d.normalized === 'андрей штольц характеристика'),
    ).toMatchObject({ target: 'world', worldEntityId: null, noPage: true });
  });

  // Решение `F09 | F09-3 круг 3` (books-tests): отметка шага хода — в той же транзакции, что запись
  // ядра: `onWritten` получает её `tx` после записи, с числом записанного; его отказ — отказ записи.
  it('build: onWritten runs once inside the same transaction, after the core write', async () => {
    const { svc, tx, prisma } = service();
    const seen: unknown[] = [];
    const onWritten = jest.fn((t: unknown, n: number) => {
      seen.push(t, n, tx.seoCore.update.mock.calls.length);
      return Promise.resolve();
    });
    const written = await svc.writeBuild(
      'v1',
      [
        {
          phrase: 'обломов экранизация',
          normalized: 'обломов экранизация',
          origin: 'llm',
          tier: null,
          model: null,
        },
      ],
      new Prisma.Decimal(0),
      { onWritten },
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(onWritten).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([tx, written, 1]);

    const failing = service();
    await expect(
      failing.svc.writeBuild('v1', [], new Prisma.Decimal(0), {
        onWritten: () => Promise.reject(new Error('mark failed')),
      }),
    ).rejects.toThrow('mark failed');
  });

  // Ревью F09-3 (books-data): ход отменили между проверкой и записью — ядро не трогается.
  it('build: a run that no longer owns the write leaves the core untouched', async () => {
    const { svc, tx } = service();
    const input = await svc.buildInput('v1');
    const written = await svc.writeBuild(
      'v1',
      input.templates.map((t) => ({ ...t, origin: 'template' as const, tier: null, model: null })),
      new Prisma.Decimal(0),
      { owns: () => Promise.resolve(false) },
    );
    expect(written).toBeNull();
    expect(tx.seoCore.upsert).not.toHaveBeenCalled();
    expect(tx.seoKeyword.createMany).not.toHaveBeenCalled();
    expect(tx.seoKeyword.updateMany).not.toHaveBeenCalled();
    expect(tx.seoCore.update).not.toHaveBeenCalled();
  });

  // Ревью F09-3 круг 1: итог хода — число записанных строк, а не всех строк сборки; строка, которую
  // модель не размечала (пиратская), сохраняет группу частоты прошлой сборки.
  it('build: counts only written rows; an unclassified row keeps its stored tier', async () => {
    const { svc, tx } = service({
      existing: [
        row('a', 'обломов краткое содержание', { target: 'summary', intent: 'plot' }),
        row('b', 'обломов скачать', {
          target: 'excluded',
          intent: 'offtopic',
          excludeReason: 'piracy',
          tier: 'mid' as never,
        }),
      ],
    });
    const written = await svc.writeBuild(
      'v1',
      [
        {
          phrase: 'обломов краткое содержание',
          normalized: 'обломов краткое содержание',
          origin: 'template',
          tier: null,
          model: null,
        },
        {
          phrase: 'обломов скачать',
          normalized: 'обломов скачать',
          origin: 'template',
          tier: null,
          model: null,
        },
        {
          phrase: 'обломов экранизация',
          normalized: 'обломов экранизация',
          origin: 'llm',
          tier: 'low',
          model: null,
        },
      ],
      new Prisma.Decimal(0),
    );
    // одна новая строка; «краткое содержание» на месте, пиратская держит tier mid — не перезаписаны
    expect(written).toBe(1);
    expect(tx.seoKeyword.updateMany).not.toHaveBeenCalled();
  });

  // Ревью F09-3 круг 1 (tech-lead): строка world_entity с удалённой сущностью (SetNull) читается
  // как world и с пометкой «нет страницы» (Q5).
  it('get: an orphan world_entity row reads as world with no page', async () => {
    const { svc, prisma } = service();
    prisma.bookVersion.findUnique.mockResolvedValue({ ...version, id: 'v1' });
    prisma.seoCore.findUnique.mockResolvedValue({
      builtAt: null,
      volumeSource: null,
      lastCostUsd: null,
      gscSyncedAt: null,
      keywords: [{ ...KEYWORD_ROW, target: 'world_entity', worldEntity: null }],
    });
    const core = await svc.get('v1');
    const world = core.sections.find((x) => x.target === 'world');
    expect(world?.keywords[0]).toMatchObject({ target: 'world', entity: null, noPage: true });
  });

  it('update: re-excluding an excluded row keeps its machine reason', async () => {
    const keyword = {
      normalized: 'обломов скачать торрент',
      target: 'excluded',
      excludeReason: 'piracy',
      core: { bookVersionId: 'v1' },
    };
    const { svc, tx } = service({ keyword });
    await svc.update('k1', { target: 'excluded' });
    expect(tx.seoKeyword.update).toHaveBeenCalledTimes(1);
    expect(tx.seoKeyword.update.mock.calls[0][0]).toMatchObject({
      data: { target: 'excluded', excludeReason: 'piracy', editorLocked: true },
    });

    const explicit = service({ keyword });
    await explicit.svc.update('k1', { target: 'excluded', excludeReason: 'дубль' });
    expect(explicit.tx.seoKeyword.update.mock.calls[0][0]).toMatchObject({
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
    const { svc, tx } = service({ keyword, current: null });
    await expect(svc.update('k1', { target: 'main_faq' })).rejects.toThrow(NotFoundException);
    expect(tx.seoKeyword.update).not.toHaveBeenCalled();
  });

  it('bulk: upper-case ids match, excluded rows keep their reason', async () => {
    const id1 = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const id2 = '3f2504e0-4f89-41d3-9a0c-0305e82c3302';
    const { svc, tx } = service({
      existing: [
        row(id1, 'обломов торрент', { target: 'excluded' }),
        row(id2, 'обломов', { target: 'main_meta' }),
      ],
    });
    tx.seoKeyword.updateMany.mockResolvedValue({ count: 1 });
    const res = await svc.bulk('v1', { ids: [id1.toUpperCase(), id2], target: 'excluded' });
    expect(res).toEqual({ updated: 2 });
    expect(tx.seoKeyword.findMany.mock.calls[0]).toMatchObject([
      { where: { id: { in: [id1, id2] } } },
    ]);
    const calls = tx.seoKeyword.updateMany.mock.calls.map(
      (c) => c[0] as { where: { id: { in: string[] } }; data: Record<string, unknown> },
    );
    expect(calls).toHaveLength(2);
    const kept = calls.find((c) => c.where.id.in.includes(id1));
    const fresh = calls.find((c) => c.where.id.in.includes(id2));
    expect(kept?.data).not.toHaveProperty('excludeReason');
    expect(fresh?.data).toMatchObject({ excludeReason: 'editor', target: 'excluded' });
  });

  it('build: locked main_meta rows take places of the five', async () => {
    const locked = Array.from({ length: 5 }, (_, i) =>
      row(`m${i}`, `обломов мета ${i}`, { editorLocked: true, target: 'main_meta' }),
    );
    const { svc, tx } = service({ existing: locked });
    await build(svc);
    const created = createdRows(tx).map((d) => d.target);
    expect(created).not.toContain('main_meta');
    expect(created).toContain('main_description');
  });
});
