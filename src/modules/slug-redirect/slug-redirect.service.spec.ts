import { SlugRedirectService } from './slug-redirect.service';
import { PrismaService } from '../../prisma/prisma.service';
import { Language, Prisma } from '@prisma/client';

interface PrismaStub {
  slugRedirect: { deleteMany: jest.Mock };
}

const createPrismaStub = (): PrismaStub => ({
  slugRedirect: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
});

describe('SlugRedirectService.cleanupDeadRedirects (LEGACY-395)', () => {
  let service: SlugRedirectService;
  let prisma: PrismaStub;

  beforeEach(() => {
    prisma = createPrismaStub();
    service = new SlugRedirectService(prisma as unknown as PrismaService);
  });

  it('does nothing when no language is dead', async () => {
    await service.cleanupDeadRedirects('tag', [], 'old-slug');

    expect(prisma.slugRedirect.deleteMany).not.toHaveBeenCalled();
  });

  it('deletes redirects pointing at the dead slug, only for the given languages', async () => {
    await service.cleanupDeadRedirects('tag', [Language.en, Language.ru], 'old-slug');

    expect(prisma.slugRedirect.deleteMany).toHaveBeenCalledWith({
      where: {
        entityType: 'tag',
        language: { in: [Language.en, Language.ru] },
        newSlug: 'old-slug',
      },
    });
  });

  it('writes through the given transaction client instead of this.prisma', async () => {
    const tx = { slugRedirect: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) } };

    await service.cleanupDeadRedirects(
      'page',
      [Language.en],
      'old-slug',
      tx as unknown as PrismaService,
    );

    expect(tx.slugRedirect.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.slugRedirect.deleteMany).not.toHaveBeenCalled();
  });
});

