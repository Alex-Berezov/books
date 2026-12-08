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
    return {
      slugRedirect,
      service: new SlugRedirectService({ slugRedirect } as unknown as PrismaService),
    };
  };

  it('releaseBookSlug: removes book redirects from the slug in every language', async () => {
    const { service, slugRedirect } = build();

    await service.releaseBookSlug('b');

    expect(slugRedirect.deleteMany).toHaveBeenCalledTimes(1);
    expect(slugRedirect.deleteMany).toHaveBeenCalledWith({
      where: { entityType: 'book', language: { in: ALL_LANGUAGES }, oldSlug: 'b' },
    });
  });

  it('record, book: the leftover redirect goes in every language, the chain stays in the language of the change', async () => {
    const { service, slugRedirect } = build();

    await service.record({ entityType: 'book', language: Language.ru, oldSlug: 'a', newSlug: 'b' });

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
    const { service, slugRedirect } = build();

    await service.recordBaseSlugChange('book', 'a', 'b');

    expect(slugRedirect.deleteMany).toHaveBeenCalledTimes(1);
    expect(slugRedirect.deleteMany).toHaveBeenCalledWith({
      where: { entityType: 'book', language: { in: ALL_LANGUAGES }, oldSlug: 'b' },
    });
    expect(slugRedirect.upsert).toHaveBeenCalledTimes(ALL_LANGUAGES.length);
    expect(slugRedirect.updateMany).toHaveBeenCalledTimes(ALL_LANGUAGES.length);
  });
});

describe('SlugRedirectService.propagateBookSlugChange (LEGACY-488)', () => {
  type Row = { entityType: string; language: Language; oldSlug: string; newSlug: string };
  type Filter = string | { in?: string[]; not?: string };
  type Version = { language: Language; slug: string; status: 'draft' | 'published' };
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
  const published = (slug: string, language: Language = Language.ru): Version => ({
    language,
    slug,
    status: 'published',
  });
  const draft = (slug: string, language: Language = Language.ru): Version => ({
    language,
    slug,
    status: 'draft',
  });

  /** Память вместо базы: строки редиректов, версии (уже после смены слага) и слаги книг. */
  const build = (initial: Row[], versions: Version[], bookSlugs: string[] = []) => {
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
      },
      bookVersion: {
        findFirst: ({ where }: { where: Record<string, Filter> }) =>
          Promise.resolve(versions.find((version) => matches(where, version)) ?? null),
      },
      book: {
        findFirst: ({ where }: { where: { slug: string } }) =>
          Promise.resolve(bookSlugs.includes(where.slug) ? { id: 'b' } : null),
      },
    };
    const service = new SlugRedirectService({} as unknown as PrismaService);
    const run = (oldSlug: string, newSlug: string) =>
      service.propagateBookSlugChange(
        { language: Language.ru, oldSlug, newSlug },
        tx as unknown as Prisma.TransactionClient,
      );
    const target = (language: Language, oldSlug: string, entityType = 'book') =>
      rows.find((row) => matches({ entityType, language, oldSlug }, row))?.newSlug;
    return { run, target, rows, versions };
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
});
