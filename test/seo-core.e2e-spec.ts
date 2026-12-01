import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Language, Prisma, RoleName } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { WorldMentionsSchedulerService } from '../src/modules/book-world/world-mentions-scheduler.service';
import { SEO_CORE_MAX_KEYWORDS, SeoCoreService } from '../src/modules/seo-core/seo-core.service';
import { httpServerOf } from './http-server';
import { createBookFixture } from './helpers/book-fixture';
import { grantStaffRoles } from './helpers/staff-roles';

interface Keyword {
  id: string;
  phrase: string;
  target: string;
  entity: { id: string; key: string; name: string } | null;
  intent: string;
  origin: string;
  tier: string | null;
  excludeReason: string | null;
  editorLocked: boolean;
  noPage: boolean;
}
interface Core {
  versionId: string;
  builtAt: string | null;
  total: number;
  sections: { target: string; keywords: Keyword[] }[];
}

const ORDER = [
  'main_meta',
  'main_description',
  'main_faq',
  'summary',
  'analysis',
  'world',
  'world_entity',
  'excluded',
];

/**
 * F09-1: SEO-ядро версии — ручки вкладки «SEO» (`tech.md` §3; решения арбитра `F09 | F09-1`):
 * права admin + content_manager, 404 чужой версии, затравка шаблонами с раскладкой правилами кода
 * (приёмка карточки: все разделы §1 у версии из сида), закреплённые строки пересборка не трогает,
 * ручное добавление, групповые действия, выгрузка CSV; ни одно поле ядра не уходит в публичные
 * ответы версии, пересказа, анализа и мира.
 *
 * F09-3: ручки затравки больше нет (решение арбитра `F09 | F09-3` Q7) — затравка стала шагом 1 хода
 * «Build SEO core». Сборка без модели здесь — запись сборки (`SeoCoreService.writeBuild`) строк
 * затравки без ответа модели: то же, что делала ручка. Ход — только `admin` (Q1); потолок 5000 строк
 * и места пятёрки читаются под замком ядра (L-019).
 */
