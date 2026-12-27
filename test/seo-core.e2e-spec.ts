import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Language, LlmTask, Prisma, RoleName } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { WorldMentionsSchedulerService } from '../src/modules/book-world/world-mentions-scheduler.service';
import { SEO_CORE_MAX_KEYWORDS } from '../src/modules/seo-core/seo-core.limits';
import { SeoCoreService } from '../src/modules/seo-core/seo-core.service';
import { GscClient } from '../src/modules/seo-core/providers/gsc.client';
import { SeoProvidersConfig } from '../src/modules/seo-core/providers/seo-providers.config';
import { SeoGscSyncService } from '../src/modules/seo-core/seo-gsc-sync.service';
import { SeoUsageService } from '../src/modules/seo-core/seo-usage.service';
import type { LlmTaskContext } from '../src/modules/llm-worker/llm-task.types';
import { LLM_BUDGET_ID } from '../src/modules/llm/llm-budget.service';
import {
  addSeoRunProviderCost,
  persistSeoRun,
  SeoCoreWriteHandler,
} from '../src/modules/translation/seo-core-write/seo-core-write.handler';
import {
  emptySeoWriteData,
  readSeoWriteData,
  seoWriteDataJson,
} from '../src/modules/translation/seo-core-write/seo-core-write.data';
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
      {},
      { volumes: null, volumeSource: 'estimate', gsc: null },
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

  // F09-5 (хвост ревью F09-3, books-tests): успешный старт хода на поддельном ключе OpenRouter —
  // 202, ход `building` с шагами по порядку, своя операция и задача в очереди. Сеть подменена:
  // оценке нужен только список моделей, модель на старте не зовётся (исполнитель здесь не крутится).
  it('the SEO core run starts on a fake OpenRouter key: 202, a building run with its operation and task', async () => {
    const versionId = await version();
    const drafts = `/admin/versions/${versionId}/drafts/seo_core_write`;
    const priced = (id: string) => ({
      id,
      name: id,
      pricing: { prompt: '0.000001', completion: '0.000002' },
      supported_parameters: ['structured_outputs'],
      context_length: 400_000,
    });
    const models = {
      data: ['z-ai/glm-5.3', 'qwen/qwen3.7-plus', 'openai/gpt-5.6-terra'].map(priced),
    };
    const chatCalls: string[] = [];
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation((url) => {
      const href = url instanceof Request ? url.url : String(url);
      if (href.endsWith('/models')) return Promise.resolve(Response.json(models));
      chatCalls.push(href);
      return Promise.reject(new Error(`unexpected fetch ${href}`));
    });
    const budget = await db.llmBudget.findUnique({ where: { id: LLM_BUDGET_ID } });
    const previousKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = 'sk-or-e2e-fake-key';
    try {
      await db.llmBudget.upsert({
        where: { id: LLM_BUDGET_ID },
        create: { id: LLM_BUDGET_ID, ceilingUsd: 100, reservedUsd: 0, spentUsd: 0 },
        update: { ceilingUsd: 100, reservedUsd: 0, spentUsd: 0 },
      });
      const res = await auth(http().post(drafts)).send({}).expect(202);
      const run = res.body as {
        id: string;
        bookVersionId: string;
        status: string;
        steps: Array<{ name: string; status: string; count: number | null }>;
        operation: { id: string };
      };
      expect(run).toMatchObject({ bookVersionId: versionId, status: 'building' });
      expect(run.steps.map((s) => [s.name, s.status, s.count])).toEqual(
        ['seed', 'expand', 'clean', 'volume', 'classify', 'write'].map((n) => [n, 'pending', null]),
      );
      // Ход создан в базе под своей операцией, задача исполнителя поставлена в очередь.
      const row = await db.contentDraft.findUniqueOrThrow({ where: { id: run.id } });
      expect(row).toMatchObject({ kind: 'seo_core_write', status: 'building' });
      expect(row.operationId).toBe(run.operation.id);
      const tasks = await db.llmTask.findMany({ where: { operationId: run.operation.id } });
      expect(tasks.map((t) => t.status)).toEqual(['pending']);
      // Чтение хода отдаёт тот же ход; модель на старте не вызывалась.
      const state = await auth(http().get(drafts)).expect(200);
      expect((state.body as { draft: { id: string } | null }).draft?.id).toBe(run.id);
      expect(chatCalls).toEqual([]);
      await db.llmTask.updateMany({
        where: { operationId: run.operation.id, status: { in: ['pending', 'running'] } },
        data: { status: 'cancelled' },
      });
    } finally {
      fetchSpy.mockRestore();
      // Окружение и бюджет — как до теста: ключа не было — его нет (а не пустая строка),
      // строки бюджета не было — созданная тестом удаляется.
      if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previousKey;
      if (!budget) {
        await db.llmBudget.deleteMany({ where: { id: LLM_BUDGET_ID } });
      } else {
        await db.llmBudget.update({
          where: { id: LLM_BUDGET_ID },
          data: {
            ceilingUsd: budget.ceilingUsd,
            reservedUsd: budget.reservedUsd,
            spentUsd: budget.spentUsd,
          },
        });
      }
    }
  });

  // F09-6 (решение `F09 | F09-6` Q3): ход «Generate meta from core» — только admin, как сборка ядра;
  // оба раздела пусты — 409 `SEO_META_NO_KEYWORDS` до операции; иначе старт 202 с шагами по порядку,
  // ход вида `seo_meta_write` (значение перечисления — миграцией) и задача в очереди.
  it('the meta run: admin-only, refused on empty sections, starts on a fake OpenRouter key', async () => {
    const versionId = await version();
    const drafts = `/admin/versions/${versionId}/drafts/seo_meta_write`;
    for (const [method, url] of [
      ['get', drafts],
      ['get', `${drafts}/estimate`],
      ['post', drafts],
    ] as const) {
      await http()[method](url).expect(401);
      await auth(http()[method](url), 'cm').expect(403);
    }
    expect((await auth(http().get(drafts)).expect(200)).body).toEqual({ draft: null });
    const refused = await auth(http().get(`${drafts}/estimate`)).expect(409);
    expect((refused.body as { code: string }).code).toBe('SEO_META_NO_KEYWORDS');
    expect(await db.llmOperation.count({ where: { bookVersionId: versionId } })).toBe(0);

    await auth(http().post(`${base(versionId)}/keywords`))
      .send({ phrase: 'oblomov goncharov', target: 'main_meta' })
      .expect(201);
    const priced = (id: string) => ({
      id,
      name: id,
      pricing: { prompt: '0.000001', completion: '0.000002' },
      supported_parameters: ['structured_outputs'],
      context_length: 400_000,
    });
    const models = {
      data: ['z-ai/glm-5.3', 'qwen/qwen3.7-plus', 'openai/gpt-5.6-terra'].map(priced),
    };
    const chatCalls: string[] = [];
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation((url) => {
      const href = url instanceof Request ? url.url : String(url);
      if (href.endsWith('/models')) return Promise.resolve(Response.json(models));
      chatCalls.push(href);
      return Promise.reject(new Error(`unexpected fetch ${href}`));
    });
    const budget = await db.llmBudget.findUnique({ where: { id: LLM_BUDGET_ID } });
    const previousKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = 'sk-or-e2e-fake-key';
    try {
      await db.llmBudget.upsert({
        where: { id: LLM_BUDGET_ID },
        create: { id: LLM_BUDGET_ID, ceilingUsd: 100, reservedUsd: 0, spentUsd: 0 },
        update: { ceilingUsd: 100, reservedUsd: 0, spentUsd: 0 },
      });
      const estimate = await auth(http().get(`${drafts}/estimate`)).expect(200);
      expect(estimate.body).toMatchObject({ metaKeywords: 1, descriptionKeywords: 0, calls: 1 });
      const res = await auth(http().post(drafts)).send({}).expect(202);
      const run = res.body as {
        id: string;
        status: string;
        steps: Array<{ name: string; status: string }>;
        proposal: Record<string, unknown>;
        operation: { id: string };
      };
      expect(run.status).toBe('building');
      // С `F09-9` п.7b (решение `F09 | F09-9 п.7b`) сначала описание, мета — по нему.
      expect(run.steps.map((x) => [x.name, x.status])).toEqual([
        ['description', 'pending'],
        ['meta', 'pending'],
      ]);
      expect(run.proposal).toEqual({ metaTitle: null, metaDescription: null, description: null });
      const row = await db.contentDraft.findUniqueOrThrow({ where: { id: run.id } });
      expect(row).toMatchObject({ kind: 'seo_meta_write', status: 'building' });
      const tasks = await db.llmTask.findMany({ where: { operationId: run.operation.id } });
      expect(tasks.map((t) => t.status)).toEqual(['pending']);
      expect(chatCalls).toEqual([]);
      // Отмена — общая ручка хода, вид строки выбирает свой сервис.
      const discarded = await auth(http().post(`/admin/content-drafts/${run.id}/discard-run`))
        .send({})
        .expect(200);
      expect((discarded.body as { status: string; proposal: unknown }).status).toBe('discarded');
      expect(discarded.body).toHaveProperty('proposal');

      // Ход «только мета» (решение `F09 | F09-9 п.7b` 5а) через настоящий `ValidationPipe` и базу:
      // флаг строкой запроса и телом; шаг описания записан пропущенным с `meta_only`, мета — следующая.
      await auth(http().get(`${drafts}/estimate?metaOnly=1`)).expect(400);
      await auth(http().post(drafts)).send({ metaOnly: 'true' }).expect(400);
      const onlyEstimate = await auth(http().get(`${drafts}/estimate?metaOnly=true`)).expect(200);
      expect(onlyEstimate.body).toMatchObject({
        metaKeywords: 1,
        descriptionKeywords: 0,
        calls: 1,
      });
      const only = await auth(http().post(drafts)).send({ metaOnly: true }).expect(202);
      const onlyRun = only.body as {
        id: string;
        steps: Array<{ name: string; status: string; note: string | null }>;
      };
      expect(onlyRun.steps.map((x) => [x.name, x.status, x.note])).toEqual([
        ['description', 'skipped', 'meta_only'],
        ['meta', 'pending', null],
      ]);
      expect(chatCalls).toEqual([]);
      await auth(http().post(`/admin/content-drafts/${onlyRun.id}/discard-run`))
        .send({})
        .expect(200);
    } finally {
      fetchSpy.mockRestore();
      if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previousKey;
      if (!budget) {
        await db.llmBudget.deleteMany({ where: { id: LLM_BUDGET_ID } });
      } else {
        await db.llmBudget.update({
          where: { id: LLM_BUDGET_ID },
          data: {
            ceilingUsd: budget.ceilingUsd,
            reservedUsd: budget.reservedUsd,
            spentUsd: budget.spentUsd,
          },
        });
      }
    }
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

  // F09-4 (ревью круг 1): сырой SQL записи замеров (`writeMeasures`, `UPDATE … FROM unnest`) на живой
  // базе — касты массивов, enum группы и колонки; закреплённая строка получает частоту и группу (R1).
  it('a build with a measure writes volume, tier and GSC columns to every row, pinned too', async () => {
    const versionId = await version();
    const first = await seed(versionId);
    const pinned = find(first, 'Oblomov themes');
    const plain = find(first, 'Oblomov quotes');
    await auth(http().patch(`/admin/seo-keywords/${pinned!.id}`))
      .send({ target: 'main_faq' })
      .expect(200);
    const svc = app.get(SeoCoreService);
    const input = await svc.buildInput(versionId);
    const volumes = new Map<string, number | null>(
      input.templates.map((t) => [t.normalized, null] as const),
    );
    volumes.set('oblomov themes', 9000);
    volumes.set('oblomov quotes', 0);
    await svc.writeBuild(
      versionId,
      input.templates.map((t) => ({ ...t, origin: 'template' as const, tier: null, model: null })),
      new Prisma.Decimal('0.01'),
      { providerCostUsd: () => Promise.resolve(new Prisma.Decimal('0.075')) },
      {
        volumes,
        gsc: [
          {
            phrase: 'Oblomov quotes',
            normalized: 'oblomov quotes',
            impressions: 12,
            clicks: 3,
            position: 4.25,
            hint: null,
          },
        ],
        volumeSource: 'dataforseo',
      },
    );
    const rows = await db.seoKeyword.findMany({
      where: { id: { in: [pinned!.id, plain!.id] } },
      select: {
        id: true,
        volume: true,
        tier: true,
        target: true,
        editorLocked: true,
        gscImpressions: true,
        gscClicks: true,
        gscPosition: true,
        volumeCheckedAt: true,
      },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(pinned!.id)).toMatchObject({
      volume: 9000,
      tier: 'high',
      target: 'main_faq',
      editorLocked: true,
      gscImpressions: null,
    });
    expect(byId.get(pinned!.id)?.volumeCheckedAt).toBeInstanceOf(Date);
    expect(byId.get(plain!.id)).toMatchObject({
      volume: 0,
      tier: 'low',
      gscImpressions: 12,
      gscClicks: 3,
    });
    expect(byId.get(plain!.id)?.gscPosition?.toString()).toBe('4.25');
    const core = await db.seoCore.findUnique({ where: { bookVersionId: versionId } });
    expect(core).toMatchObject({ volumeSource: 'dataforseo' });
    expect(core?.lastCostUsd?.toString()).toBe('0.085');
    expect(core?.gscSyncedAt).toBeInstanceOf(Date);

    // V1 (решение `F09 | F09-4 круг 2`): следующая сборка спрашивает только «quotes» — закреплённая
    // «themes» держит число, дату и группу; показы GSC «quotes» устарели и стираются.
    const pinnedBefore = byId.get(pinned!.id)!;
    await svc.writeBuild(
      versionId,
      [],
      new Prisma.Decimal('0'),
      { providerCostUsd: () => Promise.resolve(new Prisma.Decimal('0.075')) },
      {
        volumes: new Map<string, number | null>([['oblomov quotes', null]]),
        volumeSource: null,
        gsc: [],
      },
    );
    const again = await db.seoKeyword.findMany({
      where: { id: { in: [pinned!.id, plain!.id] } },
      select: { id: true, volume: true, tier: true, volumeCheckedAt: true, gscImpressions: true },
    });
    const after = new Map(again.map((r) => [r.id, r]));
    expect(after.get(pinned!.id)).toMatchObject({
      volume: 9000,
      tier: 'high',
      gscImpressions: null,
    });
    expect(after.get(pinned!.id)?.volumeCheckedAt?.getTime()).toBe(
      pinnedBefore.volumeCheckedAt?.getTime(),
    );
    // спрошена, числа нет (Q4: не измерена) — группа от числа больше не держится, оценки модели
    // в этой сборке у строки нет
    expect(after.get(plain!.id)).toMatchObject({ volume: null, tier: null, gscImpressions: null });
    const kept = await db.seoCore.findUnique({ where: { bookVersionId: versionId } });
    expect(kept?.volumeSource).toBe('dataforseo');

    // Состояние источников в HTTP-ответе — без значений ключей (ключей в e2e нет).
    const res = await auth(http().get(base(versionId))).expect(200);
    expect((res.body as { providers: unknown }).providers).toEqual({
      volume: 'estimate',
      gsc: false,
    });
  });

  // T238: первая сборка с замером — новые строки получают частоту, дату и группу по id из ответа
  // вставки (`createManyAndReturn`), GSC — во вставке (`Decimal`, решение арбитра `T238`, A);
  // строка, которую вставка пропустила как дубль (параллельный писатель), замеров сборки не получает.
  it('a first build with a measure writes volume, tier and GSC to new rows; a skipped duplicate gets none', async () => {
    const versionId = await version();
    const svc = app.get(SeoCoreService);
    const input = await svc.buildInput(versionId);
    const others = input.templates
      .map((t) => t.normalized)
      .filter((n) => n !== 'oblomov themes' && n !== 'oblomov quotes');
    expect(others.length).toBeGreaterThanOrEqual(3);
    const [unasked, askedEmpty, duplicate] = others;
    const volumes = new Map<string, number | null>([
      ['oblomov themes', 9000],
      ['oblomov quotes', 0],
      [askedEmpty, null],
      [duplicate, 50],
    ]);
    // Параллельный писатель вставляет `duplicate` в той же транзакции прямо перед вставкой сборки.
    let isDuplicateInserted = false;
    const realTransaction = db.$transaction.bind(db) as (
      fn: (tx: Prisma.TransactionClient) => Promise<unknown>,
      opts?: object,
    ) => Promise<unknown>;
    const spy = jest.spyOn(db, '$transaction').mockImplementationOnce(((
      fn: (tx: Prisma.TransactionClient) => Promise<unknown>,
      opts?: object,
    ) =>
      realTransaction((tx) => {
        const keywords = new Proxy(tx.seoKeyword, {
          get(target, key, receiver) {
            if (key !== 'createManyAndReturn') return Reflect.get(target, key, receiver) as unknown;
            return async (args: { data: Array<{ normalized: string }> }) => {
              const row = args.data.find((d) => d.normalized === duplicate);
              await tx.seoKeyword.create({ data: row as Prisma.SeoKeywordUncheckedCreateInput });
              isDuplicateInserted = true;
              return tx.seoKeyword.createManyAndReturn(
                args as Prisma.SeoKeywordCreateManyAndReturnArgs,
              );
            };
          },
        });
        return fn(
          new Proxy(tx, {
            get: (target, key, receiver) =>
              key === 'seoKeyword' ? keywords : (Reflect.get(target, key, receiver) as unknown),
          }),
        );
      }, opts)) as never);
    const written = await svc.writeBuild(
      versionId,
      input.templates.map((t) => ({ ...t, origin: 'template' as const, tier: null, model: null })),
      new Prisma.Decimal(0),
      {},
      {
        volumes,
        gsc: [
          {
            phrase: 'Oblomov quotes',
            normalized: 'oblomov quotes',
            impressions: 12,
            clicks: 3,
            position: 1.005,
            hint: null,
          },
        ],
        volumeSource: 'dataforseo',
      },
    );
    spy.mockRestore();
    expect(isDuplicateInserted).toBe(true);
    // записано сборкой — все шаблоны, кроме пропущенного дубля
    expect(written).toBe(input.templates.length - 1);
    const rows = await db.seoKeyword.findMany({
      where: { core: { bookVersionId: versionId } },
      select: {
        normalized: true,
        volume: true,
        tier: true,
        volumeCheckedAt: true,
        gscImpressions: true,
        gscClicks: true,
        gscPosition: true,
      },
    });
    expect(rows).toHaveLength(input.templates.length);
    const by = new Map(rows.map((r) => [r.normalized, r]));
    expect(by.get('oblomov themes')).toMatchObject({ volume: 9000, tier: 'high' });
    expect(by.get('oblomov themes')?.volumeCheckedAt).toBeInstanceOf(Date);
    expect(by.get('oblomov quotes')).toMatchObject({
      volume: 0,
      tier: 'low',
      gscImpressions: 12,
      gscClicks: 3,
    });
    // позицию округляет база по `Decimal` вставки: 1.005 → 1.01 (`toFixed` дал бы 1.00)
    expect(by.get('oblomov quotes')?.gscPosition?.toString()).toBe('1.01');
    expect(by.get(unasked)).toMatchObject({ volume: null, tier: null, volumeCheckedAt: null });
    // спрошена, числа нет (Q4): дата замера есть, числа и группы нет
    expect(by.get(askedEmpty)).toMatchObject({ volume: null, tier: null });
    expect(by.get(askedEmpty)?.volumeCheckedAt).toBeInstanceOf(Date);
    // дубль — строка параллельного писателя: частоты и даты этой сборки у неё нет
    expect(by.get(duplicate)).toMatchObject({ volume: null, volumeCheckedAt: null });
  });

  // W1 (решение `F09 | F09-4 круг 3`, ревью круг 4): оплаченное прерванного шага — атомарной прибавкой
  // в базе: остальные данные хода не трогаются, чужая операция и закрытый ход не задеваются.
  it('the paid cost of an interrupted step is added atomically, only to its own building run', async () => {
    const versionId = await version();
    const op = await db.llmOperation.create({
      data: { kind: 'draft', limitUsd: 1, status: 'active', contentKind: 'seo_core_write' },
    });
    const draft = await db.contentDraft.create({
      data: {
        bookVersionId: versionId,
        kind: 'seo_core_write',
        status: 'building',
        language: 'en',
        operationId: op.id,
        data: { step: 5, steps: [], rows: [], costUsd: '0.02', providerCostUsd: '0.1' },
      },
    });
    await addSeoRunProviderCost(db, draft, new Prisma.Decimal('0.075'));
    const after = await db.contentDraft.findUniqueOrThrow({ where: { id: draft.id } });
    expect(after.data).toEqual({
      step: 5,
      steps: [],
      rows: [],
      costUsd: '0.02',
      providerCostUsd: '0.175',
    });
    // Чужая операция и закрытый ход — ничего не пишется.
    await addSeoRunProviderCost(
      db,
      { id: draft.id, operationId: randomUUID() },
      new Prisma.Decimal('1'),
    );
    await db.contentDraft.update({ where: { id: draft.id }, data: { status: 'ready' } });
    await addSeoRunProviderCost(db, draft, new Prisma.Decimal('1'));
    const kept = await db.contentDraft.findUniqueOrThrow({ where: { id: draft.id } });
    expect((kept.data as { providerCostUsd: string }).providerCostUsd).toBe('0.175');
  });

  // F09-8, хвост F09-4: прибавка прерванного шага между чтением задачи шага записи и самой записью —
  // и в цене ядра, и в данных хода, ровно один раз.
  it('an interrupted-step add between the task read and the core write is counted once in both', async () => {
    const versionId = await version();
    const op = await db.llmOperation.create({
      data: { kind: 'draft', limitUsd: 1, status: 'active', contentKind: 'seo_core_write' },
    });
    const draft = await db.contentDraft.create({
      data: {
        bookVersionId: versionId,
        kind: 'seo_core_write',
        status: 'building',
        language: 'en',
        operationId: op.id,
        data: seoWriteDataJson({
          ...emptySeoWriteData(),
          step: 6,
          costUsd: '0.02',
          providerCostUsd: '0.1',
        }),
      },
    });
    const svc = app.get(SeoCoreService);
    const writeBuild = svc.writeBuild.bind(svc) as SeoCoreService['writeBuild'];
    const spy = jest
      .spyOn(svc, 'writeBuild')
      .mockImplementationOnce(async (...args): Promise<number | null> => {
        await addSeoRunProviderCost(db, draft, new Prisma.Decimal('0.075'));
        return writeBuild(...args);
      });
    const ctx = {
      signal: new AbortController().signal,
      renewLease: () => Promise.resolve(),
    } as unknown as LlmTaskContext;
    await app
      .get(SeoCoreWriteHandler)
      .handler.run(
        { operationId: op.id, payload: { draftId: draft.id } } as unknown as LlmTask,
        ctx,
      );
    spy.mockRestore();
    const core = await db.seoCore.findUniqueOrThrow({ where: { bookVersionId: versionId } });
    expect(core.lastCostUsd?.toString()).toBe('0.195');
    const after = await db.contentDraft.findUniqueOrThrow({ where: { id: draft.id } });
    expect(readSeoWriteData(after.data).providerCostUsd).toBe('0.175');
  });

  // F09-8 (решение `F09 | F09-8` Q4): граница 90 дней — по самому свежему замеру ядра версии.
  it('the volume is recent within 90 days of the last measure of the version', async () => {
    const versionId = await version();
    const svc = app.get(SeoCoreService);
    await expect(svc.isVolumeRecent(versionId)).resolves.toBe(false);
    const { sections } = await seed(versionId);
    const [last, other] = sections.flatMap((s) => s.keywords);
    const measured = (id: string, days: number) =>
      db.seoKeyword.update({
        where: { id },
        data: { volumeCheckedAt: new Date(Date.now() - days * 24 * 60 * 60 * 1000) },
      });
    await measured(other.id, 200);
    await measured(last.id, 91);
    await expect(svc.isVolumeRecent(versionId)).resolves.toBe(false);
    await measured(last.id, 89);
    await expect(svc.isVolumeRecent(versionId)).resolves.toBe(true);
  });

  // Решение `F09 | F09-8` R5: сумма без одной из стран — число есть, запрет 90 дней повтор не держит.
  it('a measure with a failed region keeps the number and allows a new measure', async () => {
    const versionId = await version();
    const [{ id }] = (await seed(versionId)).sections.flatMap((s) => s.keywords);
    const { normalized } = await db.seoKeyword.findUniqueOrThrow({ where: { id } });
    const svc = app.get(SeoCoreService);
    const measure = (hasFailedRegion: boolean) =>
      svc.writeBuild(
        versionId,
        [],
        new Prisma.Decimal(0),
        {},
        {
          volumes: new Map([[normalized, 40]]),
          volumeSource: 'dataforseo',
          gsc: null,
          hasFailedRegion,
        },
      );
    await measure(false);
    await expect(svc.isVolumeRecent(versionId)).resolves.toBe(true);
    await measure(true);
    await expect(svc.isVolumeRecent(versionId)).resolves.toBe(false);
    expect(await db.seoKeyword.findUniqueOrThrow({ where: { id } })).toMatchObject({
      volume: 40,
      volumeCheckedAt: null,
    });
  });

  // F09-8: еженедельный проход на настоящей базе — выборка, замок, запись колонок и новых строк.
  it('the weekly GSC pass updates a published version with a built core, pinned rows too, once a week', async () => {
    const versionId = await version();
    const draftId = await version();
    const core = await seed(versionId);
    await seed(draftId);
    await db.bookVersion.update({ where: { id: versionId }, data: { status: 'published' } });
    await db.bookVersion.update({ where: { id: draftId }, data: { status: 'draft' } });
    const pinned = find(core, 'Oblomov themes')!;
    await auth(http().patch(`/admin/seo-keywords/${pinned.id}`))
      .send({ target: 'main_faq' })
      .expect(200);
    // Ядра соседних тестов проходу не видны: иначе счётчик зависит от порядка тестов.
    await db.seoCore.updateMany({
      where: { bookVersionId: { notIn: [versionId, draftId] } },
      data: { gscSyncedAt: new Date() },
    });
    const before = await db.seoCore.findUniqueOrThrow({ where: { bookVersionId: versionId } });
    const query = (text: string) => ({
      query: text,
      page: 'https://bibliaris.com/en/book/x',
      impressions: 9,
      clicks: 2,
      position: 3.5,
    });
    const asked = jest
      .spyOn(app.get(GscClient), 'queriesForPages')
      .mockResolvedValue([query('oblomov themes'), query('oblomov weekly phrase')]);
    const keys = jest
      .spyOn(app.get(SeoProvidersConfig), 'gsc')
      .mockReturnValue({ clientEmail: 'e', privateKey: 'k', siteUrl: 'sc-domain:x' });
    try {
      const sync = app.get(SeoGscSyncService);
      const { signal } = new AbortController();
      await expect(sync.syncDue(signal)).resolves.toBe(1);
      await expect(sync.syncDue(signal)).resolves.toBe(0);
    } finally {
      asked.mockRestore();
      keys.mockRestore();
    }
    expect(await db.seoKeyword.findUniqueOrThrow({ where: { id: pinned.id } })).toMatchObject({
      target: 'main_faq',
      editorLocked: true,
      gscImpressions: 9,
      gscClicks: 2,
    });
    const added = await db.seoKeyword.findFirstOrThrow({
      where: { core: { bookVersionId: versionId }, normalized: 'oblomov weekly phrase' },
    });
    expect(added).toMatchObject({ origin: 'gsc', gscImpressions: 9, editorLocked: false });
    const after = await db.seoCore.findUniqueOrThrow({ where: { bookVersionId: versionId } });
    expect(after.gscSyncedAt).toBeInstanceOf(Date);
    expect(after.builtAt).toEqual(before.builtAt);
    expect(after.lastCostUsd).toEqual(before.lastCostUsd);
    const draft = await db.seoCore.findUniqueOrThrow({ where: { bookVersionId: draftId } });
    expect(draft.gscSyncedAt).toBeNull();
  });

  // `T244` (`LEGACY-520`): позиция 1.005 прежней строки при сборке (`writeBuild` -> `writeGscColumns`)
  // даёт 1.01, как во вставке новой строки.
  it('a build stores the GSC position 1.005 of an existing row as 1.01', async () => {
    const versionId = await version();
    const core = await seed(versionId);
    const svc = app.get(SeoCoreService);
    const input = await svc.buildInput(versionId);
    await svc.writeBuild(
      versionId,
      input.templates.map((t) => ({ ...t, origin: 'template' as const, tier: null, model: null })),
      new Prisma.Decimal('0'),
      {},
      {
        volumes: null,
        volumeSource: null,
        gsc: [
          {
            phrase: 'oblomov quotes',
            normalized: 'oblomov quotes',
            impressions: 5,
            clicks: 1,
            position: 1.005,
            hint: null,
          },
        ],
      },
    );
    const quotes = find(core, 'Oblomov quotes')!;
    expect(
      (await db.seoKeyword.findUniqueOrThrow({ where: { id: quotes.id } })).gscPosition?.toString(),
    ).toBe('1.01');
  });

  // `T244` (`LEGACY-520`): сырой замер GSC 1.005 проходит свод (`gscHits`) и запись еженедельного
  // прохода и даёт 1.01 и у прежней строки, и у новой.
  it('the weekly GSC pass stores a raw position 1.005 as 1.01 on existing and new rows', async () => {
    const versionId = await version();
    const core = await seed(versionId);
    await db.bookVersion.update({ where: { id: versionId }, data: { status: 'published' } });
    // проход видит только это ядро: чужие уже подтянуты
    await db.seoCore.updateMany({
      where: { bookVersionId: { not: versionId } },
      data: { gscSyncedAt: new Date() },
    });
    const row = (query: string) => ({
      query,
      page: 'https://bibliaris.com/en/book/x',
      impressions: 9,
      clicks: 2,
      position: 1.005,
    });
    const asked = jest
      .spyOn(app.get(GscClient), 'queriesForPages')
      .mockResolvedValue([row('oblomov themes'), row('oblomov rounding phrase')]);
    const keys = jest
      .spyOn(app.get(SeoProvidersConfig), 'gsc')
      .mockReturnValue({ clientEmail: 'e', privateKey: 'k', siteUrl: 'sc-domain:x' });
    try {
      await expect(app.get(SeoGscSyncService).syncDue(new AbortController().signal)).resolves.toBe(
        1,
      );
    } finally {
      asked.mockRestore();
      keys.mockRestore();
    }
    const themes = find(core, 'Oblomov themes')!;
    expect(
      (await db.seoKeyword.findUniqueOrThrow({ where: { id: themes.id } })).gscPosition?.toString(),
    ).toBe('1.01');
    const added = await db.seoKeyword.findFirstOrThrow({
      where: { core: { bookVersionId: versionId }, normalized: 'oblomov rounding phrase' },
    });
    expect(added.gscPosition?.toString()).toBe('1.01');
  });

  // X2 (решение `F09 | F09-4 круг 5`): запись хода прибавляет свою разницу трат к значению в базе —
  // прибавка старого исполнителя (W1) не затирается ни до, ни после записи нового; итог a + b.
  // Ход без ключа `providerCostUsd` (запущен до F09-4) — прибавка от нуля.
  it('the run write and the interrupted-step add sum up in either order', async () => {
    // у каждого хода своя версия и операция (ход один на версию, operationId уникален)
    const create = async (data: object) => {
      const versionId = await version();
      const op = await db.llmOperation.create({
        data: { kind: 'draft', limitUsd: 1, status: 'active', contentKind: 'seo_core_write' },
      });
      return db.contentDraft.create({
        data: {
          bookVersionId: versionId,
          kind: 'seo_core_write',
          status: 'building',
          language: 'en',
          operationId: op.id,
          data,
        },
      });
    };
    // numeric в тексте — «0.10»: сравнение числом, не строкой
    const costOf = async (id: string) =>
      new Prisma.Decimal(
        readSeoWriteData(
          (await db.contentDraft.findUniqueOrThrow({ where: { id } })).data,
        ).providerCostUsd,
      ).toString();
    const legacy = { step: 4, steps: [], rows: [], costUsd: '0' };

    // Новый исполнитель прочитал ход, старый прибавил 0.05, новый записал своё +0.05.
    const first = await create(legacy);
    const newOwner = { ...first };
    await addSeoRunProviderCost(db, first, new Prisma.Decimal('0.05'));
    await persistSeoRun(db, newOwner, { ...emptySeoWriteData(), step: 5, providerCostUsd: '0.05' });
    expect(await costOf(first.id)).toBe('0.1');

    // Обратный порядок: новый записал +0.05, затем старый прибавил 0.05.
    const second = await create(legacy);
    await persistSeoRun(
      db,
      { ...second },
      { ...emptySeoWriteData(), step: 5, providerCostUsd: '0.05' },
    );
    await addSeoRunProviderCost(db, second, new Prisma.Decimal('0.05'));
    expect(await costOf(second.id)).toBe('0.1');

    // Две записи одной задачей подряд разницу не удваивают; без ключа — прибавка от нуля.
    const third = await create(legacy);
    await addSeoRunProviderCost(db, { ...third }, new Prisma.Decimal('0.02'));
    const owner = { ...third };
    await persistSeoRun(db, owner, { ...emptySeoWriteData(), step: 5, providerCostUsd: '0.03' });
    await persistSeoRun(db, owner, { ...emptySeoWriteData(), step: 6, providerCostUsd: '0.03' });
    expect(await costOf(third.id)).toBe('0.05');
    expect(
      readSeoWriteData((await db.contentDraft.findUniqueOrThrow({ where: { id: third.id } })).data)
        .step,
    ).toBe(6);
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
    const sofa = await auth(http().post(`${base(versionId)}/keywords`))
      .send({ phrase: 'oblomov sofa', target: 'main_faq' })
      .expect(201);
    // Хвост F09-1 (B12, B13): ответы правки ядра — личные, как чтение: POST, bulk и PATCH тоже.
    for (const json of [
      await auth(http().get(base(versionId))).expect(200),
      sofa,
      await auth(http().post(`${base(versionId)}/keywords/bulk`))
        .send({ ids: [(sofa.body as Keyword).id], target: 'summary' })
        .expect(200),
      await auth(http().patch(`/admin/seo-keywords/${(sofa.body as Keyword).id}`))
        .send({ target: 'main_faq' })
        .expect(200),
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

  // Хвост F09-1 (LEGACY-108): отказ выгрузки — обычный JSON-отказ, личный и без имени файла.
  it('export.csv 404: a JSON refusal, private no-store, no file name', async () => {
    const res = await auth(http().get(`${base(randomUUID())}/export.csv`)).expect(404);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    // `no-store` — отказ не кешируется вовсе; `Vary` у отказов приложение не ставит (фаза «после»
    // интерцептора на ошибке не идёт), при `no-store` он ничего не решает.
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['content-disposition']).toBeUndefined();
    expect(res.body).toMatchObject({ statusCode: 404 });
  });

  // Хвост F09-1 (§5): PATCH и bulk на world_entity — сущность этой версии; уход с world_entity
  // снимает привязку; сущность другой версии — 404, строка не меняется.
  it('PATCH and bulk onto world_entity and away from it; an entity of another version is 404', async () => {
    const versionId = await version();
    const other = await version();
    await db.bookWorldEntity.create({
      data: { bookVersionId: other, key: 'only-there', type: 'character', name: 'Only There' },
    });
    const one = (
      await auth(http().post(`${base(versionId)}/keywords`))
        .send({ phrase: 'oblomov and stolz', target: 'main_faq' })
        .expect(201)
    ).body as Keyword;
    const two = (
      await auth(http().post(`${base(versionId)}/keywords`))
        .send({ phrase: 'stolz and olga', target: 'main_faq' })
        .expect(201)
    ).body as Keyword;

    const patched = await auth(http().patch(`/admin/seo-keywords/${one.id}`))
      .send({ target: 'world_entity', entityKey: 'stolz' })
      .expect(200);
    expect(patched.body).toMatchObject({
      target: 'world_entity',
      entity: { key: 'stolz' },
      intent: 'character',
      noPage: false,
    });
    await auth(http().post(`${base(versionId)}/keywords/bulk`))
      .send({ ids: [two.id], target: 'world_entity', entityKey: 'oblomov' })
      .expect(200);
    let core = (await auth(http().get(base(versionId))).expect(200)).body as Core;
    expect(find(core, 'stolz and olga')).toMatchObject({
      target: 'world_entity',
      entity: { key: 'oblomov' },
    });

    // сущность другой версии: 404 у обоих, место строк прежнее
    await auth(http().patch(`/admin/seo-keywords/${one.id}`))
      .send({ target: 'world_entity', entityKey: 'only-there' })
      .expect(404);
    await auth(http().post(`${base(versionId)}/keywords/bulk`))
      .send({ ids: [two.id], target: 'world_entity', entityKey: 'only-there' })
      .expect(404);
    core = (await auth(http().get(base(versionId))).expect(200)).body as Core;
    expect(find(core, 'oblomov and stolz')).toMatchObject({ entity: { key: 'stolz' } });
    expect(find(core, 'stolz and olga')).toMatchObject({ entity: { key: 'oblomov' } });

    // уход с world_entity: привязка снята, ключ в теле игнорируется
    const away = await auth(http().patch(`/admin/seo-keywords/${one.id}`))
      .send({ target: 'analysis', entityKey: 'stolz' })
      .expect(200);
    expect(away.body).toMatchObject({ target: 'analysis', entity: null });
    await auth(http().post(`${base(versionId)}/keywords/bulk`))
      .send({ ids: [two.id], target: 'world' })
      .expect(200);
    const rows = await db.seoKeyword.findMany({
      where: { id: { in: [one.id, two.id] } },
      select: { target: true, worldEntityId: true },
    });
    expect(rows.map((r) => r.worldEntityId)).toEqual([null, null]);
  });

  // F09-5 круг 2 (S8): отметка покрытия на настоящей базе. Строка вне разделов с текстом (`world`,
  // перенесённая PATCH в `excluded`; `main_faq` с `F09-7a` — раздел с текстом, пары FAQ `read`) и строка удалённой сущности (`worldEntityId` снят `SetNull`)
  // получают SQL NULL, а не JSON `null`; строка пересказа — отметку по принятому тексту.
  it('usage on the real base: SQL NULL outside text sections and for a deleted entity, the accepted summary marks its keys', async () => {
    const versionId = await version();
    const usage = app.get(SeoUsageService);
    const core = await db.seoCore.create({ data: { bookVersionId: versionId } });
    const stolz = await db.bookWorldEntity.findUniqueOrThrow({
      where: { bookVersionId_key: { bookVersionId: versionId, key: 'stolz' } },
      select: { id: true },
    });
    const stale = { found: true, exact: 1, primary: true, checkedAt: '2026-01-01T00:00:00.000Z' };
    const row = (
      phrase: string,
      target: 'world' | 'summary' | 'world_entity',
      extra: Partial<Prisma.SeoKeywordUncheckedCreateInput> = {},
    ) =>
      db.seoKeyword.create({
        data: {
          coreId: core.id,
          phrase,
          normalized: phrase,
          target,
          intent: 'plot',
          origin: 'manual',
          usage: stale,
          ...extra,
        },
        select: { id: true },
      });
    const world = await row('oblomov', 'world');
    const moved = await row('oblomov dressing gown', 'summary');
    const sofa = await row('oblomov sofa', 'summary', { usage: Prisma.DbNull });
    const absent = await row('stolz', 'summary', { usage: Prisma.DbNull });
    const orphan = await row('andrei stolz', 'world_entity', { worldEntityId: stolz.id });
    await db.bookWorldEntity.delete({ where: { id: stolz.id } });
    await db.bookSummary.create({
      data: { bookVersionId: versionId, summary: '<p>Oblomov lies on his sofa all day.</p>' },
    });
    const cleared = [world.id, moved.id, orphan.id];

    /** id строк, у которых `usage` — SQL NULL (а не JSON `null`). */
    const sqlNull = async (ids: string[]) =>
      (
        await db.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "SeoKeyword" WHERE "id" IN (${Prisma.join(ids)}) AND "usage" IS NULL`
      )
        .map((r) => r.id)
        .sort();
    const usageOf = async (id: string) =>
      (await db.seoKeyword.findUniqueOrThrow({ where: { id }, select: { usage: true } })).usage;
    const expectMarks = async () => {
      expect(await sqlNull(cleared)).toEqual([...cleared].sort());
      expect(
        await db.seoKeyword.count({
          where: { id: { in: cleared }, usage: { equals: Prisma.DbNull } },
        }),
      ).toBe(3);
      expect(
        await db.seoKeyword.count({
          where: { id: { in: cleared }, usage: { equals: Prisma.JsonNull } },
        }),
      ).toBe(0);
      expect(await usageOf(sofa.id)).toEqual({
        found: true,
        exact: 0,
        primary: true,
        checkedAt: expect.any(String) as unknown,
      });
      expect(await usageOf(absent.id)).toMatchObject({ found: false, exact: 0, primary: true });
      expect(await db.seoKeyword.findUniqueOrThrow({ where: { id: orphan.id } })).toMatchObject({
        target: 'world_entity',
        worldEntityId: null,
      });
    };

    // путь ручки: PATCH переносит строку в `excluded`, пересчёт всех разделов идёт после записи
    await auth(http().patch(`/admin/seo-keywords/${moved.id}`))
      .send({ target: 'excluded' })
      .expect(200);
    await expectMarks();

    // F09-6 (решение `F09 | F09-5` Q8): отметка — в ответе ручки ядра для колонки «Usage»; вне
    // разделов с текстом (`world`, `excluded`) — `null`.
    const read = await auth(http().get(base(versionId))).expect(200);
    const usageById = new Map(
      (
        read.body as { sections: Array<{ keywords: Array<{ id: string; usage: unknown }> }> }
      ).sections
        .flatMap((x) => x.keywords)
        .map((k) => [k.id, k.usage] as const),
    );
    expect(usageById.get(sofa.id)).toMatchObject({ found: true, exact: 0, primary: true });
    expect(usageById.get(absent.id)).toMatchObject({ found: false, primary: true });
    expect(usageById.get(world.id)).toBeNull();
    expect(usageById.get(moved.id)).toBeNull();

    // тот же пересчёт без обёртки сбоя: ошибка базы здесь не глушится в лог
    await db.seoKeyword.updateMany({ where: { id: { in: cleared } }, data: { usage: stale } });
    expect(await sqlNull(cleared)).toEqual([]);
    await usage.refreshAll(versionId);
    await expectMarks();

    // пересчёт одного раздела мира без ключей у живых сущностей тоже снимает отметку удалённой
    await db.seoKeyword.update({ where: { id: orphan.id }, data: { usage: stale } });
    await usage.refresh(versionId, 'world_entity');
    expect(await sqlNull([orphan.id])).toEqual([orphan.id]);
  });

  // F09-9 п.9: мета версии сохранена — ключи `main_meta` отмечены уже в ответе ручки ядра.
  it('saving the SEO meta of a version marks its main_meta keywords', async () => {
    const versionId = await version();
    const core = await db.seoCore.create({ data: { bookVersionId: versionId } });
    for (const phrase of ['oblomov sofa', 'stolz']) {
      await db.seoKeyword.create({
        data: {
          coreId: core.id,
          phrase,
          normalized: phrase,
          target: 'main_meta',
          intent: 'find',
          origin: 'manual',
        },
      });
    }
    const marks = async () =>
      new Map(
        (
          await db.seoKeyword.findMany({
            where: { coreId: core.id },
            select: { phrase: true, usage: true },
          })
        ).map((k) => [k.phrase, k.usage] as const),
      );
    await auth(http().put(`/versions/${versionId}/seo`))
      .send({ metaTitle: 'Oblomov and his sofa', metaDescription: 'A novel.' })
      .expect(200);
    for (let i = 0; i < 100 && (await marks()).get('stolz') === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const after = await marks();
    expect(after.get('oblomov sofa')).toMatchObject({ found: true, exact: 0, primary: true });
    expect(after.get('stolz')).toMatchObject({ found: false, exact: 0, primary: true });
  });

  // `LEGACY-511`: сборка ядра держит замок - сохранение пересказа отвечает, отметка доходит потом.
  it('a summary save does not wait for the core lock, the mark lands after it is released', async () => {
    const versionId = await version();
    const core = await db.seoCore.create({ data: { bookVersionId: versionId } });
    const { id } = await db.seoKeyword.create({
      data: {
        coreId: core.id,
        phrase: 'oblomov sofa',
        normalized: 'oblomov sofa',
        target: 'summary',
        intent: 'plot',
        origin: 'manual',
      },
      select: { id: true },
    });
    const usageOf = async () =>
      (await db.seoKeyword.findUniqueOrThrow({ where: { id }, select: { usage: true } })).usage;
    await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "SeoCore" WHERE "id" = ${core.id} FOR UPDATE`;
        // Ответ пришёл, пока замок держит эта транзакция: ждал бы замка - не пришёл бы вовсе.
        await auth(http().put(`/versions/${versionId}/summary`))
          .send({ summary: '<p>Oblomov lies on his sofa all day.</p>' })
          .expect(200);
        expect(await usageOf()).toBeNull();
      },
      { timeout: 20_000 },
    );
    for (let i = 0; i < 100 && (await usageOf()) === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await usageOf()).toMatchObject({ found: true, primary: true });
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
