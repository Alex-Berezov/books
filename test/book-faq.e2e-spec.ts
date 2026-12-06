/* eslint-disable @typescript-eslint/no-unsafe-member-access -- тело ответа supertest типизировано как any */
import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Language, RoleName } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { WorldMentionsSchedulerService } from '../src/modules/book-world/world-mentions-scheduler.service';
import { httpServerOf } from './http-server';
import { createBookFixture } from './helpers/book-fixture';
import { grantStaffRoles } from './helpers/staff-roles';

/**
 * F09-7a: блок «Вопросы о книге» (`tech.md` §8; решение арбитра `F09 | F09-7a`).
 *
 * - Публичный обзор книги отдаёт у версии `editorialFaq` — только пары `read`, по позиции, ровно
 *   три поля (`question`, `answer`, `isSpoiler`): ни `id`, ни `origin`, ни `keywordIds` (Q1, Q3).
 * - Неопубликованная версия с парой `read` в публичный обзор не попадает вовсе.
 * - Ручки админки: аноним 401, пользователь без роли 403, `content_manager` проходит; ручная пара
 *   сразу `read` (Q5), 13-я — 409 (Q9), чужие ключи — 400, удаление — 204 с плотными позициями.
 *
 * `reader-bootstrap` версий не отдаёт и идёт мимо `getOverview` — пар FAQ там нет по построению.
 */