describe('SEO core e2e (F09-1)', () => {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let app: INestApplication;
  let db: PrismaService;
  const tokens: Record<'admin' | 'cm' | 'user' | 'lawyer', string> = {
    admin: '',
    cm: '',
    user: '',
    lawyer: '',
  };

  const http = () => request(httpServerOf(app));
  const auth = (r: request.Test, who: keyof typeof tokens = 'admin') =>
    r.set('Authorization', `Bearer ${tokens[who]}`);
  const base = (versionId: string) => `/admin/versions/${versionId}/seo-core`;

  /** Опубликованная версия «Oblomov» с двумя героями; `chapters = 0` — без читалки. */
  const version = async (opts: { chapters?: number; language?: Language } = {}) => {
    const book = await createBookFixture(db, `seo-core-${stamp}-${randomUUID().slice(0, 8)}`);
    const v = await db.bookVersion.create({
      data: {
        bookId: book.id,
        language: opts.language ?? Language.en,
        title: 'Oblomov',
        author: 'Ivan Goncharov',
        description: 'Desc',
        coverImageUrl: 'https://example.com/c.jpg',
        type: 'text',
        isFree: true,
        status: 'published',
      },
    });
    for (let n = 1; n <= (opts.chapters ?? 1); n++) {
      await db.chapter.create({
        data: { bookVersionId: v.id, number: n, title: `Chapter ${n}`, content: '<p>Text</p>' },
      });
    }
    for (const [key, name] of [
      ['oblomov', 'Ilya Oblomov'],
      ['stolz', 'Andrei Stolz'],
    ]) {
      await db.bookWorldEntity.create({
        data: {
          bookVersionId: v.id,
          key,
          type: 'character',
          name,
          role: 'main',
          blocks: {},
          hasCore: true,
          isListed: true,
          readAt: new Date(),
        },
      });
    }
    return v.id;
  };

  /** Сборка без модели: строки затравки шаблонами записью сборки (шаги 1 и 6 хода `F09-3`). */
  const seed = async (versionId: string): Promise<Core> => {
    const svc = app.get(SeoCoreService);
    const input = await svc.buildInput(versionId);
    await svc.writeBuild(
      versionId,
      input.templates.map((t) => ({ ...t, origin: 'template' as const, tier: null, model: null })),
      new Prisma.Decimal(0),
    );
    return (await auth(http().get(base(versionId))).expect(200)).body as Core;
  };
  const section = (core: Core, target: string) =>
    core.sections.find((s) => s.target === target)?.keywords ?? [];
  const find = (core: Core, phrase: string) =>
    core.sections.flatMap((s) => s.keywords).find((k) => k.phrase === phrase);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    db = app.get(PrismaService);
    await app.get(WorldMentionsSchedulerService).onModuleDestroy();
    const emails = {
      admin: `f091-admin-${stamp}@test.com`,
      cm: `f091-cm-${stamp}@test.com`,
      user: `f091-user-${stamp}@test.com`,
      lawyer: `f091-lawyer-${stamp}@test.com`,
    };
    for (const email of Object.values(emails)) {
      await http().post('/auth/register').send({ email, password: 'password123' }).expect(201);
    }
    await grantStaffRoles(app, emails.admin);
    await grantStaffRoles(app, emails.cm, [RoleName.content_manager]);
    await grantStaffRoles(app, emails.lawyer, [RoleName.lawyer]);
    for (const who of ['admin', 'cm', 'user', 'lawyer'] as const) {
      const res = await http()
        .post('/auth/login')
        .send({ email: emails[who], password: 'password123' })
        .expect(200);
      tokens[who] = (res.body as { accessToken: string }).accessToken;
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it('access: no token 401, user 403, content manager allowed', async () => {
    const versionId = await version();
    const keywordId = randomUUID();
    const routes: Array<['get' | 'post' | 'patch', string]> = [
      ['get', base(versionId)],
      ['get', `${base(versionId)}/export.csv`],
      ['post', `${base(versionId)}/keywords`],
      ['post', `${base(versionId)}/keywords/bulk`],
      ['patch', `/admin/seo-keywords/${keywordId}`],
    ];
    for (const [method, url] of routes) {
      await http()[method](url).expect(401);
      await http()[method](url).set('Authorization', 'Bearer not-a-token').expect(401);
      await auth(http()[method](url), 'user').expect(403);
      await auth(http()[method](url), 'lawyer').expect(403);
    }
    await auth(http().get(base(versionId)), 'cm').expect(200);
    await auth(http().post(`${base(versionId)}/keywords`), 'cm')
      .send({ phrase: 'oblomov sofa', target: 'main_faq' })
      .expect(201);
  });

  // F09-3, Q7: ручка затравки снята; Q1: ход «Build SEO core» — только admin, как соседние ходы.
  it('the seed route is gone; the SEO core run is admin-only', async () => {
    const versionId = await version();
    await auth(http().post(`${base(versionId)}/seed`)).expect(404);
    const drafts = `/admin/versions/${versionId}/drafts/seo_core_write`;
    for (const [method, url] of [
      ['get', drafts],
      ['get', `${drafts}/estimate`],
      ['post', drafts],
    ] as const) {
      await http()[method](url).expect(401);
      await auth(http()[method](url), 'cm').expect(403);
      await auth(http()[method](url), 'user').expect(403);
    }
    const state = await auth(http().get(drafts)).expect(200);
    expect(state.body).toEqual({ draft: null });
  });

  // L-019 (решение `F09 | F09-3` Q10): потолок ядра читается под замком. Пока другая транзакция
  // держит замок ядра, добавление ждёт; она дописывает 5000-ю строку — добавление получает 409.
  it('the 5000 limit holds against a parallel writer: add waits for the core lock', async () => {
    const versionId = await version();
    const core = await db.seoCore.create({ data: { bookVersionId: versionId } });
    await db.seoKeyword.createMany({
      data: Array.from({ length: SEO_CORE_MAX_KEYWORDS - 1 }, (_, i) => ({
        coreId: core.id,
        phrase: `filler ${i}`,
        normalized: `filler ${i}`,
        target: 'main_description' as const,
        intent: 'find' as const,
        origin: 'manual' as const,
        editorLocked: true,
      })),
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holder = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "SeoCore" WHERE "id" = ${core.id} FOR UPDATE`;
        locked();
        await held;
        await tx.seoKeyword.create({
          data: {
            coreId: core.id,
            phrase: 'the last one',
            normalized: 'the last one',
            target: 'main_description',
            intent: 'find',
            origin: 'manual',
            editorLocked: true,
          },
        });
      },
      { timeout: 30_000, maxWait: 10_000 },
    );
    await lockTaken;
    let settled = false;
    const adding = auth(http().post(`${base(versionId)}/keywords`))
      .send({ phrase: 'oblomov sofa', target: 'main_faq' })
      .then((res) => {
        settled = true;
        return res;
      });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(settled).toBe(false);
    release();
    await holder;
    expect((await adding).status).toBe(409);
    expect(await db.seoKeyword.count({ where: { coreId: core.id } })).toBe(SEO_CORE_MAX_KEYWORDS);
  });

  it('404: unknown version, unknown keyword, entity or keyword of another version', async () => {
    const missing = randomUUID();
    await auth(http().get(base(missing))).expect(404);
    await auth(http().get(`/admin/versions/${missing}/drafts/seo_core_write/estimate`)).expect(404);
    await auth(http().get(`${base(missing)}/export.csv`)).expect(404);
    await auth(http().post(`${base(missing)}/keywords`))
      .send({ phrase: 'oblomov', target: 'main_meta' })
      .expect(404);
    await auth(http().patch(`/admin/seo-keywords/${missing}`))
      .send({ target: 'summary' })
      .expect(404);

    const mine = await version();
    const other = await version();
    const otherCore = await seed(other);
    const foreign = otherCore.sections.flatMap((s) => s.keywords)[0];
    await auth(http().post(`${base(mine)}/keywords/bulk`))
      .send({ ids: [foreign.id], target: 'summary' })
      .expect(404);
    // Своя строка вместе с чужой: отказ целиком, своя не переносится и не закрепляется.
    const own = (await seed(mine)).sections.flatMap((x) => x.keywords)[0];
    await auth(http().post(`${base(mine)}/keywords/bulk`))
      .send({ ids: [own.id, foreign.id], target: 'excluded' })
      .expect(404);
    expect(
      find((await auth(http().get(base(mine))).expect(200)).body as Core, own.phrase),
    ).toMatchObject({ target: own.target, editorLocked: false });
    expect(
      find((await auth(http().get(base(other))).expect(200)).body as Core, foreign.phrase),
    ).toMatchObject({ target: foreign.target, editorLocked: false });

    await db.bookWorldEntity.create({
      data: { bookVersionId: other, key: 'only-there', type: 'character', name: 'Only There' },
    });
    await auth(http().post(`${base(mine)}/keywords`))
      .send({ phrase: 'only there', target: 'world_entity', entityKey: 'only-there' })
      .expect(404);
  });

  it('empty core: every section, nothing built', async () => {
    const versionId = await version();
    const core = (await auth(http().get(base(versionId))).expect(200)).body as Core;
    expect(core).toMatchObject({ versionId, builtAt: null, total: 0 });
    expect(core.sections.map((s) => s.target)).toEqual(ORDER);
  });

  it('seed (card acceptance): templates land in every section of product.md §1', async () => {
    const acceptance = await version();
    // Правила 1, 6 и 8 затравка шаблонами не даёт (U4, tier = null; у шаблонов всегда есть маркер):
    // три незакреплённые строки ядра раскладываются тем же вызовом (решение арбитра `F09 | F09-1`, приёмка).
    const core = await db.seoCore.create({ data: { bookVersionId: acceptance } });
    await db.seoKeyword.createMany({
      data: [
        { phrase: 'Oblomov download epub', normalized: 'oblomov download epub' },
        // Правило 6 по low — только измеренная частота (решение `F09 | F09-3 живая проверка`).
        { phrase: 'Oblomov sofa', normalized: 'oblomov sofa', tier: 'low' as const, volume: 10 },
        // Оценка low без измерения правило 6 не включает: правило 8 — main_description.
        { phrase: 'Oblomov armchair', normalized: 'oblomov armchair', tier: 'low' as const },
        {
          phrase: 'Oblomov dressing gown',
          normalized: 'oblomov dressing gown',
          tier: 'high' as const,
        },
      ].map((row) => ({
        ...row,
        coreId: core.id,
        // Не тот раздел, куда разложат правила: иначе правило 8 совпало бы с исходной строкой.
        target: 'analysis' as const,
        intent: 'meaning' as const,
        origin: 'llm' as const,
      })),
    });
    const withReader = await seed(acceptance);
    expect(find(withReader, 'Oblomov download epub')).toMatchObject({
      target: 'excluded',
      excludeReason: 'piracy',
      intent: 'offtopic',
    });
    expect(find(withReader, 'Oblomov sofa')).toMatchObject({ target: 'main_faq', tier: 'low' });
    expect(find(withReader, 'Oblomov armchair')).toMatchObject({
      target: 'main_description',
      tier: 'low',
    });
    // Правило 8: «название + другое слово» без маркера и без формы имени — main_description.
    expect(find(withReader, 'Oblomov dressing gown')).toMatchObject({
      target: 'main_description',
      intent: 'find',
      tier: 'high',
    });
    expect(withReader.builtAt).not.toBeNull();
    expect(withReader.sections.map((s) => s.target)).toEqual(ORDER);
    const empty = ORDER.filter((t) => t !== 'excluded' && section(withReader, t).length === 0);
    expect(empty).toEqual([]);
    expect(section(withReader, 'main_meta')).toHaveLength(5);
    expect(find(withReader, 'Oblomov')).toMatchObject({
      target: 'main_meta',
      origin: 'template',
      tier: null,
    });
    expect(find(withReader, 'Oblomov summary')).toMatchObject({
      target: 'summary',
      intent: 'plot',
    });
    expect(find(withReader, 'Andrei Stolz character analysis')).toMatchObject({
      target: 'world_entity',
      entity: { key: 'stolz', name: 'Andrei Stolz' },
    });
    // «Ilya Oblomov» не целиком из слов названия: шаблоны `{n}` по нему есть и уходят к герою.
    expect(find(withReader, 'who is Ilya Oblomov')).toMatchObject({
      target: 'world_entity',
      entity: { key: 'oblomov' },
    });

    // Без читалки «read online» исключается с причиной `no_reader` (п.8): раздел Excluded.
    const noReader = await seed(await version({ chapters: 0 }));
    expect(find(noReader, 'Oblomov read online')).toMatchObject({
      target: 'excluded',
      excludeReason: 'no_reader',
    });
  });

  it('seed on the version from the seed data (world-acceptance en): hero templates for characters only', async () => {
    const seeded = await db.bookVersion.findFirst({
      where: { book: { slug: 'world-acceptance' }, language: Language.en },
      select: {
        id: true,
        worldEntities: { select: { name: true, type: true, isVisible: true } },
      },
    });
    expect(seeded).not.toBeNull();
    const core = await seed(seeded!.id);
    const empty = ORDER.filter((t) => t !== 'excluded' && section(core, t).length === 0);
    expect(empty).toEqual([]);
    const phrases = core.sections.flatMap((x) => x.keywords).map((k) => k.phrase.toLowerCase());
    const nonHeroes = seeded!.worldEntities.filter((e) => e.type !== 'character');
    expect(nonHeroes.length).toBeGreaterThan(0);
    for (const e of nonHeroes) {
      expect({
        name: e.name,
        inTemplates: phrases.some((ph) => ph.includes(e.name.toLowerCase())),
      }).toEqual({ name: e.name, inTemplates: false });
    }
    const hero = seeded!.worldEntities.find((e) => e.type === 'character' && e.isVisible);
    expect(phrases.some((ph) => ph.includes(hero!.name.toLowerCase()))).toBe(true);
    // F09-3, Q5: у скрытого героя страницы нет — шаблонов по нему тоже нет.
    const hidden = seeded!.worldEntities.find((e) => e.type === 'character' && !e.isVisible);
    expect(hidden).toBeDefined();
    expect(phrases.some((ph) => ph.includes(`${hidden!.name.toLowerCase()} `))).toBe(false);
  });

  it('every language seeds and places by its own lexicon', async () => {
    for (const language of [Language.es, Language.fr, Language.pt, Language.ru]) {
      const core = await seed(await version({ language }));
      expect(section(core, 'summary').length).toBeGreaterThan(0);
      expect(section(core, 'analysis').length).toBeGreaterThan(0);
      expect(section(core, 'main_faq').length).toBeGreaterThan(0);
    }
  });

  it('re-seed keeps locked rows and re-places unlocked ones (п.5)', async () => {
    const versionId = await version();
    const first = await seed(versionId);
    const moved = find(first, 'Oblomov themes');
    const stale = find(first, 'Oblomov quotes');
    expect(moved).toBeDefined();
    expect(stale).toBeDefined();

    const patched = await auth(http().patch(`/admin/seo-keywords/${moved!.id}`))
      .send({ target: 'main_faq' })
      .expect(200);
    expect(patched.body).toMatchObject({ target: 'main_faq', editorLocked: true });
    // Строка без закрепления, разложенная когда-то иначе (старые правила): пересборка вернёт её.
    await db.seoKeyword.update({ where: { id: stale!.id }, data: { target: 'world' } });

    const again = await seed(versionId);
    expect(find(again, 'Oblomov themes')).toMatchObject({ target: 'main_faq', editorLocked: true });
    expect(find(again, 'Oblomov quotes')).toMatchObject({
      target: 'analysis',
      editorLocked: false,
    });
    expect(again.total).toBe(first.total);
  });

  it('manual add: locked, manual origin, duplicate 409, world_entity needs a key', async () => {
    const versionId = await version();
    const added = await auth(http().post(`${base(versionId)}/keywords`))
      .send({ phrase: '  Oblomov   Stolz friendship ', target: 'world_entity', entityKey: 'stolz' })
      .expect(201);
    expect(added.body).toMatchObject({
      phrase: 'Oblomov Stolz friendship',
      target: 'world_entity',
      entity: { key: 'stolz' },
      origin: 'manual',
      editorLocked: true,
    });
    await auth(http().post(`${base(versionId)}/keywords`))
      .send({ phrase: 'oblomov, stolz FRIENDSHIP', target: 'main_faq' })
      .expect(409);
    await auth(http().post(`${base(versionId)}/keywords`))
      .send({ phrase: 'oblomov sofa', target: 'world_entity' })
      .expect(400);
    await auth(http().post(`${base(versionId)}/keywords`))
      .send({ phrase: '?!', target: 'main_faq' })
      .expect(400);
    await auth(http().post(`${base(versionId)}/keywords`))
      .send({ phrase: 'oblomov sofa', target: 'nowhere' })
      .expect(400);
    await auth(http().post(`${base(versionId)}/keywords`))
      .send({ phrase: 'x'.repeat(201), target: 'main_faq' })
      .expect(400);
    await auth(http().post(`${base(versionId)}/keywords`))
      .send({ phrase: 'oblomov sofa', target: 'excluded', excludeReason: 'r'.repeat(65) })
      .expect(400);
    // Границы принимаются: фраза ровно 200 знаков, 500 id (чужие — 404, а не 400).
    await auth(http().post(`${base(versionId)}/keywords`))
      .send({ phrase: `a${'b'.repeat(199)}`, target: 'main_faq' })
      .expect(201);
    await auth(http().post(`${base(versionId)}/keywords/bulk`))
      .send({ ids: Array.from({ length: 500 }, () => randomUUID()), target: 'summary' })
      .expect(404);
    await auth(http().patch('/admin/seo-keywords/not-a-uuid'))
      .send({ target: 'summary' })
      .expect(400);
    await auth(http().get('/admin/versions/not-a-uuid/seo-core/export.csv')).expect(400);
    const id = randomUUID();
    for (const ids of [
      [],
      [id, id],
      ['not-a-uuid'],
      Array.from({ length: 501 }, () => randomUUID()),
    ]) {
      await auth(http().post(`${base(versionId)}/keywords/bulk`))
        .send({ ids, target: 'summary' })
        .expect(400);
    }

    // Ручная строка — закреплена: затравка её не переносит.
    const core = await seed(versionId);
    expect(find(core, 'Oblomov Stolz friendship')).toMatchObject({
      target: 'world_entity',
      origin: 'manual',
    });
  });

  it('bulk exclude and restore by move; deleted entity reads as world (п.13)', async () => {
    const versionId = await version();
    const core = await seed(versionId);
    const ids = section(core, 'summary').map((k) => k.id);
    const res = await auth(http().post(`${base(versionId)}/keywords/bulk`))
      .send({ ids, target: 'excluded' })
      .expect(200);
    expect(res.body).toEqual({ updated: ids.length });
    let after = (await auth(http().get(base(versionId))).expect(200)).body as Core;
    expect(section(after, 'summary')).toHaveLength(0);
    for (const k of section(after, 'excluded').filter((x) => ids.includes(x.id))) {
      expect(k).toMatchObject({ excludeReason: 'editor', editorLocked: true });
    }

    const back = await auth(http().patch(`/admin/seo-keywords/${ids[0]}`))
      .send({ target: 'summary', excludeReason: 'ignored' })
      .expect(200);
    expect(back.body).toMatchObject({ target: 'summary', excludeReason: null });

    await db.bookWorldEntity.delete({
      where: { bookVersionId_key: { bookVersionId: versionId, key: 'stolz' } },
    });
    after = (await auth(http().get(base(versionId))).expect(200)).body as Core;
    expect(find(after, 'Andrei Stolz character analysis')).toMatchObject({
      target: 'world',
      entity: null,
    });
  });

  it('export.csv: BOM, header, private no-store, entity key', async () => {
    const versionId = await version();
    await seed(versionId);
    const res = await auth(http().get(`${base(versionId)}/export.csv`))
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks).toString('utf8')));
      })
      .expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['vary']).toMatch(/Authorization/);
    for (const json of [
      await auth(http().get(base(versionId))).expect(200),
      await auth(http().post(`${base(versionId)}/keywords`))
        .send({ phrase: 'oblomov sofa', target: 'main_faq' })
        .expect(201),
    ]) {
      expect(json.headers['cache-control']).toBe('private, no-store');
      expect(json.headers['vary']).toMatch(/Authorization/);
    }
    expect(res.headers['content-disposition']).toContain(`seo-core-en-${versionId}.csv`);
    const text = res.body as string;
    expect(text.startsWith('﻿phrase,target,entity,volume,tier,intent,exclude_reason\r\n')).toBe(
      true,
    );
    expect(text).toContain('Andrei Stolz character analysis,world_entity,stolz,,,character,');
  });

  it('public answers of the version carry no SEO core field', async () => {
    const versionId = await version();
    await seed(versionId);
    // Пересказ и анализ есть: иначе их ручки отдают `null`, и сверять было бы нечего.
    await db.bookSummary.create({ data: { bookVersionId: versionId, summary: '<p>Summary</p>' } });
    await db.bookAnalysis.create({
      data: { bookVersionId: versionId, hasCore: true, mainIdea: 'Main idea' },
    });
    const marker = `seo-leak-${stamp}`;
    await auth(http().post(`${base(versionId)}/keywords`))
      .send({ phrase: marker, target: 'main_meta' })
      .expect(201);
    const forbidden = new Set([
      'seoCore',
      'seoKeywords',
      'keywords',
      'editorLocked',
      'excludeReason',
    ]);
    const keysOf = (value: unknown, out: Set<string> = new Set()): Set<string> => {
      if (Array.isArray(value)) value.forEach((v) => keysOf(v, out));
      else if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
          out.add(k);
          keysOf(v, out);
        }
      }
      return out;
    };
    for (const url of [
      `/versions/${versionId}`,
      `/versions/${versionId}/summary`,
      `/versions/${versionId}/analysis`,
      `/versions/${versionId}/world`,
      `/versions/${versionId}/world/stolz`,
    ]) {
      const res = await http().get(url);
      expect({ url, status: res.status, empty: res.body == null }).toEqual({
        url,
        status: 200,
        empty: false,
      });
      expect({ url, leaked: [...keysOf(res.body)].filter((k) => forbidden.has(k)) }).toEqual({
        url,
        leaked: [],
      });
      expect(JSON.stringify(res.body)).not.toContain(marker);
    }
  });
});