describe('SlugRedirectService: слаг снова живой (LEGACY-437)', () => {
  const ALL_LANGUAGES = Object.values(Language);
  const build = () => {
    const slugRedirect = {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      upsert: jest.fn().mockResolvedValue({}),
    };
    const events: string[] = [];
    const queryRaw = jest
      .fn()
      .mockImplementation((parts: readonly string[], ...values: unknown[]) => {
        events.push(`lock:${parts.join('?')}:${values.join(',')}`);
        return Promise.resolve([]);
      });
    for (const [name, fn] of Object.entries(slugRedirect)) {
      fn.mockImplementation(() => {
        events.push(name);
        return Promise.resolve(name === 'upsert' ? {} : { count: 0 });
      });
    }
    // Держателя старого слага нет: цепочки переписываются (держатель — отдельные посадки T231).
    const holders = {
      bookVersion: { findFirst: jest.fn().mockResolvedValue(null) },
      book: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const client = {
      slugRedirect,
      $queryRaw: queryRaw,
      ...holders,
    } as unknown as Prisma.TransactionClient;
    return {
      holders,
      slugRedirect,
      events,
      queryRaw,
      client,
      service: new SlugRedirectService({ slugRedirect } as unknown as PrismaService),
    };
  };

  it('releaseBookSlug: removes book redirects from the slug in every language', async () => {
    const { service, slugRedirect, client } = build();

    await service.releaseBookSlug('b', client);

    expect(slugRedirect.deleteMany).toHaveBeenCalledTimes(1);
    expect(slugRedirect.deleteMany).toHaveBeenCalledWith({
      where: { entityType: 'book', language: { in: ALL_LANGUAGES }, oldSlug: 'b' },
    });
  });

  it('record, book: the leftover redirect goes in every language, the chain stays in the language of the change', async () => {
    const { service, slugRedirect, client } = build();

    await service.record(
      { entityType: 'book', bookId: 'b1', language: Language.ru, oldSlug: 'a', newSlug: 'b' },
      client,
    );

    expect(slugRedirect.deleteMany).toHaveBeenCalledTimes(1);
    expect(slugRedirect.deleteMany).toHaveBeenCalledWith({
      where: { entityType: 'book', language: { in: ALL_LANGUAGES }, oldSlug: 'b' },
    });
    expect(slugRedirect.updateMany).toHaveBeenCalledTimes(1);
    expect(slugRedirect.updateMany).toHaveBeenCalledWith({
      where: { entityType: 'book', language: Language.ru, newSlug: 'a' },
      data: { newSlug: 'b' },
    });
  });

  it('record, non-book: keeps the removal inside the language of the change', async () => {
    const { service, slugRedirect } = build();

    await service.record({ entityType: 'tag', language: Language.ru, oldSlug: 'a', newSlug: 'b' });

    expect(slugRedirect.deleteMany).toHaveBeenCalledTimes(1);
    expect(slugRedirect.deleteMany).toHaveBeenCalledWith({
      where: { entityType: 'tag', language: Language.ru, oldSlug: 'b' },
    });
  });

  it('recordBaseSlugChange, book: one release for all languages, the chain per language', async () => {
    const { service, slugRedirect, client } = build();

    await service.recordBaseSlugChange('book', 'a', 'b', client, 'b1');

    expect(slugRedirect.deleteMany).toHaveBeenCalledTimes(1);
    expect(slugRedirect.deleteMany).toHaveBeenCalledWith({
      where: { entityType: 'book', language: { in: ALL_LANGUAGES }, oldSlug: 'b' },
    });
    expect(slugRedirect.upsert).toHaveBeenCalledTimes(ALL_LANGUAGES.length);
    expect(slugRedirect.updateMany).toHaveBeenCalledTimes(ALL_LANGUAGES.length);
  });

  describe('старый слаг держит версия этой же книги (LEGACY-488, T231)', () => {
    it('record, book: Book.slug of the book is no holder, the chain goes to the new slug (hamlet → hamlet-ru)', async () => {
      const { service, slugRedirect, client, holders } = build();
      // `Book.slug` книги — `hamlet`, ru-версия уходит с `hamlet` на `hamlet-ru`: строка `old→hamlet`
      // обязана уйти на `hamlet-ru`, иначе `/ru/books/old` ведёт на неканонический адрес.
      holders.book.findFirst.mockResolvedValue({ id: 'b1' });

      await service.record(
        {
          entityType: 'book',
          bookId: 'b1',
          language: Language.ru,
          oldSlug: 'hamlet',
          newSlug: 'hamlet-ru',
        },
        client,
      );

      expect(holders.book.findFirst).not.toHaveBeenCalled();
      expect(holders.bookVersion.findFirst).toHaveBeenCalledTimes(1);
      expect(slugRedirect.updateMany).toHaveBeenCalledTimes(1);
      expect(slugRedirect.updateMany).toHaveBeenCalledWith({
        where: { entityType: 'book', language: Language.ru, newSlug: 'hamlet' },
        data: { newSlug: 'hamlet-ru' },
      });
    });

    it('record, book: the chain of the language stays on the old slug, the own row is written', async () => {
      const { service, slugRedirect, client, holders } = build();
      holders.bookVersion.findFirst.mockResolvedValue({ id: 'en-version' });

      await service.record(
        { entityType: 'book', bookId: 'b1', language: Language.ru, oldSlug: 'a', newSlug: 'b' },
        client,
      );

      expect(holders.bookVersion.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ slug: 'a', bookId: 'b1' }) }),
      );
      expect(holders.bookVersion.findFirst).toHaveBeenCalledTimes(1);
      expect(slugRedirect.updateMany).not.toHaveBeenCalled();
      expect(slugRedirect.upsert).toHaveBeenCalledTimes(1);
      expect(slugRedirect.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: { entityType: 'book', language: Language.ru, oldSlug: 'a', newSlug: 'b' },
        }),
      );
    });

    it('recordBaseSlugChange, book: the chains stay, the old address leads to the new one', async () => {
      const { service, slugRedirect, client, holders } = build();
      holders.bookVersion.findFirst.mockResolvedValue({ id: 'ru-version' });

      await service.recordBaseSlugChange('book', 'a', 'b', client, 'b1');

      expect(holders.bookVersion.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ slug: 'a', bookId: 'b1' }) }),
      );
      expect(holders.bookVersion.findFirst).toHaveBeenCalledTimes(1);
      expect(slugRedirect.deleteMany).toHaveBeenCalledTimes(1);
      expect(slugRedirect.updateMany).not.toHaveBeenCalled();
      // Строки «старый → новый» пишутся во всех языках (решение арбитра T231, случай 5, B).
      expect(slugRedirect.upsert).toHaveBeenCalledTimes(ALL_LANGUAGES.length);
    });

    it.each([
      [
        'record',
        (s: SlugRedirectService, c: Prisma.TransactionClient) =>
          s.record({ entityType: 'book', language: Language.ru, oldSlug: 'a', newSlug: 'b' }, c),
      ],
      [
        'recordBaseSlugChange',
        (s: SlugRedirectService, c: Prisma.TransactionClient) =>
          s.recordBaseSlugChange('book', 'a', 'b', c),
      ],
    ])('%s, book: refuses to write without bookId', async (_, call) => {
      const { service, slugRedirect, client } = build();

      await expect(call(service, client)).rejects.toThrow('only with its bookId');
      expect(slugRedirect.updateMany).not.toHaveBeenCalled();
      expect(slugRedirect.upsert).not.toHaveBeenCalled();
    });
  });

  describe('общий замок записи книжных редиректов (LEGACY-488, T221)', () => {
    const lockCalls = (queryRaw: jest.Mock) =>
      (queryRaw.mock.calls as [readonly string[], ...unknown[]][]).filter(([parts]) =>
        parts.join('').includes('pg_advisory_xact_lock'),
      );

    it.each([
      [
        'record',
        (s: SlugRedirectService, c: Prisma.TransactionClient) =>
          s.record(
            { entityType: 'book', bookId: 'b1', language: Language.ru, oldSlug: 'a', newSlug: 'b' },
            c,
          ),
      ],
      [
        'releaseBookSlug',
        (s: SlugRedirectService, c: Prisma.TransactionClient) => s.releaseBookSlug('b', c),
      ],
      [
        'recordBaseSlugChange',
        (s: SlugRedirectService, c: Prisma.TransactionClient) =>
          s.recordBaseSlugChange('book', 'a', 'b', c, 'b1'),
      ],
      [
        'cleanupDeadRedirects',
        (s: SlugRedirectService, c: Prisma.TransactionClient) =>
          s.cleanupDeadRedirects('book', [Language.en], 'a', c),
      ],
    ])('%s: the lock is taken before the first write', async (_, call) => {
      const { service, client, queryRaw, events } = build();

      await call(service, client);

      expect(lockCalls(queryRaw)).not.toHaveLength(0);
      expect(events[0]).toMatch(/^lock:/);
      expect(events[0]).toContain('831427010');
    });

    it('is not taken for other entity types', async () => {
      const { service, client, queryRaw } = build();

      await service.record(
        { entityType: 'tag', language: Language.ru, oldSlug: 'a', newSlug: 'b' },
        client,
      );
      await service.cleanupDeadRedirects('tag', [Language.en], 'a', client);

      expect(lockCalls(queryRaw)).toHaveLength(0);
    });

    it.each([
      [
        'record',
        (s: SlugRedirectService) =>
          s.record({
            entityType: 'book',
            bookId: 'b1',
            language: Language.ru,
            oldSlug: 'a',
            newSlug: 'b',
          }),
      ],
      ['releaseBookSlug', (s: SlugRedirectService) => s.releaseBookSlug('b')],
      [
        'recordBaseSlugChange',
        (s: SlugRedirectService) => s.recordBaseSlugChange('book', 'a', 'b', undefined, 'b1'),
      ],
      [
        'cleanupDeadRedirects',
        (s: SlugRedirectService) => s.cleanupDeadRedirects('book', [Language.en], 'a'),
      ],
    ])('%s: refuses to write book redirects outside a transaction', async (_, call) => {
      const { service, slugRedirect } = build();

      await expect(call(service)).rejects.toThrow('only inside a transaction');
      expect(slugRedirect.deleteMany).not.toHaveBeenCalled();
      expect(slugRedirect.updateMany).not.toHaveBeenCalled();
    });

    describe('cleanupDeadBookSlugs: уборка после удаления (решение арбитра T221, блокер круга 3)', () => {
      /** Живы: `live-version` (опубликованная версия), `live-book` (`Book.slug`). */
      const buildWithLiveness = () => {
        const built = build();
        const bookVersion = {
          findFirst: jest.fn().mockImplementation(({ where }: { where: { slug: string } }) => {
            built.events.push(`live?:${where.slug}`);
            return Promise.resolve(where.slug === 'live-version' ? { id: 'v' } : null);
          }),
        };
        const book = {
          findFirst: jest
            .fn()
            .mockImplementation(({ where }: { where: { slug: string } }) =>
              Promise.resolve(where.slug === 'live-book' ? { id: 'b' } : null),
            ),
        };
        const client = {
          slugRedirect: built.slugRedirect,
          $queryRaw: built.queryRaw,
          bookVersion,
          book,
        } as unknown as Prisma.TransactionClient;
        return { ...built, client };
      };

      it('takes the shared lock before it reads whether a slug is live', async () => {
        const { service, client, events } = buildWithLiveness();

        await service.cleanupDeadBookSlugs(['dead'], client);

        expect(events[0]).toMatch(/^lock:/);
        expect(events[0]).toContain('831427010');
        expect(events.indexOf('live?:dead')).toBeGreaterThan(0);
      });

      it('removes redirects to a dead slug in every language and keeps those to a live one', async () => {
        const { service, client, slugRedirect } = buildWithLiveness();

        await service.cleanupDeadBookSlugs(
          ['dead', 'live-version', 'live-book', 'dead', 'dead-2'],
          client,
        );

        expect(slugRedirect.deleteMany).toHaveBeenCalledTimes(2);
        expect(slugRedirect.deleteMany).toHaveBeenNthCalledWith(1, {
          where: { entityType: 'book', language: { in: ALL_LANGUAGES }, newSlug: 'dead' },
        });
        expect(slugRedirect.deleteMany).toHaveBeenNthCalledWith(2, {
          where: { entityType: 'book', language: { in: ALL_LANGUAGES }, newSlug: 'dead-2' },
        });
      });

      it('takes no lock and reads nothing when there is no slug to clean', async () => {
        const { service, client, queryRaw, events } = buildWithLiveness();

        await service.cleanupDeadBookSlugs([], client);

        expect(queryRaw).not.toHaveBeenCalled();
        expect(events).toEqual([]);
      });

      it('refuses to run outside a transaction', async () => {
        const { service, slugRedirect } = build();

        await expect(
          service.cleanupDeadBookSlugs(['dead'], undefined as unknown as Prisma.TransactionClient),
        ).rejects.toThrow('only inside a transaction');
        expect(slugRedirect.deleteMany).not.toHaveBeenCalled();
      });
    });

    it('refuses the pool client passed as a transaction: the lock would be released at once', async () => {
      const slugRedirect = { deleteMany: jest.fn() };
      const pool = { slugRedirect, $queryRaw: jest.fn() } as unknown as PrismaService;
      const service = new SlugRedirectService(pool);

      await expect(service.releaseBookSlug('b', pool)).rejects.toThrow('only inside a transaction');
      expect(slugRedirect.deleteMany).not.toHaveBeenCalled();
    });
  });
});

