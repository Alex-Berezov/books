import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import type { SeoModelVerdict } from './seo-distribute';
import type { SeoProvidersConfig } from './providers/seo-providers.config';
import { SEO_CORE_MAX_KEYWORDS } from './seo-core.limits';
import { SEO_CORE_TX } from './seo-core.lock';
import { writeGscColumns } from './seo-core.rows';
import { SeoCoreService, type SeoBuildMeasure } from './seo-core.service';
import type { SeoUsageService } from './seo-usage.service';

/** Сборка без замеров: оценка модели, ни частоты, ни GSC. */
const NO_MEASURE: SeoBuildMeasure = { volumes: null, volumeSource: 'estimate', gsc: null };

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
    slug: null,
    book: { slug: 'oblomov' },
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
    usage: null,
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
    origin?: string;
  }

  function service(
    opts: {
      coreSize?: number;
      existing?: Row[];
      gscSyncedAt?: Date;
      volumeCheckedAt?: Date | null;
      keyword?: object;
      current?: object | null;
      entity?: { id: string; isVisible: boolean } | null;
      providers?: { volume: 'dataforseo' | 'estimate'; gsc: boolean };
    } = {},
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
      $executeRaw: jest.fn().mockResolvedValue(0),
      bookWorldEntity: {
        // Видимые сущности под замком ядра — все видимые из версии ниже.
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 'stolz' }, { id: 'oblomovka' }, { id: 'iya' }]),
      },
      seoCore: {
        upsert: jest.fn().mockResolvedValue({ id: 'core-1' }),
        update: jest.fn().mockResolvedValue({}),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ gscSyncedAt: opts.gscSyncedAt ?? null }),
      },
      seoKeyword: {
        count: jest.fn(() => read(opts.coreSize ?? 0)),
        create: jest.fn().mockResolvedValue({ ...KEYWORD_ROW }),
        findMany: jest.fn(() => read<unknown[]>(opts.existing ?? [])),
        findUnique: jest.fn(() => read(opts.current === undefined ? opts.keyword : opts.current)),
        update: jest.fn().mockResolvedValue({ ...KEYWORD_ROW }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        // записанные строки приходят с id и без частоты: частоту, дату и группу пишет `writeMeasures`,
        // GSC новой строки — во вставке (решение арбитра `T238`, A)
        createManyAndReturn: jest.fn((args: { data: Array<{ normalized: string }> }) =>
          Promise.resolve(
            args.data.map((d) => ({
              id: `new-${d.normalized}`,
              normalized: d.normalized,
              volume: null,
              editorLocked: false,
            })),
          ),
        ),
      },
    };
    const prisma = {
      bookVersion: { findUnique: jest.fn().mockResolvedValue(version) },
      seoCore: { findUnique: jest.fn().mockResolvedValue(null) },
      seoKeyword: {
        findUnique: jest.fn().mockResolvedValue(opts.keyword ?? null),
        aggregate: jest
          .fn()
          .mockResolvedValue({ _max: { volumeCheckedAt: opts.volumeCheckedAt ?? null } }),
        // запись мимо транзакции: откат её не вернул бы (B09)
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      bookWorldEntity: { findUnique: jest.fn().mockResolvedValue(opts.entity ?? null) },
      // `commit` — транзакция вернулась: пересчёт `usage` идёт после коммита, не внутри (S8)
      $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => {
        const result = await fn(tx);
        events.push('commit');
        return result;
      }),
    };
    const events: string[] = [];
    const usage = {
      refreshAllQuietly: jest.fn(() => {
        events.push('refreshAll');
        return Promise.resolve();
      }),
    };
    const providers = {
      state: jest.fn(() => opts.providers ?? { volume: 'estimate', gsc: false }),
    };
    return {
      svc: new SeoCoreService(
        prisma as unknown as PrismaService,
        providers as unknown as SeoProvidersConfig,
        usage as unknown as SeoUsageService,
      ),
      tx,
      prisma,
      order,
      usage,
      events,
      providers,
    };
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
      {},
      NO_MEASURE,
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
      tx.seoKeyword.createManyAndReturn.mock.calls[0][0] as {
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

  // F09-4 (решения `F09 | F09-4` Q4, Q5, Q7, Q9): частота провайдера — всем строкам ядра, включая
  // закреплённые; группа измеренных — по рангу, 0 — low и правило 6; подсказка GSC — строке правила 8.
  it('build with a measure: volumes for every row, ranked tiers, GSC hint, provider cost and gscSyncedAt', async () => {
    const { svc, tx } = service({
      existing: [
        row('a', 'обломов и ольга', { tier: 'high' as never }),
        row('b', 'обломов цитаты', { editorLocked: true, target: 'analysis' }),
      ],
    });
    await svc.writeBuild(
      'v1',
      [
        {
          phrase: 'обломов экранизация',
          normalized: 'обломов экранизация',
          origin: 'gsc',
          tier: 'low',
          model: null,
        },
      ],
      new Prisma.Decimal('0.02'),
      { providerCostUsd: () => Promise.resolve(new Prisma.Decimal('0.1')) },
      {
        volumes: new Map<string, number | null>([
          ['обломов и ольга', 0],
          ['обломов цитаты', 500],
          ['обломов экранизация', 100],
        ]),
        gsc: [
          {
            phrase: 'обломов экранизация',
            normalized: 'обломов экранизация',
            impressions: 7,
            clicks: 1,
            position: 4.25,
            hint: { target: 'summary', worldEntityId: null },
          },
        ],
        volumeSource: 'dataforseo',
      },
    );
    // частота и GSC — одной записью на колонку, закреплённая строка тоже (product.md §3)
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    const volumeCall = tx.$executeRaw.mock.calls[0] as unknown[];
    // R1 (решение `F09 | F09-4 круг 1`): группа измеренной строки пишется и закреплённой — по рангу
    // во всём ядре (500 из [0, 500, 100] — high, 0 — low)
    // новая строка идёт тем же путём, по id записанной строки (T238): 100 из [0, 500, 100] — high по рангу
    expect(volumeCall.slice(2)).toEqual([
      ['a', 'b', 'new-обломов экранизация'],
      [0, 500, 100],
      ['low', 'high', 'high'],
      [true, true, true],
      [false, false, false],
    ]);
    const volumeSql = (volumeCall[0] as TemplateStringsArray).join('?');
    expect(volumeSql).toContain('ELSE COALESCE(v.tier::"SeoVolumeTier", k."tier") END');
    const gscCall = tx.$executeRaw.mock.calls[1] as unknown[];
    // GSC — только прежним строкам; новой строке — во вставке (решение арбитра `T238`, A)
    expect(gscCall.slice(1)).toEqual([
      ['a', 'b'],
      [null, null],
      [null, null],
      [null, null],
    ]);
    // незакреплённая строка с измеренным 0 — low и FAQ по правилу 6; закреплённая не перекладывается
    expect(tx.seoKeyword.updateMany.mock.calls.map((c) => c[0] as unknown)).toEqual([
      {
        where: { id: { in: ['a'] }, editorLocked: false },
        data: expect.objectContaining({ target: 'main_faq', tier: 'low' }) as unknown,
      },
    ]);
    // новая строка: измеренная частота главнее оценки модели (high по рангу), раздел — подсказка GSC
    expect(createdRows(tx)).toEqual([
      expect.objectContaining({
        normalized: 'обломов экранизация',
        origin: 'gsc',
        tier: 'low',
        target: 'summary',
        gscImpressions: 7,
        gscClicks: 1,
        gscPosition: new Prisma.Decimal('4.25'),
      }),
    ]);
    // частота новой строки в её запись не входит: её пишет `writeMeasures` (выше — `high` по рангу
    // поверх оценки модели `low` во вставке)
    for (const key of ['volume', 'volumeCheckedAt']) {
      expect(createdRows(tx)[0]).not.toHaveProperty(key);
    }
    expect(tx.seoCore.update).toHaveBeenCalledTimes(1);
    expect(tx.seoCore.update).toHaveBeenCalledWith({
      where: { id: 'core-1' },
      data: {
        builtAt: expect.any(Date) as unknown,
        volumeSource: 'dataforseo',
        lastCostUsd: new Prisma.Decimal('0.12'),
        gscSyncedAt: expect.any(Date) as unknown,
      },
    });
  });

  // V1 (решение `F09 | F09-4 круг 2`): строка, которую в этой сборке не спрашивали (потолок, длинная
  // фраза), держит прежние число и дату; группа — по рангу с её прежним числом.
  it('build: a row not asked this time keeps its volume and check date; a fresh one gets none', async () => {
    const { svc, tx } = service({
      existing: [
        row('a', 'обломов и ольга', { volume: 300 }),
        row('b', 'обломов цитаты', { editorLocked: true, target: 'analysis' }),
      ],
    });
    await svc.writeBuild(
      'v1',
      [
        {
          phrase: 'обломов экранизация',
          normalized: 'обломов экранизация',
          origin: 'llm',
          tier: 'mid',
          model: null,
        },
      ],
      new Prisma.Decimal('0'),
      { providerCostUsd: () => Promise.resolve(new Prisma.Decimal('0.075')) },
      {
        volumes: new Map([['обломов цитаты', 500]]),
        volumeSource: 'dataforseo',
        gsc: null,
      },
    );
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const call = tx.$executeRaw.mock.calls[0] as unknown[];
    // прежнее число 300 в ранге, спрошена только «цитаты»
    // новая строка не спрошена: числа и даты не получает, группа — оценка модели (COALESCE)
    expect(call.slice(2)).toEqual([
      ['a', 'b', 'new-обломов экранизация'],
      [300, 500, null],
      ['high', 'high', null],
      [false, true, false],
      [false, false, false],
    ]);
    expect((call[0] as TemplateStringsArray).join('?')).toContain(
      '"volumeCheckedAt" = CASE WHEN v.asked THEN ? ELSE k."volumeCheckedAt" END',
    );
    const [created] = createdRows(tx);
    expect(created).toMatchObject({ normalized: 'обломов экранизация', tier: 'mid' });
    expect(created).not.toHaveProperty('volume');
    expect(created).not.toHaveProperty('volumeCheckedAt');
  });

  // Ревью круг 4: закреплённая строка спрошена, числа нет — группа прежнего числа снимается.
  it('build: a pinned row asked again without a number loses the tier of its old number', async () => {
    const { svc, tx } = service({
      existing: [
        row('b', 'обломов цитаты', { editorLocked: true, target: 'analysis', volume: 5000 }),
      ],
    });
    await svc.writeBuild(
      'v1',
      [],
      new Prisma.Decimal('0'),
      { providerCostUsd: () => Promise.resolve(new Prisma.Decimal('0.075')) },
      {
        volumes: new Map([['обломов цитаты', null]]),
        volumeSource: null,
        gsc: null,
      },
    );
    const call = tx.$executeRaw.mock.calls[0] as unknown[];
    expect(call.slice(2)).toEqual([['b'], [null], [null], [true], [true]]);
    expect((call[0] as TemplateStringsArray).join('?')).toContain(
      '"tier" = CASE WHEN v.clear THEN NULL ELSE',
    );
  });

  // F09-8 (решение `F09 | F09-8` Q4): граница 90 дней, замеров не было — мерить можно.
  it.each([
    [null, false],
    [91, false],
    [89, true],
  ])('isVolumeRecent: last measure %s days ago - %s', async (days, expected) => {
    const volumeCheckedAt =
      days === null ? null : new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const { svc, prisma } = service({ volumeCheckedAt });
    await expect(svc.isVolumeRecent('v1')).resolves.toBe(expected);
    expect(prisma.seoKeyword.aggregate).toHaveBeenCalledTimes(1);
    expect(prisma.seoKeyword.aggregate).toHaveBeenCalledWith({
      where: { core: { bookVersionId: 'v1' } },
      _max: { volumeCheckedAt: true },
    });
  });

  // F09-8 (решение `F09 | F09-8` R3): ход после паузы не пишет старый ответ GSC поверх еженедельного.
  it.each([
    ['newer core', new Date('2026-12-07T00:00:00Z'), false],
    ['older core', new Date('2026-11-01T00:00:00Z'), true],
    ['same time', new Date('2026-11-20T00:00:00Z'), true],
  ])('build with a GSC answer of 2026-11-20, %s: written %s', async (_, gscSyncedAt, isWritten) => {
    const gscAt = new Date('2026-11-20T00:00:00Z');
    const { svc, tx } = service({ existing: [row('a', 'обломов и ольга')], gscSyncedAt });
    const hit = {
      phrase: 'обломов сон',
      normalized: 'обломов сон',
      impressions: 7,
      clicks: 1,
      position: 4,
      hint: { target: 'summary' as const, worldEntityId: null },
    };
    await svc.writeBuild(
      'v1',
      [{ phrase: hit.phrase, normalized: hit.normalized, origin: 'gsc', tier: null, model: null }],
      new Prisma.Decimal(0),
      {},
      { volumes: null, volumeSource: null, gsc: [hit], gscAt },
    );
    expect(tx.seoCore.findUniqueOrThrow).toHaveBeenCalledTimes(1);
    expect(tx.seoCore.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: 'core-1' },
      select: { gscSyncedAt: true },
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(isWritten ? 1 : 0);
    const [created] = createdRows(tx);
    // Новая фраза входит и с устаревшим ответом, подсказка раздела остаётся.
    expect(created).toMatchObject({ normalized: 'обломов сон', target: 'summary' });
    // GSC новой строки — во вставке, `writeGscColumns` только по прежним (решение арбитра `T238`, A)
    expect('gscImpressions' in (created as object)).toBe(isWritten);
    const gscCall = tx.$executeRaw.mock.calls[0] as unknown[] | undefined;
    expect(gscCall?.slice(1, 2)).toEqual(isWritten ? [['a']] : undefined);
    const { data } = (tx.seoCore.update.mock.calls[0] as unknown as [{ data: object }])[0];
    expect((data as { gscSyncedAt?: Date }).gscSyncedAt).toEqual(isWritten ? gscAt : undefined);
  });

  // Ревью F09-8 круг 2: запрос, добавленный проходом GSC за время паузы хода, остаётся на месте.
  it.each([
    ['newer core', new Date('2026-12-07T00:00:00Z'), 'none', 0],
    ['older core', new Date('2026-11-01T00:00:00Z'), 'none', 1],
    ['newer core, the phrase is in the build', new Date('2026-12-07T00:00:00Z'), 'build', 1],
    ['newer core, the phrase is in its GSC answer', new Date('2026-12-07T00:00:00Z'), 'gsc', 1],
  ])('build with a GSC answer of 2026-11-20, %s: moved rows', async (_, at, known, moved) => {
    const phrase = 'курица на ужин';
    const hit = { phrase, normalized: phrase, impressions: 1, clicks: 0, position: 9, hint: null };
    const { svc, tx } = service({
      existing: [{ ...row('g', phrase, { target: 'world' }), origin: 'gsc' }],
      gscSyncedAt: at,
    });
    await svc.writeBuild(
      'v1',
      known === 'build'
        ? [{ phrase, normalized: phrase, origin: 'gsc', tier: null, model: null }]
        : [],
      new Prisma.Decimal(0),
      {},
      {
        volumes: null,
        volumeSource: null,
        gsc: known === 'gsc' ? [hit] : [],
        gscAt: new Date('2026-11-20T00:00:00Z'),
      },
    );
    expect(tx.seoKeyword.updateMany).toHaveBeenCalledTimes(moved);
  });

  // Решение `F09 | F09-8` R5: и новая строка с суммой без одной из стран - без даты замера.
  it.each([
    [true, null],
    [false, '2026-12-18T10:00:00.000Z'],
  ])('build: a new row measured with a failed region (%s)', async (hasFailedRegion, checkedAt) => {
    jest.useFakeTimers({
      now: new Date('2026-12-18T10:00:00Z'),
      doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'],
    });
    const { svc, tx } = service();
    const phrase = 'обломов экранизация';
    await svc.writeBuild(
      'v1',
      [{ phrase, normalized: phrase, origin: 'llm', tier: 'mid', model: null }],
      new Prisma.Decimal(0),
      {},
      {
        volumes: new Map([[phrase, 40]]),
        volumeSource: 'dataforseo',
        gsc: null,
        hasFailedRegion,
      },
    );
    jest.useRealTimers();
    expect(createdRows(tx)[0]).not.toHaveProperty('volume');
    const call = tx.$executeRaw.mock.calls[0] as unknown[];
    expect(call.slice(2)).toEqual([['new-обломов экранизация'], [40], ['high'], [true], [false]]);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const { values } = call[1] as { values: unknown[] };
    // дата замера - момент сборки в UTC; без одной из стран её нет (R5)
    expect(values).toEqual(checkedAt === null ? [] : [checkedAt]);
  });

  // T238: дубль, пропущенный `skipDuplicates`, в ответ записи не попадает: замеров не получает
  // и в число записанных не входит.
  it('build: a duplicate skipped by the insert gets no measure and is not counted', async () => {
    const { svc, tx } = service();
    tx.seoKeyword.createManyAndReturn.mockImplementationOnce(
      (args: { data: Array<{ normalized: string }> }) =>
        Promise.resolve(
          args.data
            .filter((d) => d.normalized === 'обломов сон')
            .map((d) => ({
              id: 'new-1',
              normalized: d.normalized,
              volume: null,
              editorLocked: false,
            })),
        ),
    );
    const rows = ['обломов сон', 'обломов дом'].map((phrase) => ({
      phrase,
      normalized: phrase,
      origin: 'llm' as const,
      tier: null,
      model: null,
    }));
    const written = await svc.writeBuild(
      'v1',
      rows,
      new Prisma.Decimal(0),
      {},
      {
        volumes: new Map([
          ['обломов сон', 10],
          ['обломов дом', 20],
        ]),
        volumeSource: 'dataforseo',
        gsc: null,
      },
    );
    expect(written).toBe(1);
    // вставка пропускает дубль и отдаёт поля, по которым пишет `writeMeasures`
    expect(tx.seoKeyword.createManyAndReturn).toHaveBeenCalledTimes(1);
    expect(tx.seoKeyword.createManyAndReturn.mock.calls[0][0]).toMatchObject({
      skipDuplicates: true,
      select: { id: true, normalized: true, volume: true, editorLocked: true },
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const call = tx.$executeRaw.mock.calls[0] as unknown[];
    expect(call.slice(2, 4)).toEqual([['new-1'], [10]]);
  });

  // Решение арбитра `T238` (A): GSC новой строки — во вставке; позицию округляет база по `Decimal`
  // (у `writeGscColumns` так же с `T244`).
  it('build: the GSC position of a new row goes into its insert as a Decimal', async () => {
    const { svc, tx } = service();
    const phrase = 'обломов сон';
    const hit = {
      phrase,
      normalized: phrase,
      impressions: 3,
      clicks: 0,
      position: 1.005,
      hint: null,
    };
    await svc.writeBuild(
      'v1',
      [{ phrase, normalized: phrase, origin: 'gsc', tier: null, model: null }],
      new Prisma.Decimal(0),
      {},
      { volumes: null, volumeSource: null, gsc: [hit] },
    );
    expect(createdRows(tx)[0]).toMatchObject({
      gscImpressions: 3,
      gscClicks: 0,
      gscPosition: new Prisma.Decimal(1.005),
    });
    // прежних строк нет — GSC-записи нет вовсе, новую строку она не перезаписывает
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  // `T244` (`LEGACY-520`): прежние строки получают позицию десятичной строкой, без `toFixed`.
  it('writeGscColumns passes the GSC position as a decimal string, null without a hit', async () => {
    const executeRaw = jest.fn().mockResolvedValue(2);
    const tx = { $executeRaw: executeRaw } as unknown as Prisma.TransactionClient;
    const hit = {
      phrase: 'a',
      normalized: 'a',
      impressions: 3,
      clicks: 1,
      position: 1.005,
      hint: null,
    };
    await writeGscColumns(
      tx,
      [
        { id: 'k1', normalized: 'a' },
        { id: 'k2', normalized: 'b' },
      ],
      new Map([['a', hit]]),
    );
    expect(executeRaw).toHaveBeenCalledTimes(1);
    expect((executeRaw.mock.calls[0] as unknown[]).slice(1)).toEqual([
      ['k1', 'k2'],
      [3, null],
      [1, null],
      ['1.005', null],
    ]);
  });

  it('isVolumeRecent of a run counts from its creation, not from now', async () => {
    const day = 24 * 60 * 60 * 1000;
    const { svc } = service({ volumeCheckedAt: new Date(Date.now() - 91 * day) });
    await expect(svc.isVolumeRecent('v1', new Date(Date.now() - 2 * day))).resolves.toBe(true);
  });

  it('build: no number this time keeps the previous volume source', async () => {
    const { svc, tx } = service({ existing: [row('a', 'обломов и ольга', { volume: 300 })] });
    await svc.writeBuild(
      'v1',
      [],
      new Prisma.Decimal('0'),
      { providerCostUsd: () => Promise.resolve(new Prisma.Decimal('0.3')) },
      {
        volumes: null,
        volumeSource: null,
        gsc: null,
      },
    );
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    const data = (tx.seoCore.update.mock.calls[0] as unknown as [{ data: object }])[0].data;
    expect(data).not.toHaveProperty('volumeSource');
    expect(data).toMatchObject({ lastCostUsd: new Prisma.Decimal('0.3') });
  });

  it('build with volumes only: GSC columns and gscSyncedAt are untouched', async () => {
    const { svc, tx } = service({ existing: [row('a', 'обломов и ольга')] });
    await svc.writeBuild(
      'v1',
      [],
      new Prisma.Decimal('0'),
      { providerCostUsd: () => Promise.resolve(new Prisma.Decimal('0.075')) },
      {
        volumes: new Map([['обломов и ольга', 40]]),
        gsc: null,
        volumeSource: 'dataforseo',
      },
    );
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    // подстрока в склеенном SQL, а не элемент массива (ревью круг 5)
    expect(
      ((tx.$executeRaw.mock.calls[0] as unknown[])[0] as TemplateStringsArray).join('?'),
    ).not.toContain('gsc');
    const data = (tx.seoCore.update.mock.calls[0] as unknown as [{ data: object }])[0].data;
    expect(data).toMatchObject({ volumeSource: 'dataforseo' });
    expect(data).not.toHaveProperty('gscSyncedAt');
  });

  it('build with GSC only: volumes and the volume source stay as they were', async () => {
    const { svc, tx } = service({ existing: [row('a', 'обломов и ольга', { volume: 300 })] });
    await svc.writeBuild(
      'v1',
      [],
      new Prisma.Decimal('0'),
      { providerCostUsd: () => Promise.resolve(new Prisma.Decimal(0)) },
      {
        volumes: null,
        gsc: [],
        volumeSource: 'estimate',
      },
    );
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(((tx.$executeRaw.mock.calls[0] as unknown[])[0] as string[]).join('?')).toContain(
      'gscImpressions',
    );
    expect(tx.seoCore.update).toHaveBeenCalledTimes(1);
    expect(tx.seoCore.update).toHaveBeenCalledWith({
      where: { id: 'core-1' },
      data: expect.objectContaining({
        volumeSource: 'estimate',
        gscSyncedAt: expect.any(Date) as unknown,
      }) as unknown,
    });
  });

  it('build without a measure writes no volume and no GSC column', async () => {
    const { svc, tx } = service({ existing: [row('a', 'обломов и ольга', { volume: 300 })] });
    await build(svc);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  // Хвост F09-1 (решение `F09 | F09-4 круг 1` R2): сущность удалили между проверкой и записью.
  it('add, update and bulk: an entity deleted before the write is 404, not 500 (P2003)', async () => {
    const fk = new Prisma.PrismaClientKnownRequestError('fk', {
      code: 'P2003',
      clientVersion: 'x',
    });
    const keyword = {
      normalized: 'штольц',
      target: 'world',
      excludeReason: null,
      core: { bookVersionId: 'v1' },
    };
    const added = service({ entity: { id: 'stolz', isVisible: true } });
    added.tx.seoKeyword.create.mockRejectedValueOnce(fk);
    await expect(
      added.svc.add('v1', { phrase: 'штольц', target: 'world_entity', entityKey: 'stolz' }),
    ).rejects.toThrow(NotFoundException);
    const updated = service({ keyword, entity: { id: 'stolz', isVisible: true } });
    updated.tx.seoKeyword.update.mockRejectedValueOnce(fk);
    await expect(
      updated.svc.update('k1', { target: 'world_entity', entityKey: 'stolz' }),
    ).rejects.toThrow(NotFoundException);
    // групповой перенос — тот же путь (ревью круг 6)
    const grouped = service({ entity: { id: 'stolz', isVisible: true } });
    grouped.tx.seoKeyword.findMany.mockResolvedValueOnce([
      { id: 'k1', normalized: 'штольц', target: 'world' },
    ]);
    grouped.tx.seoKeyword.updateMany.mockRejectedValueOnce(fk);
    await expect(
      grouped.svc.bulk('v1', { ids: ['k1'], target: 'world_entity', entityKey: 'stolz' }),
    ).rejects.toThrow(NotFoundException);
  });

  // Хвост F09-3 (R2): ручная привязка к скрытой сущности — как у сборки (`withLiveEntity`).
  it('a manual placement on a hidden entity goes to world with no page', async () => {
    const { svc, tx } = service({ entity: { id: 'zakhar', isVisible: false } });
    await svc.add('v1', { phrase: 'захар', target: 'world_entity', entityKey: 'zakhar' });
    expect(tx.seoKeyword.create).toHaveBeenCalledTimes(1);
    expect(tx.seoKeyword.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          target: 'world',
          worldEntityId: null,
          noPage: true,
          intent: 'character',
        }) as unknown,
      }),
    );
  });

  it('get: the providers state comes with the core, without keys', async () => {
    const { svc, providers } = service({ providers: { volume: 'dataforseo', gsc: true } });
    const core = await svc.get('v1');
    expect(core.providers).toEqual({ volume: 'dataforseo', gsc: true });
    // Состояние — для языка версии: у ru региона DataForSEO нет (`F09 | F09-9` 12.12.2026).
    expect(providers.state).toHaveBeenCalledTimes(1);
    expect(providers.state).toHaveBeenCalledWith('ru');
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
    // второй аргумент мок не объявляет, но jest пишет все переданные; общий объект замка ядра
    expect((prisma.$transaction.mock.calls[0] as unknown[])[1]).toBe(SEO_CORE_TX);
    expect(SEO_CORE_TX).toEqual({ timeout: 30_000, maxWait: 10_000 });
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
    expect(tx.seoCore.update).toHaveBeenCalledTimes(1);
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
      {},
      NO_MEASURE,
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
    // видимые сущности — одним запросом под замком: только упомянутые раскладкой, этой версии и
    // видимые (хвост F09-3: без `isVisible` или версии строка привязалась бы к скрытой или чужой)
    expect(tx.bookWorldEntity.findMany).toHaveBeenCalledTimes(1);
    expect(tx.bookWorldEntity.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['stolz'] }, bookVersionId: 'v1', isVisible: true },
      select: { id: true },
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
      NO_MEASURE,
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(onWritten).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([tx, written, 1]);

    const failing = service();
    await expect(
      failing.svc.writeBuild(
        'v1',
        [],
        new Prisma.Decimal(0),
        {
          onWritten: () => Promise.reject(new Error('mark failed')),
        },
        NO_MEASURE,
      ),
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
      NO_MEASURE,
    );
    expect(written).toBeNull();
    expect(tx.seoCore.upsert).not.toHaveBeenCalled();
    expect(tx.seoKeyword.createManyAndReturn).not.toHaveBeenCalled();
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
      {},
      NO_MEASURE,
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

  // F09-6 (решение `F09 | F09-5` Q8): отметка `usage` строки — в ответ ядра для колонки «Usage»;
  // Json не той формы наружу не идёт, а читается как «отметки нет».
  it('get: the usage mark of a row comes with the core, a malformed one as null', async () => {
    const { svc, prisma } = service();
    prisma.bookVersion.findUnique.mockResolvedValue({ ...version, id: 'v1' });
    const usage = { found: true, exact: 3, primary: true, checkedAt: '2026-12-04T10:00:00.000Z' };
    prisma.seoCore.findUnique.mockResolvedValue({
      builtAt: null,
      volumeSource: null,
      lastCostUsd: null,
      gscSyncedAt: null,
      keywords: [
        { ...KEYWORD_ROW, id: 'k1', target: 'summary', usage },
        { ...KEYWORD_ROW, id: 'k2', target: 'summary', usage: { found: 'yes', exact: 1 } },
        { ...KEYWORD_ROW, id: 'k3', target: 'summary', usage: null },
      ],
    });
    const core = await svc.get('v1');
    const rows = core.sections.find((x) => x.target === 'summary')?.keywords ?? [];
    expect(Object.fromEntries(rows.map((k) => [k.id, k.usage]))).toEqual({
      k1: usage,
      k2: null,
      k3: null,
    });
  });

  // Круг 5 (tests): вкладка - тот же порядок, что у промпта и `usage.primary` (`compareSeoRank`,
  // решение `F09 | F09-5 круг 3` E): частота, группа, фраза, id; порядок чтения базы не в счёт.
  it('get: rows of a section in rank order, not in the read order', async () => {
    const { svc, prisma } = service();
    prisma.bookVersion.findUnique.mockResolvedValue({ ...version, id: 'v1' });
    const at = (id: string, phrase: string, volume: number | null) => ({
      ...KEYWORD_ROW,
      id,
      phrase,
      normalized: phrase,
      volume,
      tier: null,
      target: 'summary',
    });
    prisma.seoCore.findUnique.mockResolvedValue({
      builtAt: null,
      volumeSource: null,
      lastCostUsd: null,
      gscSyncedAt: null,
      keywords: [
        at('k4', 'oblomov', null),
        at('k3', 'ёлка обломова', 10),
        at('k2', 'елка обломова', 10),
        at('k1', 'stolz', 50),
        at('k0', 'елка обломова', 10),
      ],
    });
    const core = await svc.get('v1');
    const summary = core.sections.find((x) => x.target === 'summary');
    expect(summary?.keywords.map((k) => k.id)).toEqual(['k1', 'k0', 'k2', 'k3', 'k4']);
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
    // фильтр версии (хвост F09-1, L-005): id чужой версии не найдутся — 404, а не перенос
    expect(tx.seoKeyword.findMany).toHaveBeenCalledTimes(1);
    expect(tx.seoKeyword.findMany.mock.calls[0]).toEqual([
      {
        where: { id: { in: [id1, id2] }, core: { bookVersionId: 'v1' } },
        select: { id: true, normalized: true, target: true },
        take: 500,
      },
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

  // Хвост F09-1 (B09): отказ посреди транзакции bulk — все записи шли через `tx` той же транзакции,
  // ошибка выходит из неё (Prisma откатывает всё), мимо транзакции не записано ничего.
  it('bulk: a failure mid-transaction rejects it, every write went through the transaction', async () => {
    const id1 = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const id2 = '3f2504e0-4f89-41d3-9a0c-0305e82c3302';
    const { svc, tx, prisma } = service({
      existing: [
        row(id1, 'обломов торрент', { target: 'excluded' }),
        row(id2, 'обломов', { target: 'main_meta' }),
      ],
    });
    tx.seoKeyword.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error('connection lost'));
    await expect(svc.bulk('v1', { ids: [id1, id2], target: 'excluded' })).rejects.toThrow(
      'connection lost',
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.seoKeyword.updateMany).toHaveBeenCalledTimes(2);
    expect(prisma.seoKeyword.updateMany).not.toHaveBeenCalled();
  });

  // Хвост F09-1 (§5): PATCH и bulk на world_entity — сущность этой версии, уход с world_entity
  // снимает привязку; сущность другой версии не находится — 404.
  describe('world_entity in PATCH and bulk', () => {
    const keyword = {
      normalized: 'андрей штольц',
      target: 'world',
      excludeReason: null,
      core: { bookVersionId: 'v1' },
    };
    const id1 = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

    it('update: onto a visible entity of the version, then away from it', async () => {
      const onto = service({ keyword, entity: { id: 'stolz', isVisible: true } });
      await onto.svc.update('k1', { target: 'world_entity', entityKey: 'stolz' });
      expect(onto.prisma.bookWorldEntity.findUnique).toHaveBeenCalledTimes(1);
      expect(onto.prisma.bookWorldEntity.findUnique).toHaveBeenCalledWith({
        where: { bookVersionId_key: { bookVersionId: 'v1', key: 'stolz' } },
        select: { id: true, isVisible: true },
      });
      expect(onto.tx.seoKeyword.update).toHaveBeenCalledTimes(1);
      expect(onto.tx.seoKeyword.update.mock.calls[0][0]).toMatchObject({
        where: { id: 'k1' },
        data: {
          target: 'world_entity',
          worldEntityId: 'stolz',
          noPage: false,
          excludeReason: null,
          intent: 'character',
          editorLocked: true,
        },
      });

      const away = service({ keyword: { ...keyword, target: 'world_entity' } });
      await away.svc.update('k1', { target: 'summary', entityKey: 'stolz' });
      expect(away.prisma.bookWorldEntity.findUnique).not.toHaveBeenCalled();
      expect(away.tx.seoKeyword.update.mock.calls[0][0]).toMatchObject({
        data: { target: 'summary', worldEntityId: null, noPage: false },
      });
    });

    it('bulk: onto an entity of the version, then away from it', async () => {
      const onto = service({
        existing: [row(id1, 'андрей штольц', { target: 'world' })],
        entity: { id: 'stolz', isVisible: true },
      });
      await onto.svc.bulk('v1', { ids: [id1], target: 'world_entity', entityKey: 'stolz' });
      expect(onto.tx.seoKeyword.updateMany).toHaveBeenCalledTimes(1);
      expect(onto.tx.seoKeyword.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [id1] } },
        data: {
          target: 'world_entity',
          worldEntityId: 'stolz',
          noPage: false,
          excludeReason: null,
          intent: 'character',
          editorLocked: true,
        },
      });

      const away = service({
        existing: [row(id1, 'андрей штольц', { target: 'world_entity', worldEntityId: 'stolz' })],
      });
      await away.svc.bulk('v1', { ids: [id1], target: 'world' });
      expect(away.tx.seoKeyword.updateMany).toHaveBeenCalledTimes(1);
      expect(away.tx.seoKeyword.updateMany.mock.calls[0][0]).toMatchObject({
        data: { target: 'world', worldEntityId: null, noPage: false },
      });
    });

    it.each([
      [
        'update',
        (svc: SeoCoreService) => svc.update('k1', { target: 'world_entity', entityKey: 'x' }),
      ],
      [
        'bulk',
        (svc: SeoCoreService) =>
          svc.bulk('v1', { ids: [id1], target: 'world_entity', entityKey: 'x' }),
      ],
    ] as const)('%s: an entity outside the version is 404, nothing is written', async (_, call) => {
      const { svc, tx } = service({ keyword, entity: null });
      await expect(call(svc)).rejects.toThrow(NotFoundException);
      expect(tx.seoKeyword.update).not.toHaveBeenCalled();
      expect(tx.seoKeyword.updateMany).not.toHaveBeenCalled();
    });

    it.each([
      ['update', (svc: SeoCoreService) => svc.update('k1', { target: 'world_entity' })],
      ['bulk', (svc: SeoCoreService) => svc.bulk('v1', { ids: [id1], target: 'world_entity' })],
    ] as const)('%s: world_entity without entityKey is 400', async (_, call) => {
      const { svc } = service({ keyword });
      await expect(call(svc)).rejects.toThrow('entityKey is required for world_entity');
    });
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

  // Хвост F09-3 (решение `F09 | F09-5 круг 1` S4): сборка читает все сущности версии — и скрытые:
  // скрытая нужна правилу 2 как «нет страницы» (Q5), фильтр по `isVisible` в запросе её потерял бы
  // и строка о скрытом герое ушла бы в раздел по остальным правилам.
  it('buildInput: reads every entity of the version, hidden too, in key order under the cap', async () => {
    const { svc, prisma } = service();
    const input = await svc.buildInput('v1');
    expect(prisma.bookVersion.findUnique).toHaveBeenCalledTimes(1);
    const arg = prisma.bookVersion.findUnique.mock.calls[0][0] as {
      where: unknown;
      select: { worldEntities: unknown };
    };
    expect(arg.where).toEqual({ id: 'v1' });
    expect(arg.select.worldEntities).toEqual({
      select: {
        id: true,
        type: true,
        key: true,
        name: true,
        aliases: true,
        aliasExclusions: true,
        isVisible: true,
      },
      orderBy: { key: 'asc' },
      take: 500,
    });
    expect(input.entities.map((e) => [e.key, e.visible])).toEqual([
      ['iya', true],
      ['oblomovka', true],
      ['stolz', true],
      ['zakhar', false],
    ]);
    // Порядок — `compareSeoKey` (тот же у подбора ключей мира), а не порядок ответа базы (`F09-9`, F6).
    expect(input.ctx.entities.map((e) => e.id)).toEqual(['iya', 'oblomovka', 'stolz']);
    expect((input.ctx.hiddenEntities ?? []).map((e) => e.id)).toEqual(['zakhar']);
  });

  // Решение `F09 | F09-5 круг 1` S8: строки сменили раздел или ранг — `usage` всех разделов
  // пересчитывается после коммита записи, своей транзакцией и без отказа ответа.
  describe('usage refresh after a committed write (S8)', () => {
    const keyword = {
      normalized: 'обломов',
      target: 'main_meta',
      excludeReason: null,
      core: { bookVersionId: 'v1' },
    };

    it('writeBuild: once after the commit', async () => {
      const { svc, usage, events } = service();
      await build(svc);
      expect(usage.refreshAllQuietly).toHaveBeenCalledTimes(1);
      expect(usage.refreshAllQuietly).toHaveBeenCalledWith('v1');
      expect(events).toEqual(['commit', 'refreshAll']);
    });

    it('writeBuild: a run that no longer owns the write refreshes nothing', async () => {
      const { svc, usage } = service();
      const written = await svc.writeBuild(
        'v1',
        [],
        new Prisma.Decimal(0),
        {
          owns: () => Promise.resolve(false),
        },
        NO_MEASURE,
      );
      expect(written).toBeNull();
      expect(usage.refreshAllQuietly).toHaveBeenCalledTimes(0);
    });

    it('add, update and bulk: once after the commit', async () => {
      const added = service();
      await added.svc.add('v1', { phrase: 'обломов диван', target: 'main_faq' });
      expect(added.usage.refreshAllQuietly).toHaveBeenCalledTimes(1);
      expect(added.usage.refreshAllQuietly).toHaveBeenCalledWith('v1');
      expect(added.events).toEqual(['commit', 'refreshAll']);

      const updated = service({ keyword });
      await updated.svc.update('k1', { target: 'main_faq' });
      expect(updated.usage.refreshAllQuietly).toHaveBeenCalledTimes(1);
      expect(updated.usage.refreshAllQuietly).toHaveBeenCalledWith('v1');
      expect(updated.events).toEqual(['commit', 'refreshAll']);

      const id1 = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
      const grouped = service({ existing: [row(id1, 'обломов', { target: 'main_meta' })] });
      await grouped.svc.bulk('v1', { ids: [id1], target: 'main_faq' });
      expect(grouped.usage.refreshAllQuietly).toHaveBeenCalledTimes(1);
      expect(grouped.usage.refreshAllQuietly).toHaveBeenCalledWith('v1');
      expect(grouped.events).toEqual(['commit', 'refreshAll']);
    });

    // Ответ записи — отметка после пересчёта, а не прочитанная до него в транзакции (ревью круг 6).
    it('add and update answer the usage read after the refresh', async () => {
      const fresh = {
        found: false,
        exact: 0,
        primary: true,
        checkedAt: '2026-12-04T00:00:00.000Z',
      };
      const updated = service({ keyword });
      // В транзакции строка ещё с отметкой прежнего раздела — ответ её отдавать не должен.
      updated.tx.seoKeyword.update.mockResolvedValueOnce({
        ...KEYWORD_ROW,
        target: 'summary',
        usage: fresh,
      });
      updated.prisma.seoKeyword.findUnique
        .mockResolvedValueOnce(keyword)
        .mockResolvedValueOnce({ usage: null });
      await expect(updated.svc.update('k1', { target: 'summary' })).resolves.toMatchObject({
        usage: null,
      });
      const added = service();
      added.tx.seoKeyword.create.mockResolvedValueOnce({ ...KEYWORD_ROW, target: 'summary' });
      added.prisma.seoKeyword.findUnique.mockResolvedValueOnce({ usage: fresh });
      await expect(
        added.svc.add('v1', { phrase: 'обломов диван', target: 'summary' }),
      ).resolves.toMatchObject({ usage: fresh });
    });

    // Пересчёт мог упасть молча (Q7): строка раздела без текста отметку прежнего раздела не отдаёт.
    it('a row moved to a section without text answers no usage even if the column still holds one', async () => {
      const stale = { found: true, exact: 2, primary: true, checkedAt: '2026-12-04T00:00:00.000Z' };
      const moved = service({ keyword });
      moved.tx.seoKeyword.update.mockResolvedValueOnce({
        ...KEYWORD_ROW,
        target: 'excluded',
        usage: stale,
      });
      moved.prisma.seoKeyword.findUnique
        .mockResolvedValueOnce(keyword)
        .mockResolvedValueOnce({ usage: stale });
      await expect(moved.svc.update('k1', { target: 'excluded' })).resolves.toMatchObject({
        usage: null,
      });
    });

    it('a write that failed refreshes nothing', async () => {
      const full = service({ coreSize: SEO_CORE_MAX_KEYWORDS });
      await expect(full.svc.add('v1', { phrase: 'обломов', target: 'main_faq' })).rejects.toThrow(
        ConflictException,
      );
      expect(full.usage.refreshAllQuietly).toHaveBeenCalledTimes(0);

      const gone = service({ keyword, current: null });
      await expect(gone.svc.update('k1', { target: 'main_faq' })).rejects.toThrow(
        NotFoundException,
      );
      expect(gone.usage.refreshAllQuietly).toHaveBeenCalledTimes(0);
    });
  });
});
