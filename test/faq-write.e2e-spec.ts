/* eslint-disable @typescript-eslint/no-unsafe-member-access -- тело ответа supertest типизировано как any */
import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Language, RoleName } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { WorldMentionsSchedulerService } from '../src/modules/book-world/world-mentions-scheduler.service';
import { httpServerOf } from './http-server';
import { createBookFixture } from './helpers/book-fixture';
import { grantStaffRoles } from './helpers/staff-roles';

/**
 * F09-7a: маршруты хода «Write FAQ» (`versions/:id/drafts/faq_write`; решение арбитра `F09 | F09-7a`
 * Q4, Q7, Q9): только `admin` — аноним 401, `content_manager` 403; пустой `main_faq` — 409
 * `SEO_FAQ_NO_KEYWORDS`, нет ни пересказа, ни анализа — 409 `SEO_FAQ_NO_SOURCE`; оба отказа — до
 * операции, и на оценке, и на старте.
 */
describe('FAQ run e2e (F09-7a)', () => {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let app: INestApplication;
  let db: PrismaService;
  const tokens: Record<'admin' | 'cm', string> = { admin: '', cm: '' };

  const http = () => request(httpServerOf(app));
  const auth = (r: request.Test, who: keyof typeof tokens = 'admin') =>
    r.set('Authorization', `Bearer ${tokens[who]}`);
  const drafts = (versionId: string) => `/admin/versions/${versionId}/drafts/faq_write`;

  const version = async () => {
    const book = await createBookFixture(db, `faq-write-${stamp}-${randomUUID().slice(0, 8)}`);
    const v = await db.bookVersion.create({
      data: {
        bookId: book.id,
        language: Language.en,
        title: 'Oblomov',
        author: 'Ivan Goncharov',
        description: 'Desc',
        coverImageUrl: 'https://example.com/c.jpg',
        type: 'text',
        isFree: true,
        status: 'published',
      },
    });
    return v.id;
  };

  const addFaqKeyword = async (versionId: string) => {
    await auth(http().post(`/admin/versions/${versionId}/seo-core/keywords`))
      .send({ phrase: 'why does oblomov lie on the sofa', target: 'main_faq' })
      .expect(201);
  };

  /** Оценка и старт отказывают одним кодом 409; операция не открыта. */
  const expectRefused = async (versionId: string, code: string) => {
    const estimate = await auth(http().get(`${drafts(versionId)}/estimate`)).expect(409);
    expect(estimate.body.code).toBe(code);
    const previousKey = process.env.OPENROUTER_API_KEY;
    // Старт проверяет ключ OpenRouter раньше опоры: без ключа был бы 503, а не отказ хода.
    process.env.OPENROUTER_API_KEY = 'sk-or-e2e-fake-key';
    try {
      const start = await auth(http().post(drafts(versionId)))
        .send({})
        .expect(409);
      expect(start.body.code).toBe(code);
    } finally {
      if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previousKey;
    }
    expect(await db.llmOperation.count({ where: { bookVersionId: versionId } })).toBe(0);
    expect(
      await db.contentDraft.count({ where: { bookVersionId: versionId, kind: 'faq_write' } }),
    ).toBe(0);
  };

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
      admin: `f097a-run-admin-${stamp}@test.com`,
      cm: `f097a-run-cm-${stamp}@test.com`,
    };
    for (const email of Object.values(emails)) {
      await http().post('/auth/register').send({ email, password: 'password123' }).expect(201);
    }
    await grantStaffRoles(app, emails.admin);
    await grantStaffRoles(app, emails.cm, [RoleName.content_manager]);
    for (const who of ['admin', 'cm'] as const) {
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

  it('access: anonymous 401, content manager 403, admin reads the empty state', async () => {
    const versionId = await version();
    for (const [method, url] of [
      ['get', drafts(versionId)],
      ['get', `${drafts(versionId)}/estimate`],
      ['post', drafts(versionId)],
    ] as const) {
      await http()[method](url).expect(401);
      await auth(http()[method](url), 'cm').expect(403);
    }
    expect((await auth(http().get(drafts(versionId))).expect(200)).body).toEqual({ draft: null });
  });

  it('an empty main_faq section is 409 SEO_FAQ_NO_KEYWORDS before any operation', async () => {
    const versionId = await version();
    await db.bookSummarySection.create({
      data: {
        bookVersionId: versionId,
        number: 1,
        title: 'Morning',
        text: '<p>Ilya Ilyich lies on the sofa in his dressing gown.</p>',
      },
    });
    await expectRefused(versionId, 'SEO_FAQ_NO_KEYWORDS');
  });

  it('no summary and no analysis is 409 SEO_FAQ_NO_SOURCE before any operation', async () => {
    const versionId = await version();
    await addFaqKeyword(versionId);
    await expectRefused(versionId, 'SEO_FAQ_NO_SOURCE');
  });

  it('a version that does not exist is 404', async () => {
    await auth(http().get(`${drafts(randomUUID())}/estimate`)).expect(404);
  });
});