describe('SlugRedirectService.propagateBookSlugChange (LEGACY-488)', () => {
  type Row = { entityType: string; language: Language; oldSlug: string; newSlug: string };
  type Filter = string | { in?: string[]; not?: string };
  type Version = {
    language: Language;
    slug: string;
    status: 'draft' | 'published';
    bookId: string;
  };
  const OTHER_LANGUAGES = Object.values(Language).filter((l) => l !== Language.ru);

  /** Условие запроса сверяется по всем полям: выпавший `entityType` или язык меняет итог. */
  const matches = (where: Record<string, Filter>, row: Record<string, string>): boolean =>
    Object.entries(where).every(([field, filter]) => {
      if (typeof filter === 'string') return row[field] === filter;
      if (filter.in && !filter.in.includes(row[field])) return false;
      return filter.not === undefined || row[field] !== filter.not;
    });

  const book = (language: Language, oldSlug: string, newSlug: string): Row => ({
    entityType: 'book',
    language,
    oldSlug,
    newSlug,
  });
  const OWN_BOOK = 'b1';
  const published = (
    slug: string,
    language: Language = Language.ru,
    bookId: string = OWN_BOOK,
  ): Version => ({ language, slug, status: 'published', bookId });
  const draft = (
    slug: string,
    language: Language = Language.ru,
    bookId: string = OWN_BOOK,
  ): Version => ({ language, slug, status: 'draft', bookId });

  /** Память вместо базы: строки редиректов, версии (уже после смены слага) и слаги книг. */
  const build = (
    initial: Row[],
    versions: Version[],
    bookSlugs: string[] = [],
    foreignBookSlugs: string[] = [],
  ) => {
    const rows = initial.map((row) => ({ ...row }));
    const tx = {
      slugRedirect: {
        findMany: ({ where }: { where: Record<string, Filter> }) =>
          Promise.resolve(rows.filter((row) => matches(where, row)).map((row) => ({ ...row }))),
        updateMany: ({
          where,
          data,
        }: {
          where: Record<string, Filter>;
          data: { newSlug: string };
        }) => {
          const hit = rows.filter((row) => matches(where, row));
          hit.forEach((row) => (row.newSlug = data.newSlug));
          return Promise.resolve({ count: hit.length });
        },
        createMany: ({ data }: { data: Row[] }) => {
          const fresh = data.filter(
            ({ entityType, language, oldSlug }) =>
              !rows.some((row) => matches({ entityType, language, oldSlug }, row)),
          );
          rows.push(...fresh);
          return Promise.resolve({ count: fresh.length });
        },
        deleteMany: ({ where }: { where: Record<string, Filter> }) => {
          const before = rows.length;
          rows.splice(0, rows.length, ...rows.filter((row) => !matches(where, row)));
          return Promise.resolve({ count: before - rows.length });
        },
      },
      bookVersion: {
        findFirst: ({ where }: { where: Record<string, Filter> }) =>
          Promise.resolve(versions.find((version) => matches(where, version)) ?? null),
      },
      book: {
        findFirst: ({ where }: { where: { slug: string; id?: string } }) => {
          const holder = bookSlugs.includes(where.slug)
            ? OWN_BOOK
            : foreignBookSlugs.includes(where.slug)
              ? 'other-book'
              : null;
          return Promise.resolve(
            holder && (!where.id || where.id === holder) ? { id: holder } : null,
          );
        },
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    const service = new SlugRedirectService({} as unknown as PrismaService);
    const run = (oldSlug: string, newSlug: string) =>
      service.propagateBookSlugChange(
        { bookId: OWN_BOOK, language: Language.ru, oldSlug, newSlug },
        tx as unknown as Prisma.TransactionClient,
      );
    const target = (language: Language, oldSlug: string, entityType = 'book') =>
      rows.find((row) => matches({ entityType, language, oldSlug }, row))?.newSlug;
    const cleanup = (deadSlug: string) =>
      service.cleanupDeadBookSlugs([deadSlug], tx as unknown as Prisma.TransactionClient, OWN_BOOK);
    return { run, cleanup, target, rows, versions, tx };
  };

  it('a dead old slug: every other language gets the old address and its chain rewritten', async () => {
    const { run, target } = build(
      Object.values(Language).map((language) => book(language, 'x', 'a')),
      [published('b')],
    );

    await run('a', 'b');

    for (const language of OTHER_LANGUAGES) {
      expect([language, target(language, 'x'), target(language, 'a')]).toEqual([
        language,
        'b',
        'b',
      ]);
    }
    // Язык смены ведёт `record`.
    expect(target(Language.ru, 'x')).toBe('a');
    expect(target(Language.ru, 'a')).toBeUndefined();
  });

  it('leaves rows of other entity types with the same slugs alone', async () => {
    const { run, target } = build(
      [
        { ...book(Language.en, 'x', 'a'), entityType: 'tag' },
        { ...book(Language.en, 'a', 'c'), entityType: 'tag' },
      ],
      [published('b')],
    );

    await run('a', 'b');

    expect(target(Language.en, 'x', 'tag')).toBe('a');
    expect(target(Language.en, 'a', 'tag')).toBe('c');
    expect(target(Language.en, 'a')).toBe('b');
  });

  it.each([
    ['another version', [published('b'), published('a', Language.en)], []],
    ['Book.slug', [published('b')], ['a']],
  ])('touches nothing while the old slug answers through %s', async (_, versions, bookSlugs) => {
    const { run, rows } = build([book(Language.en, 'x', 'a')], versions, bookSlugs);

    await run('a', 'b');

    expect(rows).toEqual([book(Language.en, 'x', 'a')]);
  });

  it('the new slug does not answer yet: the chain follows it, the old address gets no row', async () => {
    const { run, rows } = build(
      [book(Language.en, 'x', 'a'), book(Language.fr, 'a', 'gone')],
      [draft('b')],
    );

    await run('a', 'b');

    expect(rows).toEqual([book(Language.en, 'x', 'b'), book(Language.fr, 'a', 'gone')]);
  });

  it('published a→b, then unpublished b→c: other languages lead from a to c, not to the freed b', async () => {
    const { run, target, versions } = build([], [published('b')]);
    await run('a', 'b');

    versions.splice(0, 1, draft('c'));
    await run('b', 'c');

    for (const language of OTHER_LANGUAGES) {
      expect([language, target(language, 'a'), target(language, 'b')]).toEqual([
        language,
        'c',
        undefined,
      ]);
    }
  });

  it.each([
    ['answers', published('b')],
    ['does not answer', draft('b')],
  ])('touches nothing while a draft holds the old slug and the new one %s', async (_, renamed) => {
    const { run, rows } = build([book(Language.en, 'x', 'a')], [renamed, draft('a', Language.en)]);

    await run('a', 'b');

    expect(rows).toEqual([book(Language.en, 'x', 'a')]);
  });

  it.each([
    ['published', [published('b'), published('live', Language.en)], []],
    ['a draft', [published('b'), draft('live', Language.en)], []],
    ['Book.slug', [published('b')], ['live']],
  ])(
    'an own row whose target is %s stays and takes the chain, one nobody holds is rewritten',
    async (_, versions, bookSlugs) => {
      const { run, target } = build(
        [
          book(Language.en, 'a', 'live'),
          book(Language.en, 'x', 'a'),
          book(Language.en, 'live', 'a'),
          book(Language.fr, 'a', 'gone'),
          book(Language.fr, 'x', 'a'),
        ],
        versions,
        bookSlugs,
      );

      await run('a', 'b');

      expect(target(Language.en, 'a')).toBe('live');
      expect(target(Language.en, 'x')).toBe('live');
      // Редирект на себя не появляется.
      expect(target(Language.en, 'live')).toBe('a');
      expect(target(Language.fr, 'a')).toBe('b');
      expect(target(Language.fr, 'x')).toBe('b');
    },
  );
  it.each([
    [
      'a published version of another book',
      [published('b'), published('live', Language.en, 'other-book')],
      [],
    ],
    ['a draft of another book', [published('b'), draft('live', Language.en, 'other-book')], []],
    ['Book.slug of another book', [published('b')], ['live']],
  ])(
    'an own row whose target was taken by %s is stale: the chain does not follow it (T221)',
    async (_, versions, foreign) => {
      const { run, target } = build(
        [book(Language.en, 'a', 'live'), book(Language.en, 'x', 'a')],
        versions,
        [],
        foreign.length ? ['live'] : [],
      );

      await run('a', 'b');

      // Без сверки держателя цепочка `x` ушла бы за `live`, то есть на чужую книгу.
      expect(target(Language.en, 'x')).toBe('b');
      expect(target(Language.en, 'a')).toBe('b');
    },
  );

  it('takes the shared redirect lock before it reads or writes anything (T221)', async () => {
    const { run, tx } = build([book(Language.en, 'x', 'a')], [published('b')]);
    const read = jest.spyOn(tx.bookVersion, 'findFirst');
    const write = jest.spyOn(tx.slugRedirect, 'updateMany');

    await run('a', 'b');

    const lock = tx.$queryRaw.mock.invocationCallOrder[0];
    expect(lock).toBeLessThan(read.mock.invocationCallOrder[0]);
    expect(lock).toBeLessThan(write.mock.invocationCallOrder[0]);
  });
  describe('cleanupDeadBookSlugs с bookId: преемник из записанной строки (T231, случай 4)', () => {
    it('an unpublished successor of the book still takes the chains (блокер круга 6)', async () => {
      const { cleanup, target } = build(
        [book(Language.ru, 'a', 'b'), book(Language.ru, 'y', 'a')],
        [draft('b')],
      );

      await cleanup('a');

      expect(target(Language.ru, 'y')).toBe('b');
    });

    it('a slug still held by a draft version of the book is left alone (блокер круга 6)', async () => {
      const { cleanup, target, rows } = build(
        [book(Language.ru, 'a', 'b'), book(Language.ru, 'y', 'a'), book(Language.fr, 'x', 'a')],
        [draft('a', Language.en), published('b')],
      );
      const before = rows.map((row) => ({ ...row }));

      await cleanup('a');

      expect(rows).toEqual(before);
      expect(target(Language.ru, 'y')).toBe('a');
    });

    it('moves chains to the live successor of the book, each language to its own row first', async () => {
      const { cleanup, target, rows } = build(
        [
          book(Language.ru, 'a', 'b'),
          book(Language.es, 'a', 'c'),
          book(Language.fr, 'x', 'a'),
          book(Language.es, 'y', 'a'),
          book(Language.en, 'z', 'a'),
          book(Language.ru, 'w', 'a'),
        ],
        [published('b'), published('c', Language.es)],
      );

      await cleanup('a');

      // Своя строка языка главнее, иначе первая по порядку языков (`en, es, fr, pt, ru`): `es: a→c`.
      expect(target(Language.es, 'y')).toBe('c');
      expect(target(Language.fr, 'x')).toBe('c');
      expect(target(Language.en, 'z')).toBe('c');
      expect(target(Language.ru, 'w')).toBe('b');
      expect(rows.filter((row) => row.newSlug === 'a')).toEqual([]);
      // Строки с мёртвого слага — уже записанные — остаются, новых не пишется.
      expect(target(Language.ru, 'a')).toBe('b');
      expect(target(Language.en, 'a')).toBeUndefined();
    });

    it('a row from the successor itself is removed instead of becoming a redirect to itself', async () => {
      const { cleanup, target, rows } = build(
        [book(Language.en, 'a', 'b'), book(Language.en, 'b', 'a')],
        [published('b', Language.en)],
      );

      await cleanup('a');

      expect(target(Language.en, 'b')).toBeUndefined();
      expect(rows.some((row) => row.oldSlug === row.newSlug)).toBe(false);
    });

    it.each([
      ['a successor of another book', [published('b', Language.ru, 'other-book')], [] as string[]],
      ['the Book.slug of another book', [], ['b']],
    ])(
      '%s is not a successor: chains to the dead slug are removed',
      async (_, versions, foreign) => {
        const { cleanup, target } = build(
          [book(Language.ru, 'a', 'b'), book(Language.fr, 'x', 'a')],
          versions,
          [],
          foreign,
        );

        await cleanup('a');

        expect(target(Language.fr, 'x')).toBeUndefined();
      },
    );
  });
});
