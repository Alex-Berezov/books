import { Test, TestingModule } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { BookVersionService } from '../src/modules/book-version/book-version.service';
import { BookService } from '../src/modules/book/book.service';
import { BookType, Language, Prisma } from '@prisma/client';
import { cleanupBookWithRights, createBookWithRights } from './helpers/book-with-rights';
import { createBookFixture } from './helpers/book-fixture';
import { backendPid, waitBlockedBy } from './helpers/lock-probe';

/**
 * `LEGACY-488`, пачка `T221` (решение арбитра `T221 | LEGACY-488`): записи книжных редиректов идут
 * под одним общим замком. Без него встречные смены слага разных языков одной книги брали строки
 * `SlugRedirect` в разном порядке (40P01), а живость цели чужой строки читалась мимо замка.
 */
describe('LEGACY-488 — общий замок записи книжных редиректов (e2e)', () => {
  let moduleRef: TestingModule;
  let db: PrismaService;
  let versions: BookVersionService;
  let books: BookService;
  const rightsSlugs: string[] = [];

  const REDIRECT_LOCK_NAMESPACE = 831_427_010;
  const prefix = `sharedlock-${Date.now()}`;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    db = moduleRef.get(PrismaService);
    versions = moduleRef.get(BookVersionService);
    books = moduleRef.get(BookService);
    await moduleRef.init();
  });

  afterAll(async () => {
    try {
      for (const slug of rightsSlugs) await cleanupBookWithRights(db, slug);
      await db?.slugRedirect.deleteMany({ where: { oldSlug: { startsWith: prefix } } });
      await db?.slugRedirect.deleteMany({ where: { newSlug: { startsWith: prefix } } });
      await db?.bookVersion.deleteMany({ where: { slug: { startsWith: prefix } } });
      await db?.book.deleteMany({ where: { slug: { startsWith: prefix } } });
    } finally {
      await moduleRef?.close();
    }
  });

  const createVersion = (bookId: string, language: Language, slug: string) =>
    db.bookVersion.create({
      data: {
        bookId,
        language,
        slug,
        title: 'Shared lock',
        author: 'A',
        description: 'D',
        coverImageUrl: 'https://example.com/c.jpg',
        type: 'text',
        isFree: true,
      },
    });

  it('смена слага версии ждёт общий замок и после него пишет редирект', async () => {
    const book = await createBookFixture(db, `${prefix}-wait`);
    const version = await createVersion(book.id, Language.en, `${prefix}-wait-a`);

    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Держатель берёт только общий замок редиректов: кто встал в очередь за его соединением,
    // встал именно на этот замок (стенд `lock-probe`, `pg_blocking_pids`).
    let held: (pid: number) => void = () => undefined;
    const holding = new Promise<number>((resolve) => {
      held = resolve;
    });
    const holder = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT true FROM pg_advisory_xact_lock(${REDIRECT_LOCK_NAMESPACE}::int4, 0::int4)`;
        held(await backendPid(tx));
        await gate;
      },
      { timeout: 60_000 },
    );
    const holderPid = await holding;

    const change = versions.update(version.id, { slug: `${prefix}-wait-b` }).then(
      () => null,
      (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
    );
    let blocked = false;
    try {
      blocked = await waitBlockedBy(db, holderPid);
    } finally {
      release();
    }
    await holder;
    const failure = await change;
    expect(failure).toBeNull();
    // 🔴 Суть пробы: без общего замка смена слага проходит мимо держателя.
    expect(blocked).toBe(true);

    expect(
      await db.slugRedirect.findMany({
        where: { entityType: 'book', language: Language.en, oldSlug: `${prefix}-wait-a` },
        select: { newSlug: true },
      }),
    ).toEqual([{ newSlug: `${prefix}-wait-b` }]);
  }, 120_000);
  /**
   * Порядок «общий замок — последним» (решение арбитра `T221 | LEGACY-488`, ревью круга 1). Держатель
   * берёт замок строки `Book` так, как его берёт встречный писатель, ждёт, пока писатель встанет
   * за ним в очередь, и только потом просит общий замок редиректов — как `BookService.remove`
   * в конце каскада. Писатель, взявший общий замок до записи строк, ждал бы держателя, держа замок, —
   * цикл и 40P01. Здесь обе стороны обязаны пройти.
   */
  const raceWithBookRowHolder = async (
    bookId: string,
    rowLock: 'FOR UPDATE' | 'FOR KEY SHARE',
    write: () => Promise<unknown>,
  ) => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held: (pid: number) => void = () => undefined;
    const holding = new Promise<number>((resolve) => {
      held = resolve;
    });
    const holder = db.$transaction(
      async (tx) => {
        if (rowLock === 'FOR UPDATE') {
          await tx.$queryRaw`SELECT id FROM "Book" WHERE id = ${bookId} FOR UPDATE`;
        } else {
          await tx.$queryRaw`SELECT id FROM "Book" WHERE id = ${bookId} FOR KEY SHARE`;
        }
        held(await backendPid(tx));
        await gate;
        await tx.$queryRaw`SELECT true FROM pg_advisory_xact_lock(${REDIRECT_LOCK_NAMESPACE}::int4, 0::int4)`;
      },
      { timeout: 60_000 },
    );
    const holderPid = await holding;
    const writer = write().then(
      () => null,
      (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
    );
    let blocked = false;
    try {
      blocked = await waitBlockedBy(db, holderPid);
    } finally {
      release();
    }
    const holderFailure = await holder.then(
      () => null,
      (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
    );
    const writerFailure = await writer;
    return { blocked, holderFailure, writerFailure };
  };

  const blockedCount = async (holderPid: number) => {
    const [row] = await db.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND ${holderPid}::int = ANY(pg_blocking_pids(pid))`;
    return row.n;
  };

  /**
   * Пункт (2) `LEGACY-488` после блокера круга 3 (решение арбитра `T221 | LEGACY-488`): удаление
   * версии `en` на `a` и встречная смена `ru` `a → b` той же книги. Замка слага в удалении нет —
   * сериализует их общий замок: смена встаёт в очередь первой, удаление второй. Смена при этом
   * видит `en` ещё живой и оставляет `en: old → a`; удаление обязано прочитать живость `a`
   * уже после коммита смены и снять эту строку. Прочитав живость до замка, оно увидело бы `ru`
   * на `a` и оставило бы редирект на мёртвый адрес.
   */
  it('удаление версии против смены слага соседнего языка: живость читается под общим замком', async () => {
    const book = await createBookFixture(db, `${prefix}-pair`);
    const a = `${prefix}-pair-a`;
    const b = `${prefix}-pair-b`;
    const old = `${prefix}-pair-old`;
    const publish = (language: Language) =>
      db.bookVersion.create({
        data: {
          bookId: book.id,
          language,
          slug: a,
          status: 'published',
          title: 'Shared lock',
          author: 'A',
          description: 'D',
          coverImageUrl: 'https://example.com/c.jpg',
          type: 'text',
          isFree: true,
        },
      });
    const en = await publish(Language.en);
    const ru = await publish(Language.ru);
    await db.slugRedirect.create({
      data: { entityType: 'book', language: Language.en, oldSlug: old, newSlug: a },
    });

    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held: (pid: number) => void = () => undefined;
    const holding = new Promise<number>((resolve) => {
      held = resolve;
    });
    const holder = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT true FROM pg_advisory_xact_lock(${REDIRECT_LOCK_NAMESPACE}::int4, 0::int4)`;
        held(await backendPid(tx));
        await gate;
      },
      { timeout: 60_000 },
    );
    const holderPid = await holding;
    const settle = (work: Promise<unknown>) =>
      work.then(
        () => null,
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      );

    let queued = [0, 0];
    let change: Promise<Error | null> = Promise.resolve(null);
    let removal: Promise<Error | null> = Promise.resolve(null);
    try {
      change = settle(versions.update(ru.id, { slug: b }));
      const changeQueued = await waitBlockedBy(db, holderPid);
      removal = settle(versions.remove(en.id, null));
      const until = Date.now() + 10_000;
      while ((await blockedCount(holderPid)) < 2 && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      queued = [Number(changeQueued), await blockedCount(holderPid)];
    } finally {
      release();
    }
    await holder;
    expect([await change, await removal]).toEqual([null, null]);
    // Обе стороны стояли за держателем: удаление ждало именно общий замок, а не прошло мимо.
    expect(queued).toEqual([1, 2]);
    // 🔴 Суть: на мёртвый `a` не ведёт ни одна строка ни в одном языке.
    expect(
      await db.slugRedirect.findMany({
        where: { entityType: 'book', newSlug: a },
        select: { language: true, oldSlug: true },
      }),
    ).toEqual([]);
    expect(
      await db.slugRedirect.findMany({
        where: { entityType: 'book', language: Language.ru, oldSlug: a },
        select: { newSlug: true },
      }),
    ).toEqual([{ newSlug: b }]);
  }, 120_000);

  const isDeadlock = (error: Error | null) =>
    !!error &&
    ((error as Prisma.PrismaClientKnownRequestError).code === 'P2034' ||
      /40P01|deadlock/i.test(error.message));

  it('создание версии со слагом против удаления книги: без 40P01', async () => {
    const slug = `${prefix}-create`;
    rightsSlugs.push(slug);
    const { book } = await createBookWithRights(db, slug, { languages: [Language.en] });

    const { blocked, holderFailure, writerFailure } = await raceWithBookRowHolder(
      book.id,
      'FOR UPDATE',
      () =>
        versions.create(book.id, {
          language: Language.en,
          slug: `${prefix}-create-v`,
          title: 'Shared lock',
          author: 'A',
          description: 'D',
          coverImageUrl: 'https://example.com/c.jpg',
          type: BookType.text,
          isFree: true,
        }),
    );

    expect(blocked).toBe(true);
    expect([isDeadlock(holderFailure), isDeadlock(writerFailure)]).toEqual([false, false]);
    expect(holderFailure).toBeNull();
    expect(writerFailure).toBeNull();
  }, 120_000);

  it('смена Book.slug против держателя строки книги: без 40P01', async () => {
    const book = await createBookFixture(db, `${prefix}-base-a`);

    const { blocked, holderFailure, writerFailure } = await raceWithBookRowHolder(
      book.id,
      'FOR KEY SHARE',
      () => books.update(book.id, { slug: `${prefix}-base-b` }),
    );

    expect(blocked).toBe(true);
    expect([isDeadlock(holderFailure), isDeadlock(writerFailure)]).toEqual([false, false]);
    expect(holderFailure).toBeNull();
    expect(writerFailure).toBeNull();
    expect(
      await db.slugRedirect.count({
        where: { entityType: 'book', oldSlug: `${prefix}-base-a`, newSlug: `${prefix}-base-b` },
      }),
    ).toBe(Object.values(Language).length);
  }, 120_000);
});