describe('Book FAQ e2e (F09-7a)', () => {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let app: INestApplication;
  let db: PrismaService;
  const tokens: Record<'admin' | 'cm' | 'user', string> = { admin: '', cm: '', user: '' };

  const http = () => request(httpServerOf(app));
  const auth = (r: request.Test, who: keyof typeof tokens = 'admin') =>
    r.set('Authorization', `Bearer ${tokens[who]}`);

  /** Книга с версиями заданных языков и статусов; слаг версии — общий на книгу. */
  const book = async (versions: Array<{ language: Language; published: boolean }>) => {
    const slug = `faq-${stamp}-${randomUUID().slice(0, 8)}`;
    const created = await createBookFixture(db, slug);
    const ids: Record<string, string> = {};
    for (const { language, published } of versions) {
      const v = await db.bookVersion.create({
        data: {
          bookId: created.id,
          language,
          slug,
          title: 'Oblomov',
          author: 'Ivan Goncharov',
          description: 'Desc',
          coverImageUrl: 'https://example.com/c.jpg',
          type: 'text',
          isFree: true,
          status: published ? 'published' : 'draft',
        },
      });
      ids[language] = v.id;
    }
    return { slug, ids };
  };

  const pair = (
    bookVersionId: string,
    position: number,
    over: {
      status?: 'draft' | 'read';
      isSpoiler?: boolean;
      keywordIds?: string[];
      question?: string;
    } = {},
  ) =>
    db.faqItem.create({
      data: {
        bookVersionId,
        position,
        question: over.question ?? `Question ${position}?`,
        answer: `Answer ${position}.`,
        isSpoiler: over.isSpoiler ?? false,
        status: over.status ?? 'read',
        origin: 'llm',
        keywordIds: over.keywordIds ?? [],
      },
    });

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
      admin: `f097-admin-${stamp}@test.com`,
      cm: `f097-cm-${stamp}@test.com`,
      user: `f097-user-${stamp}@test.com`,
    };
    for (const email of Object.values(emails)) {
      await http().post('/auth/register').send({ email, password: 'password123' }).expect(201);
    }
    await grantStaffRoles(app, emails.admin);
    await grantStaffRoles(app, emails.cm, [RoleName.content_manager]);
    for (const who of ['admin', 'cm', 'user'] as const) {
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

  describe('public overview: editorialFaq', () => {
    it('only read pairs, by position, exactly question/answer/isSpoiler', async () => {
      const { slug, ids } = await book([{ language: Language.en, published: true }]);
      const keywordId = randomUUID();
      await pair(ids.en, 2, { isSpoiler: true, keywordIds: [keywordId] });
      await pair(ids.en, 1, { status: 'draft' });
      await pair(ids.en, 0);

      const res = await http().get(`/en/books/${slug}/overview`).expect(200);
      const versions = res.body.versions as Array<{ language: string; editorialFaq: unknown[] }>;
      const en = versions.find((v) => v.language === 'en');
      expect(en?.editorialFaq).toEqual([
        { question: 'Question 0?', answer: 'Answer 0.', isSpoiler: false },
        { question: 'Question 2?', answer: 'Answer 2.', isSpoiler: true },
      ]);
      for (const item of en?.editorialFaq ?? []) {
        expect(Object.keys(item as object).sort()).toEqual(['answer', 'isSpoiler', 'question']);
      }
      // Ни id ключей, ни сырое имя связи в тело не уходят.
      expect(JSON.stringify(res.body)).not.toContain(keywordId);
      expect(en).not.toHaveProperty('faqItems');
    });

    it('a version without pairs gets an empty array', async () => {
      const { slug } = await book([{ language: Language.en, published: true }]);
      const res = await http().get(`/en/books/${slug}/overview`).expect(200);
      expect(res.body.versions[0].editorialFaq).toEqual([]);
    });

    it('a read pair of an unpublished version is not in the public overview', async () => {
      const { slug, ids } = await book([
        { language: Language.en, published: true },
        { language: Language.ru, published: false },
      ]);
      await pair(ids.ru, 0, { question: `Draft version question ${stamp}?` });

      const statuses: number[] = [];
      for (const lang of ['en', 'ru']) {
        const res = await http().get(`/${lang}/books/${slug}/overview`);
        statuses.push(res.status);
        // Язык без опубликованной версии — 404 без тела книги; иначе — обзор без версии `ru`.
        expect([200, 404]).toContain(res.status);
        expect(JSON.stringify(res.body)).not.toContain(`Draft version question ${stamp}?`);
        if (res.status === 200) {
          const versions = res.body.versions as Array<{ id: string }>;
          expect(versions.map((v) => v.id)).not.toContain(ids.ru);
        }
      }
      expect(statuses[0]).toBe(200);
      const en = await http().get(`/en/books/${slug}/overview`).expect(200);
      expect(en.body.versions[0].editorialFaq).toEqual([]);
    });
  });

  describe('admin routes', () => {
    it('access: no token 401, user 403, content manager allowed', async () => {
      const { ids } = await book([{ language: Language.en, published: true }]);
      const itemId = (await pair(ids.en, 0, { status: 'draft' })).id;
      const base = `/admin/versions/${ids.en}/faq`;
      const routes: Array<['get' | 'post' | 'put' | 'patch' | 'delete', string]> = [
        ['get', base],
        ['post', base],
        ['put', `${base}/order`],
        ['patch', `/admin/faq-items/${itemId}`],
        ['delete', `/admin/faq-items/${itemId}`],
        ['post', `/admin/faq-items/${itemId}/read`],
      ];
      for (const [method, url] of routes) {
        await http()[method](url).expect(401);
        await auth(http()[method](url), 'user').expect(403);
      }
      await auth(http().get(base), 'cm').expect(200);
      await auth(http().post(`/admin/faq-items/${itemId}/read`), 'cm').expect(200);
      await auth(http().patch(`/admin/faq-items/${itemId}`), 'cm')
        .send({ isSpoiler: true })
        .expect(200);
      await auth(http().put(`${base}/order`), 'cm')
        .send({ ids: [itemId] })
        .expect(200);
      await auth(http().post(base), 'cm').send({ question: 'Q?', answer: 'A.' }).expect(201);
      await auth(http().delete(`/admin/faq-items/${itemId}`), 'cm').expect(204);
    });

    it('editor pair is read at once and visible; 13th is 409; foreign keys 400', async () => {
      const { slug, ids } = await book([{ language: Language.en, published: true }]);
      const base = `/admin/versions/${ids.en}/faq`;
      const created = await auth(http().post(base))
        .send({ question: 'Who is Stolz?', answer: 'A friend.' })
        .expect(201);
      expect(created.body).toMatchObject({ status: 'read', origin: 'editor', position: 0 });

      const overview = await http().get(`/en/books/${slug}/overview`).expect(200);
      expect(overview.body.versions[0].editorialFaq).toEqual([
        { question: 'Who is Stolz?', answer: 'A friend.', isSpoiler: false },
      ]);

      await auth(http().post(base))
        .send({ question: 'Q?', answer: 'A.', keywordIds: [randomUUID()] })
        .expect(400);

      for (let n = 1; n < 12; n++) {
        await auth(http().post(base))
          .send({ question: `Q${n}?`, answer: 'A.' })
          .expect(201);
      }
      await auth(http().post(base)).send({ question: 'Q13?', answer: 'A.' }).expect(409);
      const list = await auth(http().get(base)).expect(200);
      expect((list.body as unknown[]).length).toBe(12);
    });

    /**
     * Замок пар версии (`lockBookFaq`): два параллельных добавления к одиннадцати парам. Без замка
     * оба читают счёт 11 при `READ COMMITTED` и оба пишут позицию 11 — тринадцать пар с дублем
     * позиции. Несколько версий подряд: одна гонка может разойтись по времени и пройти случайно.
     */
    it('two parallel POSTs to 11 pairs: one 201, one 409, 12 pairs at positions 0..11', async () => {
      for (let round = 0; round < 5; round++) {
        const { ids } = await book([{ language: Language.en, published: true }]);
        for (let n = 0; n < 11; n++) await pair(ids.en, n);
        const base = `/admin/versions/${ids.en}/faq`;
        const statuses = (
          await Promise.all(
            ['A', 'B'].map((tag) =>
              auth(http().post(base)).send({ question: `Race ${tag}?`, answer: 'A.' }),
            ),
          )
        )
          .map((r) => r.status)
          .sort();
        expect(statuses).toEqual([201, 409]);
        const rows = await db.faqItem.findMany({
          where: { bookVersionId: ids.en },
          select: { position: true },
          orderBy: { position: 'asc' },
        });
        expect(rows.map((r) => r.position)).toEqual(Array.from({ length: 12 }, (_, i) => i));
      }
    });

    it.each([
      { question: '   ', answer: 'A.' },
      { question: 'Q?', answer: ' 	 ' },
    ])('POST %j (blank after trim) is 400 and nothing is written', async (body) => {
      const { ids } = await book([{ language: Language.en, published: true }]);
      await auth(http().post(`/admin/versions/${ids.en}/faq`))
        .send(body)
        .expect(400);
      expect(await db.faqItem.count({ where: { bookVersionId: ids.en } })).toBe(0);
    });

    it('POST trims the question and the answer before writing', async () => {
      const { ids } = await book([{ language: Language.en, published: true }]);
      const created = await auth(http().post(`/admin/versions/${ids.en}/faq`))
        .send({ question: '  Who is Stolz?  ', answer: ' A friend. ' })
        .expect(201);
      expect(created.body).toMatchObject({ question: 'Who is Stolz?', answer: 'A friend.' });
    });

    it('PATCH keeps the status; DELETE makes positions dense; order needs the full set', async () => {
      const { ids } = await book([{ language: Language.en, published: true }]);
      const base = `/admin/versions/${ids.en}/faq`;
      const a = await pair(ids.en, 0, { status: 'draft' });
      const b = await pair(ids.en, 1);
      const c = await pair(ids.en, 2);

      const patched = await auth(http().patch(`/admin/faq-items/${a.id}`))
        .send({ answer: 'Edited.' })
        .expect(200);
      expect(patched.body).toMatchObject({ status: 'draft', origin: 'llm', answer: 'Edited.' });
      await auth(http().patch(`/admin/faq-items/${a.id}`))
        .send({ status: 'read' })
        .expect(400);

      await auth(http().put(`${base}/order`))
        .send({ ids: [c.id, a.id] })
        .expect(400);
      const ordered = await auth(http().put(`${base}/order`))
        .send({ ids: [c.id, a.id, b.id] })
        .expect(200);
      expect((ordered.body as Array<{ id: string }>).map((r) => r.id)).toEqual([c.id, a.id, b.id]);

      await auth(http().delete(`/admin/faq-items/${a.id}`)).expect(204);
      const list = await auth(http().get(base)).expect(200);
      expect(
        (list.body as Array<{ id: string; position: number }>).map((r) => [r.id, r.position]),
      ).toEqual([
        [c.id, 0],
        [b.id, 1],
      ]);
    });

    it.each([
      { question: null },
      { answer: '' },
      { question: '   ' },
      { answer: '  ' },
      { keywordIds: null },
    ])('PATCH %j is 400 and the pair is unchanged', async (body) => {
      const { ids } = await book([{ language: Language.en, published: true }]);
      const a = await pair(ids.en, 0, { status: 'draft' });
      await auth(http().patch(`/admin/faq-items/${a.id}`))
        .send(body)
        .expect(400);
      const stored = await db.faqItem.findUniqueOrThrow({ where: { id: a.id } });
      expect(stored).toMatchObject({ question: 'Question 0?', answer: 'Answer 0.' });
      expect(stored.keywordIds).toEqual([]);
    });

    // F09-7b круг 3: шаг записи хода заменяет черновики модели — их правка и «прочитано», пока запись
    // впереди, 409 с кодом; ход после записи (шаг 4) и ручные пары не мешают.
    it('a Write FAQ run ahead of save: PATCH and read of a model draft are 409 SEO_FAQ_RUN_BUILDING', async () => {
      const { ids } = await book([{ language: Language.en, published: true }]);
      const draft = await pair(ids.en, 0, { status: 'draft' });
      const read = await pair(ids.en, 1);
      let op: { id: string } | undefined;
      let run: { id: string } | undefined;
      try {
        op = await db.llmOperation.create({
          data: { kind: 'draft', limitUsd: 1, status: 'active', contentKind: 'faq_write' },
        });
        const steps = ['write', 'review', 'save'].map((name) => ({
          name,
          status: 'pending',
          note: null,
        }));
        run = await db.contentDraft.create({
          data: {
            bookVersionId: ids.en,
            kind: 'faq_write',
            status: 'building',
            language: 'en',
            operationId: op.id,
            data: { step: 1, steps, candidates: [], dropped: [], written: null, costUsd: '0' },
          },
        });

        const patched = await auth(http().patch(`/admin/faq-items/${draft.id}`), 'cm')
          .send({ answer: 'Edited.' })
          .expect(409);
        expect(patched.body).toMatchObject({ code: 'SEO_FAQ_RUN_BUILDING' });
        const marked = await auth(http().post(`/admin/faq-items/${draft.id}/read`)).expect(409);
        expect(marked.body).toMatchObject({ code: 'SEO_FAQ_RUN_BUILDING' });
        expect(await db.faqItem.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({
          answer: 'Answer 0.',
          status: 'draft',
        });
        await auth(http().patch(`/admin/faq-items/${read.id}`))
          .send({ answer: 'Read edited.' })
          .expect(200);
        const editorDraft = await db.faqItem.create({
          data: {
            bookVersionId: ids.en,
            position: 2,
            question: 'Editor draft?',
            answer: 'Draft.',
            isSpoiler: false,
            status: 'draft',
            origin: 'editor',
            keywordIds: [],
          },
        });
        await auth(http().patch(`/admin/faq-items/${editorDraft.id}`), 'cm')
          .send({ answer: 'Editor edited.' })
          .expect(200);

        await db.contentDraft.update({
          where: { id: run.id },
          data: { data: { step: 4, steps, candidates: [], dropped: [], written: 0, costUsd: '0' } },
        });
        await auth(http().patch(`/admin/faq-items/${draft.id}`))
          .send({ answer: 'Edited.' })
          .expect(200);
        await auth(http().post(`/admin/faq-items/${draft.id}/read`)).expect(200);
      } finally {
        // Общая база e2e: строящийся ход и живая операция не остаются другим спекам.
        if (run) {
          await db.contentDraft.update({ where: { id: run.id }, data: { status: 'discarded' } });
        }
        if (op) {
          await db.llmOperation.update({ where: { id: op.id }, data: { status: 'cancelled' } });
        }
      }
    });

    it('draft pair -> read -> in editorialFaq; DELETE of the read pair -> gone from it', async () => {
      const { slug, ids } = await book([{ language: Language.en, published: true }]);
      const draft = await pair(ids.en, 0, { status: 'draft', question: 'Why the sofa?' });
      const faqOf = async () => {
        const res = await http().get(`/en/books/${slug}/overview`).expect(200);
        return res.body.versions[0].editorialFaq as Array<{ question: string }>;
      };

      expect(await faqOf()).toEqual([]);
      const read = await auth(http().post(`/admin/faq-items/${draft.id}/read`)).expect(200);
      expect(read.body).toMatchObject({ id: draft.id, status: 'read' });
      expect(await faqOf()).toEqual([
        { question: 'Why the sofa?', answer: 'Answer 0.', isSpoiler: false },
      ]);

      await auth(http().delete(`/admin/faq-items/${draft.id}`)).expect(204);
      expect(await faqOf()).toEqual([]);
    });
  });

  /**
   * Правило X01: Prisma не оборачивает файл миграции в транзакцию — выкат, оборванный на внешнем
   * ключе, оставит типы и таблицу, и повтор `migrate deploy` без идемпотентного SQL упал бы на
   * `42710 already exists`. База воркера уже размечена всеми миграциями: второй прогон того же
   * файла обязан пройти и ничего не поменять (как `seo-core-migration.e2e-spec.ts`).
   */
  describe('migration 20261205090000_f09_faq', () => {
    it('re-applies on a migrated database without an error', async () => {
      const sql = readFileSync(
        join(__dirname, '../prisma/migrations/20261205090000_f09_faq/migration.sql'),
        'utf-8',
      );
      const client = new Client({ connectionString: process.env.DATABASE_URL });
      await client.connect();
      try {
        await client.query(sql);
        const { rows } = await client.query<{ count: string }>(
          `SELECT count(*) FROM pg_constraint WHERE conname = 'FaqItem_bookVersionId_fkey'`,
        );
        expect(rows[0].count).toBe('1');
      } finally {
        await client.end();
      }
    });
  });
});
