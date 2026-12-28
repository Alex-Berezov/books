import { randomUUID } from 'crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { SlugRedirectService } from '../src/modules/slug-redirect/slug-redirect.service';
import { cleanupBookWithRights, createBookWithRights } from './helpers/book-with-rights';
import { grantStaffRoles } from './helpers/staff-roles';

/**
 * LEGACY-062. Слаг таксономии — индексируемый публичный URL, и до этой правки
 * `update()` перезаписывал его на месте: прошлое значение исчезало без следа, старый
 * адрес немедленно начинал отдавать 404, накопленные поисковые сигналы не переносились.
 *
 * Проверки идут на настоящей базе: дефекты этого класса живут в форме запроса и в
 * порядке шагов внутри транзакции, а не в логике вокруг них.
 */
describe('Slug redirects (LEGACY-062) e2e', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redirects: SlugRedirectService;
  let adminAccess: string;

  const http = (): import('http').Server => app.getHttpServer() as import('http').Server;
  const stamp = Date.now();

  /**
   * Книги заводятся фикстурой прав, а часть посадок им слаг **меняет** — то есть
   * `cleanupBookWithRights` по исходному слагу книгу уже не найдёт. Поэтому
   * запоминается и id (по нему удаляется сама книга), и исходный слаг — ключ,
   * под которым фикстура запомнила id-шники прав (`LEGACY-200`: до 08.09.2026 они
   * выводились из слага литералом, теперь лежат в реестре фикстуры под тем же ключом).
   */
  const createdBooks: { fixtureSlug: string; id: string }[] = [];
  const createdPageIds: string[] = [];
  const createdAuthorIds: string[] = [];

  const newBook = async (fixtureSlug: string): Promise<string> => {
    const created = await createBookWithRights(prisma, fixtureSlug);
    createdBooks.push({ fixtureSlug, id: created.book.id });
    return created.book.id;
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    redirects = moduleRef.get(SlugRedirectService);
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();

    const password = 'password123';
    const reg = await request(http())
      .post('/auth/register')
      .send({ email: 'admin@example.com', password });
    if (reg.status === 201) {
      adminAccess = (reg.body as { accessToken: string }).accessToken;
    } else {
      const login = await request(http())
        .post('/auth/login')
        .send({ email: 'admin@example.com', password })
        .expect(200);
      adminAccess = (login.body as { accessToken: string }).accessToken;
    }
    await grantStaffRoles(app, 'admin@example.com');
  });

  afterAll(async () => {
    await prisma.slugRedirect.deleteMany({ where: { oldSlug: { contains: `sr-${stamp}` } } });
    if (createdPageIds.length > 0) {
      await prisma.page.deleteMany({ where: { id: { in: createdPageIds } } });
    }
    if (createdAuthorIds.length > 0) {
      await prisma.author.deleteMany({ where: { id: { in: createdAuthorIds } } });
    }
    for (const book of createdBooks) {
      await prisma.bookVersion.deleteMany({ where: { bookId: book.id } });
      await prisma.book.deleteMany({ where: { id: book.id } });
      await cleanupBookWithRights(prisma, book.fixtureSlug);
    }
    await app.close();
  });

  it('records a redirect when a category translation slug changes', async () => {
    const created = await request(http())
      .post('/categories')
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ type: 'genre', name: `SR ${stamp}`, slug: `sr-${stamp}-base`, key: `sr-${stamp}` })
      .expect(201);
    const categoryId = (created.body as { id: string }).id;

    await request(http())
      .post(`/categories/${categoryId}/translations`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ language: 'en', name: 'Old name', slug: `sr-${stamp}-old` })
      .expect(201);

    await request(http())
      .patch(`/categories/${categoryId}/translations/en`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ slug: `sr-${stamp}-new` })
      .expect(200);

    const resolved = await redirects.resolve('category', 'en', `sr-${stamp}-old`);
    expect(resolved).toBe(`sr-${stamp}-new`);

    // Публичный маршрут отдаёт то же самое — им пользуется фронт при 404.
    const res = await request(http())
      .get(`/en/slug-redirect?entityType=category&slug=sr-${stamp}-old`)
      .expect(200);
    expect((res.body as { newSlug: string | null }).newSlug).toBe(`sr-${stamp}-new`);

    await prisma.categoryTranslation.deleteMany({ where: { categoryId } });
    await prisma.category.delete({ where: { id: categoryId } });
  });

  it('answers newSlug: null for a slug nobody retired', async () => {
    // Не 404: отсутствие редиректа не должно быть неотличимо от отказа сети.
    const res = await request(http())
      .get(`/en/slug-redirect?entityType=category&slug=never-existed-${stamp}`)
      .expect(200);
    expect((res.body as { newSlug: string | null }).newSlug).toBeNull();
  });

  it('collapses a chain so an old address needs one hop, not two', async () => {
    // A→B, затем B→C. Без схлопывания браузер шёл бы A→B→C, а Google учитывает
    // ограниченное число звеньев.
    await redirects.record({
      entityType: 'tag',
      language: 'en',
      oldSlug: `sr-${stamp}-a`,
      newSlug: `sr-${stamp}-b`,
    });
    await redirects.record({
      entityType: 'tag',
      language: 'en',
      oldSlug: `sr-${stamp}-b`,
      newSlug: `sr-${stamp}-c`,
    });

    expect(await redirects.resolve('tag', 'en', `sr-${stamp}-a`)).toBe(`sr-${stamp}-c`);
    expect(await redirects.resolve('tag', 'en', `sr-${stamp}-b`)).toBe(`sr-${stamp}-c`);
  });

  it('never leaves a redirect pointing at itself when a slug is swapped back', async () => {
    // A→B, затем B→A. Наивная реализация оставила бы A→A — бесконечный переход.
    await redirects.record({
      entityType: 'tag',
      language: 'ru',
      oldSlug: `sr-${stamp}-x`,
      newSlug: `sr-${stamp}-y`,
    });
    await redirects.record({
      entityType: 'tag',
      language: 'ru',
      oldSlug: `sr-${stamp}-y`,
      newSlug: `sr-${stamp}-x`,
    });

    const selfPointing = await prisma.slugRedirect.findMany({
      where: { entityType: 'tag', language: 'ru', oldSlug: { contains: `sr-${stamp}` } },
    });
    for (const row of selfPointing) expect(row.oldSlug).not.toBe(row.newSlug);

    // Адрес, снова ставший живым, никуда не уводит.
    expect(await redirects.resolve('tag', 'ru', `sr-${stamp}-x`)).toBeNull();
  });

  /**
   * Базовый слаг — отдельный путь, и его легко было пропустить: редиректы сначала
   * писались только для переводов. Между тем именно базовый слаг правит
   * `CategoryModal`, а публичный URL резолвится по слагу перевода **с фолбэком на
   * базовый** — то есть его смена ломает адрес во всех языках сразу.
   */
  it('records a redirect for every language when the base slug changes', async () => {
    const created = await request(http())
      .post('/categories')
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({
        type: 'collection',
        name: `SR base ${stamp}`,
        slug: `sr-${stamp}-base-old`,
        key: `sr-${stamp}-base`,
      })
      .expect(201);
    const categoryId = (created.body as { id: string }).id;

    await request(http())
      .patch(`/categories/${categoryId}`)
      .set('Authorization', `Bearer ${adminAccess}`)
      // `key` передаётся явно: без него сервис выводит его из слага (LEGACY-068).
      .send({ slug: `sr-${stamp}-base-new`, key: `sr-${stamp}-base` })
      .expect(200);

    for (const language of ['en', 'ru', 'es', 'fr', 'pt'] as const) {
      expect(await redirects.resolve('category', language, `sr-${stamp}-base-old`)).toBe(
        `sr-${stamp}-base-new`,
      );
    }

    await prisma.category.delete({ where: { id: categoryId } });
  });

  it('keeps languages apart', async () => {
    await redirects.record({
      entityType: 'tag',
      language: 'fr',
      oldSlug: `sr-${stamp}-shared`,
      newSlug: `sr-${stamp}-fr`,
    });
    expect(await redirects.resolve('tag', 'es', `sr-${stamp}-shared`)).toBeNull();
  });

  /**
   * Список типов задан в одном месте — `SLUG_REDIRECT_ENTITY_TYPES`, — и из него же
   * DTO выводит `@IsIn`. Значит расширение списка автоматически открывает новые типы
   * на публичном резолве, и проверять надо ровно это.
   *
   * 🔴 Контрольный вход — обязательная половина посадки. Без него тест одинаково
   * зелёный и когда типы добавлены, и когда валидация снята целиком: «принимает
   * book» само по себе ничего не доказывает, если принимается вообще всё.
   */
  it('accepts the entity types added to the list — and still rejects one that is not on it', async () => {
    for (const entityType of ['book', 'author', 'page'] as const) {
      const res = await request(http())
        .get(`/en/slug-redirect?entityType=${entityType}&slug=sr-${stamp}-unknown`)
        .expect(200);
      expect((res.body as { newSlug: string | null }).newSlug).toBeNull();
    }

    await request(http())
      .get(`/en/slug-redirect?entityType=nonsense&slug=sr-${stamp}-unknown`)
      .expect(400);
  });

  /**
   * Базовый слаг книги участвует в резолве публичного адреса как фолбэк, когда у
   * версии слага нет. Он не привязан к языку, а `SlugRedirect` — привязан, поэтому
   * одна смена обязана оставить пять записей: запись «без языка» не сработала бы
   * ни в одном из них.
   */
  it('records a redirect for every language when the base book slug changes', async () => {
    const oldSlug = `sr-${stamp}-book-old`;
    const newSlug = `sr-${stamp}-book-new`;
    const bookId = await newBook(oldSlug);

    await request(http())
      .patch(`/books/${bookId}`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ slug: newSlug })
      .expect(200);

    const rows = await prisma.slugRedirect.findMany({ where: { entityType: 'book', oldSlug } });
    expect(rows).toHaveLength(5);
    for (const language of ['en', 'ru', 'es', 'fr', 'pt'] as const) {
      expect(await redirects.resolve('book', language, oldSlug)).toBe(newSlug);
    }
  });

  it('writes nothing when a book is patched without a slug', async () => {
    // Контроль к посадке выше: пять строк должны появляться от смены слага, а не от
    // самого факта PATCH. Иначе история засорялась бы на каждом сохранении формы.
    const fixtureSlug = `sr-${stamp}-book-untouched`;
    const bookId = await newBook(fixtureSlug);

    await request(http())
      .patch(`/books/${bookId}`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({})
      .expect(200);

    expect(await prisma.slugRedirect.count({ where: { oldSlug: fixtureSlug } })).toBe(0);
  });

  /**
   * Слаг версии — публичный адрес книги **в одном языке**, и языков у книги пять.
   * У черновика запись ложится только под язык версии; опубликованная версия чинит
   * и остальные языки — следующий тест.
   */
  it('records a redirect under the version language when a book version slug changes', async () => {
    const oldSlug = `sr-${stamp}-version-old`;
    const newSlug = `sr-${stamp}-version-new`;
    const bookId = await newBook(`sr-${stamp}-version-book`);

    const created = await request(http())
      .post(`/books/${bookId}/versions`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({
        language: 'ru',
        title: 'Версия',
        author: 'Автор',
        description: 'Описание',
        coverImageUrl: 'https://example.com/cover.jpg',
        type: 'text',
        isFree: true,
        slug: oldSlug,
      })
      .expect(201);
    const versionId = (created.body as { id: string }).id;

    await request(http())
      .patch(`/versions/${versionId}`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ slug: newSlug })
      .expect(200);

    const rows = await prisma.slugRedirect.findMany({ where: { oldSlug } });
    expect(rows).toHaveLength(1);
    expect(rows[0].entityType).toBe('book');
    expect(rows[0].language).toBe('ru');
    expect(rows[0].newSlug).toBe(newSlug);

    // Версия — черновик, новый слаг не отвечает: другим языкам строка не пишется (`LEGACY-488`).
    expect(await redirects.resolve('book', 'en', oldSlug)).toBeNull();

    // Контроль: правка, не трогающая слаг, историю не пишет.
    await request(http())
      .patch(`/versions/${versionId}`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ title: 'Другое название' })
      .expect(200);
    expect(await prisma.slugRedirect.count({ where: { oldSlug: newSlug } })).toBe(0);
  });

  /**
   * `LEGACY-488`: адрес книги отвечает в любом языке, поэтому смена слага версии чинит
   * старые адреса и в остальных языках. На настоящей базе и через HTTP: порядок «версия
   * записана, потом считается живость» юнит с памятью вместо базы не видит.
   */
  it('a slug change of a published version reaches every other language (LEGACY-488)', async () => {
    const slug = (name: string) => `sr-${stamp}-x488-${name}`;
    const bookId = await newBook(slug('book'));
    const created = await request(http())
      .post(`/books/${bookId}/versions`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({
        language: 'ru',
        title: 'Версия',
        author: 'Автор',
        description: 'Описание',
        coverImageUrl: 'https://example.com/cover.jpg',
        type: 'text',
        isFree: true,
        slug: slug('a'),
      })
      .expect(201);
    const versionId = (created.body as { id: string }).id;
    // Статус ставится прямо в базе: гейт публикации здесь не проверяется.
    const setStatus = (status: 'draft' | 'published') =>
      prisma.bookVersion.update({ where: { id: versionId }, data: { status } });
    const rename = (to: string) =>
      request(http())
        .patch(`/versions/${versionId}`)
        .set('Authorization', `Bearer ${adminAccess}`)
        .send({ slug: to })
        .expect(200);
    await prisma.slugRedirect.createMany({
      data: [
        { entityType: 'book', language: 'en', oldSlug: slug('x'), newSlug: slug('a') },
        { entityType: 'tag', language: 'en', oldSlug: slug('x'), newSlug: slug('a') },
      ],
    });

    await setStatus('published');
    await rename(slug('b'));

    for (const language of ['en', 'es', 'fr', 'pt', 'ru'] as const) {
      expect(await redirects.resolve('book', language, slug('a'))).toBe(slug('b'));
    }
    expect(await redirects.resolve('book', 'en', slug('x'))).toBe(slug('b'));
    expect(await redirects.resolve('tag', 'en', slug('x'))).toBe(slug('a'));

    // Снятая с публикации версия меняет слаг ещё раз: на освободившийся адрес никто не ведёт.
    await setStatus('draft');
    await rename(slug('c'));

    expect(
      await prisma.slugRedirect.count({ where: { entityType: 'book', newSlug: slug('b') } }),
    ).toBe(0);
    expect(await redirects.resolve('book', 'en', slug('a'))).toBe(slug('c'));
    expect(await redirects.resolve('book', 'en', slug('b'))).toBeNull();
  });

  describe('a version is unpublished for a while and its sibling is renamed, then deleted (LEGACY-488)', () => {
    const prepare = async (name: string) => {
      const slug = (part: string) => `sr-${stamp}-x488-${name}-${part}`;
      const bookId = await newBook(slug('book'));
      const createVersion = async (language: 'en' | 'ru' | 'fr'): Promise<string> => {
        const created = await request(http())
          .post(`/books/${bookId}/versions`)
          .set('Authorization', `Bearer ${adminAccess}`)
          .send({
            language,
            title: 'Версия',
            author: 'Автор',
            description: 'Описание',
            coverImageUrl: 'https://example.com/cover.jpg',
            type: 'text',
            isFree: true,
            slug: slug('a'),
          })
          .expect(201);
        return (created.body as { id: string }).id;
      };
      const enId = await createVersion('en');
      const ruId = await createVersion('ru');
      await prisma.slugRedirect.create({
        data: { entityType: 'book', language: 'en', oldSlug: slug('x'), newSlug: slug('a') },
      });
      return { slug, enId, ruId, createVersion };
    };
    const setStatus = (id: string, status: 'draft' | 'published') =>
      prisma.bookVersion.update({ where: { id }, data: { status } });
    const rename = (id: string, to: string) =>
      request(http())
        .patch(`/versions/${id}`)
        .set('Authorization', `Bearer ${adminAccess}`)
        .send({ slug: to })
        .expect(200);
    const remove = (id: string) =>
      request(http())
        .delete(`/versions/${id}`)
        .set('Authorization', `Bearer ${adminAccess}`)
        .expect(204);

    it('keeps the chain while the unpublished version holds the old slug', async () => {
      const { slug, enId, ruId } = await prepare('holder');
      await setStatus(ruId, 'published');

      await rename(ruId, slug('b'));
      // Старый слаг держит черновик en: строки «старый → новый» нет.
      expect(await redirects.resolve('book', 'en', slug('a'))).toBeNull();

      await setStatus(enId, 'published');
      await remove(ruId);
      expect(await redirects.resolve('book', 'en', slug('x'))).toBe(slug('a'));
    });

    it('keeps the own row of the language while the unpublished version holds its target', async () => {
      const { slug, enId, ruId } = await prepare('target');
      await setStatus(ruId, 'published');
      await setStatus(enId, 'published');
      await rename(enId, slug('b'));
      await setStatus(enId, 'draft');

      await rename(ruId, slug('c'));

      await setStatus(enId, 'published');
      await remove(ruId);
      expect(await redirects.resolve('book', 'en', slug('a'))).toBe(slug('b'));
      expect(await redirects.resolve('book', 'en', slug('x'))).toBe(slug('b'));
    });

    it('a sibling still holds the old slug: the chain of the language of the change stays on it (T231, case 7)', async () => {
      const { slug, enId, ruId } = await prepare('own-chain');
      await setStatus(enId, 'published');
      await setStatus(ruId, 'published');
      await prisma.slugRedirect.create({
        data: { entityType: 'book', language: 'ru', oldSlug: slug('y'), newSlug: slug('a') },
      });

      await rename(ruId, slug('b'));

      // `a` отвечает через en: ru-цепочка не уходит на `b`, своя строка ru `a→b` пишется.
      expect(await redirects.resolve('book', 'ru', slug('y'))).toBe(slug('a'));
      expect(await redirects.resolve('book', 'ru', slug('a'))).toBe(slug('b'));
    });

    it('a draft sibling holds the old slug: the chain stays on it and reaches the new slug in two hops (T231, case 7)', async () => {
      const { slug, ruId } = await prepare('draft-holder');
      // en остаётся черновиком: `a` публично не отвечает, но держатель есть.
      await setStatus(ruId, 'published');
      await prisma.slugRedirect.create({
        data: { entityType: 'book', language: 'ru', oldSlug: slug('y'), newSlug: slug('a') },
      });

      await rename(ruId, slug('b'));

      // Решение арбитра T231 (блокер круга 5, B): цепочка на `a`, переход `y→a→b` — два звена.
      expect(await redirects.resolve('book', 'ru', slug('y'))).toBe(slug('a'));
      expect(await redirects.resolve('book', 'ru', slug('a'))).toBe(slug('b'));
    });

    it('the holder is deleted: chains to the dead slug move to the live successor of the book (T231, case 4)', async () => {
      const { slug, enId, ruId } = await prepare('successor');
      await setStatus(enId, 'published');
      await setStatus(ruId, 'published');
      await prisma.slugRedirect.create({
        data: { entityType: 'book', language: 'fr', oldSlug: slug('x'), newSlug: slug('a') },
      });
      await rename(ruId, slug('b'));

      await remove(enId);

      expect(await redirects.resolve('book', 'fr', slug('x'))).toBe(slug('b'));
      expect(await redirects.resolve('book', 'en', slug('x'))).toBe(slug('b'));
      // Новых строк с мёртвого слага удаление не пишет (тема владельца №3).
      expect(await redirects.resolve('book', 'fr', slug('a'))).toBeNull();
    });

    it('the holder is deleted and the successor is unpublished: chains wait on the successor (T231, блокер круга 6)', async () => {
      const { slug, enId, ruId } = await prepare('no-successor');
      await setStatus(enId, 'published');
      await rename(ruId, slug('b'));

      await remove(enId);

      // Преемник `b` — черновик этой книги: цепочка уходит на него и заработает с его публикацией.
      expect(await redirects.resolve('book', 'en', slug('x'))).toBe(slug('b'));
      expect(
        await prisma.slugRedirect.count({ where: { entityType: 'book', newSlug: slug('a') } }),
      ).toBe(0);
    });

    it('the deleted holder leaves a draft version on the old slug: chains stay on it (T231, блокер круга 6)', async () => {
      const { slug, enId, ruId, createVersion } = await prepare('draft-left');
      // fr-версия на том же `a` остаётся черновиком.
      await createVersion('fr');
      await setStatus(enId, 'published');
      await setStatus(ruId, 'published');
      await rename(ruId, slug('b'));

      await remove(enId);

      expect(await redirects.resolve('book', 'en', slug('x'))).toBe(slug('a'));
    });
  });

  it('a version of the book holds the old Book.slug: a base slug change keeps the chains and still leads the old address to the new one (T231, case 5)', async () => {
    const slug = (part: string) => `sr-${stamp}-x488-base-${part}`;
    const bookId = await newBook(slug('a'));
    const created = await request(http())
      .post(`/books/${bookId}/versions`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({
        language: 'en',
        title: 'Version',
        author: 'Author',
        description: 'Description',
        coverImageUrl: 'https://example.com/cover.jpg',
        type: 'text',
        isFree: true,
        slug: slug('a'),
      })
      .expect(201);
    await prisma.slugRedirect.create({
      data: { entityType: 'book', language: 'fr', oldSlug: slug('x'), newSlug: slug('a') },
    });

    await request(http())
      .patch(`/books/${bookId}`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ slug: slug('b') })
      .expect(200);

    // Держатель — черновик (версия создаётся черновиком): `a` публично не отвечает, поэтому
    // `x` доходит до `b` через `a`, а сама цепочка остаётся на `a` (решения арбитра T231, случай 5, B).
    expect(await redirects.resolve('book', 'fr', slug('x'))).toBe(slug('a'));
    for (const language of ['en', 'es', 'fr', 'pt', 'ru'] as const) {
      expect(await redirects.resolve('book', language, slug('a'))).toBe(slug('b'));
    }

    // Черновик удалён: цепочки уходят на живой `b` той же книги (случай 4).
    await request(http())
      .delete(`/versions/${(created.body as { id: string }).id}`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .expect(204);
    expect(await redirects.resolve('book', 'fr', slug('x'))).toBe(slug('b'));
  });

  /**
   * Слаг страницы стал обычным редактируемым полем с тех пор, как системные страницы
   * ищутся по неизменяемому `systemKey`. Именно поэтому его смена обязана оставлять
   * редирект: функционально она больше ничего не ломает, и потеря адреса прошла бы
   * незамеченной до падения трафика.
   */
  it('records a redirect under the page language when a page slug changes', async () => {
    const oldSlug = `sr-${stamp}-page-old`;
    const newSlug = `sr-${stamp}-page-new`;

    const created = await request(http())
      .post('/admin/en/pages')
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ slug: oldSlug, title: 'Page title', type: 'generic', content: 'Body' })
      .expect(201);
    const pageId = (created.body as { id: string }).id;
    createdPageIds.push(pageId);

    await request(http())
      .patch(`/admin/en/pages/${pageId}`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ slug: newSlug })
      .expect(200);

    const rows = await prisma.slugRedirect.findMany({ where: { oldSlug } });
    expect(rows).toHaveLength(1);
    expect(rows[0].entityType).toBe('page');
    expect(rows[0].language).toBe('en');
    expect(rows[0].newSlug).toBe(newSlug);

    // Контроль: форма админки шлёт `slug` в каждом запросе, в том числе когда его не
    // меняли. Реакция на присутствие поля, а не на смену значения, засорила бы историю
    // и — хуже — переписала бы цепочки на пустом месте.
    await request(http())
      .patch(`/admin/en/pages/${pageId}`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ slug: newSlug, title: 'Другой заголовок' })
      .expect(200);
    expect(await prisma.slugRedirect.count({ where: { oldSlug: newSlug } })).toBe(0);
  });

  /**
   * 🔴 `T55b`, `LEGACY-320`, решение владельца 27.09.2026 (тема 3). Прежде здесь стоял
   * характеризующий тест: смена `{slug, language}` писала `(en, old) → new`, то есть 308
   * на `/en/new`, которого не существует. Язык существующей страницы теперь неизменяем —
   * перевод заводится отдельной страницей группы, — и запрос отвергается целиком: ни
   * редиректа, ни смены слага.
   */
  it('refuses to change a page language together with its slug and writes nothing', async () => {
    const oldSlug = `sr-${stamp}-page-lang-old`;
    const newSlug = `sr-${stamp}-page-lang-new`;

    const created = await request(http())
      .post('/admin/en/pages')
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ slug: oldSlug, title: 'Moved page', type: 'generic', content: 'Body' })
      .expect(201);
    const pageId = (created.body as { id: string }).id;
    createdPageIds.push(pageId);

    // Отказ сверяется по тексту: 400 от ValidationPipe или от проверки слага прошёл бы и так.
    const refused = await request(http())
      .patch(`/admin/en/pages/${pageId}`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ slug: newSlug, language: 'ru' })
      .expect(400);
    expect((refused.body as { message: unknown }).message).toBe(
      'Page language cannot be changed after creation; create a translation instead',
    );

    expect(
      await prisma.slugRedirect.count({
        where: { entityType: 'page', oldSlug: { in: [oldSlug, newSlug] } },
      }),
    ).toBe(0);
    const page = await prisma.page.findUnique({
      where: { id: pageId },
      select: { slug: true, language: true },
    });
    expect(page).toEqual({ slug: oldSlug, language: 'en' });
  });

  // Вторая половина правила: форма шлёт запись целиком, тот же язык вместе со сменой слага
  // проходит, и редирект пишется в этом языке.
  it('accepts the same page language sent with a slug change and records the redirect', async () => {
    const oldSlug = `sr-${stamp}-page-samelang-old`;
    const newSlug = `sr-${stamp}-page-samelang-new`;

    const created = await request(http())
      .post('/admin/en/pages')
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ slug: oldSlug, title: 'Same language', type: 'generic', content: 'Body' })
      .expect(201);
    const pageId = (created.body as { id: string }).id;
    createdPageIds.push(pageId);

    await request(http())
      .patch(`/admin/en/pages/${pageId}`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ slug: newSlug, language: 'en' })
      .expect(200);

    expect(await redirects.resolve('page', 'en', oldSlug)).toBe(newSlug);
  });

  /**
   * У автора базового слага нет вовсе — адрес `/{lang}/author/{slug}` существует
   * только на уровне перевода. Плюс переводы при обновлении удаляются и создаются
   * заново: старый слаг исчезает в том же `deleteMany`, где появляется новый, и
   * прочитать его после удаления уже не у чего.
   */
  it('records a redirect when an author translation slug changes', async () => {
    const oldSlug = `sr-${stamp}-author-old`;
    const newSlug = `sr-${stamp}-author-new`;

    const created = await request(http())
      .post('/admin/authors')
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ translations: [{ language: 'fr', slug: oldSlug, name: 'Auteur test' }] })
      .expect(201);
    const authorId = (created.body as { id: string }).id;
    createdAuthorIds.push(authorId);

    await request(http())
      .put(`/admin/authors/${authorId}`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ translations: [{ language: 'fr', slug: newSlug, name: 'Auteur test' }] })
      .expect(200);

    const rows = await prisma.slugRedirect.findMany({ where: { oldSlug } });
    expect(rows).toHaveLength(1);
    expect(rows[0].entityType).toBe('author');
    expect(rows[0].language).toBe('fr');
    expect(rows[0].newSlug).toBe(newSlug);

    // Контроль: переводы пересоздаются на каждом сохранении, поэтому «перевод трогали»
    // и «адрес сменился» — разные события, и путать их нельзя.
    await request(http())
      .put(`/admin/authors/${authorId}`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ translations: [{ language: 'fr', slug: newSlug, name: 'Auteur renommé' }] })
      .expect(200);
    expect(await prisma.slugRedirect.count({ where: { oldSlug: newSlug } })).toBe(0);
  });

  /**
   * 🔴 Главная посадка на транзакционность.
   *
   * Запись истории и сама смена слага обязаны быть одной операцией. Вынести
   * `record()` из транзакции — правка в один аргумент (не передать `tx`), и она не
   * роняет ни одну посадку выше: в успешном сценарии результат тот же. Ломается она
   * только на неудачном обновлении — и ломается молча, оставляя редирект со ЖИВОГО
   * адреса на несуществующий. Посетитель и краулер при этом уводятся со страницы,
   * которая на самом деле открывается.
   *
   * Занятый чужой слаг выбран потому, что `BookService.update` предварительной
   * проверки уникальности не делает: `update` падает уже ПОСЛЕ вызова `record`,
   * то есть ровно в том окне, ради которого транзакция и заведена.
   */
  it('leaves no redirect behind when the slug update itself fails', async () => {
    const victimSlug = `sr-${stamp}-tx-victim`;
    const occupiedSlug = `sr-${stamp}-tx-occupied`;
    const victimId = await newBook(victimSlug);
    await newBook(occupiedSlug);

    const res = await request(http())
      .patch(`/books/${victimId}`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .send({ slug: occupiedSlug });
    expect(res.status).toBeGreaterThanOrEqual(400);

    // Слаг не сменился — значит и записи о его смене быть не должно ни одной.
    const victim = await prisma.book.findUnique({ where: { id: victimId } });
    expect(victim?.slug).toBe(victimSlug);
    expect(await prisma.slugRedirect.count({ where: { oldSlug: victimSlug } })).toBe(0);
  });

  /**
   * Схлопывание цепочек и уборка самоссылок работают по составному ключу
   * `(entityType, language, oldSlug)`. Проверка только на таксономии не поймала бы
   * регресс, при котором тип из ключа выпал: у категорий и тегов слаги в тестах
   * разные, а вот книга и категория с одинаковым слагом — обычное дело.
   */
  it('collapses chains and clears cycles for books, without touching other entity types', async () => {
    // Книжные редиректы пишутся только в транзакции, под общим замком (`LEGACY-488`, `T221`).
    // Книги с этим id нет: старый слаг не держит ни одна её версия (`T231`).
    const bookId = randomUUID();
    const recordInTx = (change: Parameters<SlugRedirectService['record']>[0]) =>
      prisma.$transaction((tx) => redirects.record({ ...change, bookId }, tx));
    const a = `sr-${stamp}-bk-a`;
    const b = `sr-${stamp}-bk-b`;
    const c = `sr-${stamp}-bk-c`;

    await recordInTx({ entityType: 'book', language: 'es', oldSlug: a, newSlug: b });
    await recordInTx({ entityType: 'book', language: 'es', oldSlug: b, newSlug: c });

    // Цепочка: один переход, а не два — Google учитывает ограниченное число звеньев.
    expect(await redirects.resolve('book', 'es', a)).toBe(c);
    expect(await redirects.resolve('book', 'es', b)).toBe(c);

    // Слаг занят заново: книга вернулась на `a`. Редирект `a → …` обязан исчезнуть —
    // адрес снова живой, и уводить с него значило бы прятать существующую страницу.
    // Цепочка при этом переписывается на новую конечную точку, а не рвётся.
    await recordInTx({ entityType: 'book', language: 'es', oldSlug: c, newSlug: a });
    expect(await redirects.resolve('book', 'es', a)).toBeNull();
    expect(await redirects.resolve('book', 'es', b)).toBe(a);
    expect(await redirects.resolve('book', 'es', c)).toBe(a);
    const rows = await prisma.slugRedirect.findMany({
      where: { entityType: 'book', language: 'es', oldSlug: { contains: `sr-${stamp}-bk-` } },
    });
    for (const row of rows) expect(row.oldSlug).not.toBe(row.newSlug);

    // Тип сущности — часть ключа: у категории с тем же слагом своя история.
    expect(await redirects.resolve('category', 'es', a)).toBeNull();
  });
  /**
   * LEGACY-437 (ответ владельца 01.11.2026 «а», решение арбитра T157). Адрес книги отвечает
   * в любом языке, поэтому слаг, взятый версией в одном языке, снимает остаточный книжный
   * редирект с него во **всех** языках. Иначе `en: a→b` переживёт уход версии с `a` и уведёт
   * `/en/book/a` на то, что займёт `b` позже. Три пути, где версия берёт слаг.
   */
  describe('a slug taken by a version releases leftover book redirects in every language (LEGACY-437)', () => {
    const versionBody = (slug?: string) => ({
      language: 'ru',
      title: 'Версия',
      author: 'Автор',
      description: 'Описание',
      coverImageUrl: 'https://example.com/cover.jpg',
      type: 'text',
      isFree: true,
      ...(slug ? { slug } : {}),
    });

    const leftover = async (slug: string) => {
      await prisma.slugRedirect.create({
        data: { entityType: 'book', language: 'en', oldSlug: slug, newSlug: `${slug}-dead` },
      });
    };

    const createVersion = async (bookId: string, slug?: string): Promise<string> => {
      const res = await request(http())
        .post(`/books/${bookId}/versions`)
        .set('Authorization', `Bearer ${adminAccess}`)
        .send(versionBody(slug))
        .expect(201);
      return (res.body as { id: string }).id;
    };

    it('on version creation with the slug', async () => {
      const slug = `sr-${stamp}-x437-create`;
      await leftover(slug);
      const bookId = await newBook(`sr-${stamp}-x437-create-book`);

      await createVersion(bookId, slug);

      expect(await redirects.resolve('book', 'en', slug)).toBeNull();
    });

    it('on the first slug of a version that had none', async () => {
      const slug = `sr-${stamp}-x437-first`;
      await leftover(slug);
      const bookId = await newBook(`sr-${stamp}-x437-first-book`);
      const versionId = await createVersion(bookId);

      await request(http())
        .patch(`/versions/${versionId}`)
        .set('Authorization', `Bearer ${adminAccess}`)
        .send({ slug })
        .expect(200);

      expect(await redirects.resolve('book', 'en', slug)).toBeNull();
    });

    it('on a slug change, while the old slug of a draft gets a row in the version language only', async () => {
      const slug = `sr-${stamp}-x437-change`;
      const before = `sr-${stamp}-x437-change-old`;
      await leftover(slug);
      const bookId = await newBook(`sr-${stamp}-x437-change-book`);
      const versionId = await createVersion(bookId, before);

      await request(http())
        .patch(`/versions/${versionId}`)
        .set('Authorization', `Bearer ${adminAccess}`)
        .send({ slug })
        .expect(200);

      expect(await redirects.resolve('book', 'en', slug)).toBeNull();
      expect(await redirects.resolve('book', 'ru', before)).toBe(slug);
      expect(await redirects.resolve('book', 'en', before)).toBeNull();
    });

    it('leaves redirects of other slugs and of other entity types alone', async () => {
      const slug = `sr-${stamp}-x437-other`;
      const unrelated = `sr-${stamp}-x437-unrelated`;
      await leftover(unrelated);
      await prisma.slugRedirect.create({
        data: { entityType: 'tag', language: 'en', oldSlug: slug, newSlug: `${slug}-tag` },
      });
      const bookId = await newBook(`sr-${stamp}-x437-other-book`);

      await createVersion(bookId, slug);

      expect(await redirects.resolve('book', 'en', unrelated)).toBe(`${unrelated}-dead`);
      expect(await redirects.resolve('tag', 'en', slug)).toBe(`${slug}-tag`);
    });
  });
});
