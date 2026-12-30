import { BadRequestException, ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { SeoService } from './seo.service';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthorService } from '../author/author.service';
import type { SeoUsageService } from '../seo-core/seo-usage.service';
import { GeoBlockRuleService } from '../geo-block/geo-block-rule.service';
import { SlugRedirectService } from '../slug-redirect/slug-redirect.service';
import { AdminAuditService } from '../../shared/admin-audit/admin-audit.service';
import { CategoryTreeService, CATEGORY_TREE_MAX_DEPTH } from '../category/category-tree.service';
import { Language } from '@prisma/client';
import { DEGRADED_RESPONSE } from '../../common/interceptors/degraded-response';
import { VERSION_TRAITS_COUNT } from '../book/version-traits';

type PrismaStub = {
  book: { findUnique: jest.Mock };
  bookVersion: { findUnique: jest.Mock; findMany: jest.Mock; findFirst: jest.Mock };
  page: { findFirst: jest.Mock; findMany: jest.Mock; findUnique: jest.Mock };
  seo: { findUnique: jest.Mock };
  bookCategory: { findMany: jest.Mock };
  bookRating: { findMany: jest.Mock; aggregate: jest.Mock };
  categoryTranslation: { findUnique: jest.Mock; findFirst: jest.Mock; findMany: jest.Mock };
  category: { findUnique: jest.Mock };
  tagTranslation: { findUnique: jest.Mock; findMany: jest.Mock };
  comment: { findMany: jest.Mock };
  authorTranslation: { findMany: jest.Mock };
};

/**
 * Счётчики версии для признаков (`version-traits.ts`, `F09-9` п.7b): текст с главами и аудио — шаблон
 * меты обещает и чтение, и слушание. Версия без аудио — свой тест (README `F09` D9).
 */
const TEXT_AUDIO_COUNTS = { chapters: 2, audioChapters: 1, summaries: 0, analyses: 0 };

const createPrismaStub = (): PrismaStub => ({
  book: { findUnique: jest.fn() },
  bookVersion: { findUnique: jest.fn(), findMany: jest.fn(), findFirst: jest.fn() },
  page: { findFirst: jest.fn(), findMany: jest.fn(), findUnique: jest.fn() },
  seo: { findUnique: jest.fn() },
  bookCategory: { findMany: jest.fn().mockResolvedValue([]) },
  bookRating: {
    findMany: jest.fn().mockResolvedValue([]),
    // 🔴 `LEGACY-307`. Среднее и количество считает база: `findMany` без
    // потолка тянул в память все строки рейтинга книги ради двух чисел.
    aggregate: jest.fn().mockResolvedValue({ _avg: { score: null }, _count: { _all: 0 } }),
  },
  categoryTranslation: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
  category: { findUnique: jest.fn() },
  tagTranslation: { findUnique: jest.fn(), findMany: jest.fn() },
  comment: { findMany: jest.fn().mockResolvedValue([]) },
  authorTranslation: { findMany: jest.fn().mockResolvedValue([]) },
});

describe('SeoService (unit)', () => {
  let service: SeoService;
  let prisma: PrismaStub;
  const ORIGINAL_ENV = process.env;
  type SeoBundle = {
    meta: { canonicalUrl: string; title: string; description?: string | null };
    openGraph: { image?: { url: string; alt?: string }; type?: string };
    twitter: { card: string };
    breadcrumbPath?: Array<{ name: string; slug: string }>;
    schema?: {
      event?: {
        name: string;
        description?: string;
        startDate?: string;
        endDate?: string;
        url?: string;
        image?: string;
        location?: {
          name: string;
          street?: string;
          city?: string;
          region?: string;
          postal?: string;
          country?: string;
        };
      };
    };
  };

  beforeEach(() => {
    prisma = createPrismaStub();
    const geo = { assertAccess: jest.fn() };
    service = new SeoService(
      prisma as unknown as PrismaService,
      new CategoryTreeService(prisma as unknown as PrismaService),
      // LEGACY-006: настоящий AuthorService на том же стабе — слаг автора в разметке
      // берётся из `authorTranslation.findMany`, а не собирается из имени.
      new AuthorService(
        prisma as unknown as PrismaService,
        {} as unknown as SlugRedirectService,
        // `LEGACY-015`, пачка `T21`: писатель журнала обязателен по конструктору, но этот
        // файл удаление автора не трогает вовсе — `record` здесь не зовётся ни разу.
        { record: jest.fn() } as unknown as AdminAuditService,
      ),
      geo as unknown as GeoBlockRuleService,
      { refreshQuietly: jest.fn() } as unknown as SeoUsageService,
    );
    process.env = { ...ORIGINAL_ENV, PUBLIC_SITE_URL: 'http://localhost:5000/static' };
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    jest.resetAllMocks();
  });

  describe('resolvePublic(version)', () => {
    it('returns canonical without language prefix and ignores seo canonical override', async () => {
      prisma.bookVersion.findFirst.mockResolvedValueOnce({
        id: 'v1',
        title: 'Title',
        author: 'Author',
        description: 'Desc',
        coverImageUrl: 'http://img/cover.jpg',
        seoId: 10,
        status: 'published',
        type: 'text',
        _count: TEXT_AUDIO_COUNTS,
        language: 'en',
        slug: 'v1-slug',
        book: { slug: 'book-slug' },
      });
      prisma.seo.findUnique.mockResolvedValueOnce({
        id: 10,
        canonicalUrl: 'https://evil/override',
      });

      const bundle = (await service.resolvePublic('version', 'v1')) as unknown as SeoBundle;
      expect(bundle.meta.canonicalUrl).toBe('http://localhost:5000/static/versions/v1');
      // Свой слаг версии важнее слага книги (`bookCardSlug`, `LEGACY-472`).
      expect(JSON.stringify((bundle as { schema?: unknown }).schema)).toContain(
        '/en/book/v1-slug#book',
      );
      expect(bundle.meta.title).toBe('Title by Author | Read & Listen Free | Bibliaris');
      expect(bundle.openGraph.image).toEqual({
        url: 'http://img/cover.jpg',
        alt: 'Title by Author | Read & Listen Free | Bibliaris',
      });
      expect(bundle.twitter.card).toBe('summary_large_image');
    });

    // README `F09` D9, решение `F09 | F09-9 п.7b` 8: шаблон без меты ядра обещает только то, что есть.
    it('a text version without audio: the template title promises reading online, not listening', async () => {
      prisma.bookVersion.findFirst.mockResolvedValueOnce({
        id: 'v1',
        title: 'Title',
        author: 'Author',
        description: '',
        coverImageUrl: 'http://img/cover.jpg',
        seoId: null,
        status: 'published',
        type: 'text',
        _count: { chapters: 2, audioChapters: 0, summaries: 1, analyses: 0 },
        language: 'en',
        slug: 'v1-slug',
        book: { slug: 'book-slug' },
      });
      const bundle = (await service.resolvePublic('version', 'v1')) as unknown as SeoBundle;
      expect(bundle.meta.title).toBe('Title by Author | Read Online Free | Bibliaris');
      expect(bundle.meta.description).toBe(
        'Read Title by Author online for free. Read a short summary of the book on Bibliaris.',
      );
      // Счётчики признаков просятся в той же выборке версии, без второго запроса.
      expect(prisma.bookVersion.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ type: true, _count: VERSION_TRAITS_COUNT }) as object,
        }),
      );
      expect(prisma.bookVersion.findFirst).toHaveBeenCalledTimes(1);
    });

    // `LEGACY-400`, пачка `T86`: черновик не резолвится — фильтр статуса стоит в самом запросе.
    it('ищет только опубликованную версию: черновик — 404 как несуществующая', async () => {
      prisma.bookVersion.findFirst.mockResolvedValueOnce(null);
      await expect(service.resolvePublic('version', 'draft-id')).rejects.toThrow(
        new NotFoundException('BookVersion not found'),
      );
      expect(prisma.bookVersion.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.bookVersion.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'draft-id', status: 'published' } }),
      );
    });

    it('throws 404 when version not found', async () => {
      prisma.bookVersion.findFirst.mockResolvedValueOnce(null);
      await expect(service.resolvePublic('version', 'nope')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('resolvePublic(book)', () => {
    it('reads versions in a fixed order, so the versions[0] fallback is stable (LEGACY-484)', async () => {
      await service.resolvePublic('book', 'book-slug');

      expect(prisma.bookVersion.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.bookVersion.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { language: 'asc' } }),
      );
    });

    it('leads canonical and JSON-LD of a version without its own slug to the book slug (LEGACY-472)', async () => {
      prisma.bookVersion.findFirst.mockResolvedValue(null);
      prisma.book.findUnique.mockResolvedValue({ id: 'b1', slug: 'book-slug' });
      prisma.bookVersion.findMany.mockResolvedValue([
        {
          id: 'v-en',
          bookId: 'b1',
          language: 'en',
          title: 'T EN',
          author: 'A',
          description: 'D EN',
          coverImageUrl: null,
          seoId: null,
          slug: null,
          status: 'published',
          type: 'text',
          _count: TEXT_AUDIO_COUNTS,
          book: { slug: 'book-slug' },
        },
      ]);
      const bundle = (await service.resolvePublic('book', 'v-en-other-slug', {
        pathLang: 'en' as Language,
      })) as unknown as SeoBundle & { schema: { '@graph': Array<{ url?: string }> } };
      expect(bundle.meta.canonicalUrl).toBe('http://localhost:5000/static/en/book/book-slug');
      expect(JSON.stringify(bundle.schema)).not.toContain('/en/book/v-en');
      expect(JSON.stringify(bundle.schema)).toContain('/en/book/book-slug#book');
      // Слаг книги и счётчики признаков (`F09-9` п.7b) приходят той же выборкой версий, а не отдельным запросом.
      expect(prisma.bookVersion.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.bookVersion.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: {
            id: true,
            bookId: true,
            authorId: true,
            primaryCategoryId: true,
            seoId: true,
            language: true,
            slug: true,
            status: true,
            type: true,
            title: true,
            author: true,
            description: true,
            coverImageUrl: true,
            book: { select: { slug: true } },
            _count: VERSION_TRAITS_COUNT,
          },
        }),
      );
      const args = prisma.bookVersion.findMany.mock.calls[0][0];
      expect(args.include).toBeUndefined();
    });

    // `F09-9` п.7b: признаки шаблона берутся у выбранной версии языка, а не у первой в списке.
    it('the book page template promises what the chosen language version has', async () => {
      prisma.bookVersion.findFirst.mockResolvedValue(null);
      prisma.book.findUnique.mockResolvedValue({ id: 'b1', slug: 'book-slug' });
      const row = (language: string, audioChapters: number) => ({
        id: `v-${language}`,
        bookId: 'b1',
        language,
        title: 'T',
        author: 'A',
        description: '',
        coverImageUrl: null,
        seoId: null,
        slug: null,
        status: 'published',
        type: 'text',
        _count: { chapters: 2, audioChapters, summaries: 0, analyses: 0 },
        book: { slug: 'book-slug' },
      });
      prisma.bookVersion.findMany.mockResolvedValue([row('en', 3), row('ru', 0)]);
      const bundle = (await service.resolvePublic('book', 'book-slug', {
        pathLang: 'ru' as Language,
      })) as unknown as SeoBundle;
      expect(bundle.meta.title).toBe('T — A | Читать онлайн бесплатно');
      expect(bundle.meta.title).not.toMatch(/слуша/i);
      // Своего описания нет — мета по признакам, а не редакционная заглушка с аудио, персонажами и темами.
      expect(bundle.meta.description).not.toMatch(/слуша|аудио|персонаж|цитат|знаменит/i);
      expect(bundle.meta.description).toContain('бесплатно');
    });

    it('hreflang of a version without its own slug carries the book slug, same as canonical (LEGACY-489)', async () => {
      prisma.bookVersion.findFirst.mockResolvedValue(null);
      prisma.book.findUnique.mockResolvedValue({ id: 'b1', slug: 'book-slug' });
      const row = (language: string, slug: string | null) => ({
        id: `v-${language}`,
        bookId: 'b1',
        language,
        title: 'T',
        author: 'A',
        description: 'D',
        coverImageUrl: null,
        seoId: null,
        slug,
        status: 'published',
        type: 'text',
        _count: TEXT_AUDIO_COUNTS,
        book: { slug: 'book-slug' },
      });
      prisma.bookVersion.findMany.mockResolvedValue([row('en', null), row('ru', 'gamlet')]);
      const bundle = (await service.resolvePublic('book', 'book-slug', {
        pathLang: 'en' as Language,
      })) as unknown as SeoBundle & { hreflangs: Array<{ hreflang: string; href: string }> };
      const byLang = Object.fromEntries(bundle.hreflangs.map((h) => [h.hreflang, h.href]));
      expect(byLang.en).toBe(bundle.meta.canonicalUrl);
      expect(byLang.en).toBe('http://localhost:5000/static/en/book/book-slug');
      expect(byLang.ru).toBe('http://localhost:5000/static/ru/book/gamlet');
      expect(byLang['x-default']).toBe(byLang.en);
    });

    it('version page JSON-LD of a version without slug uses the book slug (LEGACY-472)', async () => {
      prisma.bookVersion.findFirst.mockResolvedValueOnce({
        id: 'v1',
        title: 'Title',
        author: 'Author',
        description: 'Desc',
        coverImageUrl: null,
        seoId: null,
        status: 'published',
        type: 'text',
        _count: TEXT_AUDIO_COUNTS,
        language: 'en',
        slug: null,
        book: { slug: 'book-slug' },
      });
      const bundle = await service.resolvePublic('version', 'v1');
      const ld = JSON.stringify((bundle as { schema: unknown }).schema);
      expect(ld).toContain('/en/book/book-slug#book');
      expect(ld).not.toContain('/en/book/v1');
      expect(prisma.bookVersion.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.bookVersion.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ book: { select: { slug: true } } }),
        }),
      );
    });

    beforeEach(() => {
      prisma.bookVersion.findFirst.mockResolvedValue(null);
      prisma.book.findUnique.mockResolvedValue({ id: 'b1', slug: 'book-slug' });
      prisma.bookVersion.findMany.mockResolvedValue([
        {
          id: 'v-en',
          bookId: 'b1',
          language: 'en',
          title: 'T EN',
          author: 'A',
          description: 'D EN',
          coverImageUrl: 'http://img/en.jpg',
          seoId: null,
          slug: 't-en',
          book: { slug: 'book-slug' },
          status: 'published',
          type: 'text',
          _count: TEXT_AUDIO_COUNTS,
        },
        {
          id: 'v-es',
          bookId: 'b1',
          language: 'es',
          title: 'T ES',
          author: 'A',
          description: 'D ES',
          coverImageUrl: 'http://img/es.jpg',
          seoId: null,
          slug: 't-es',
          book: { slug: 'book-slug' },
          status: 'published',
          type: 'text',
          _count: TEXT_AUDIO_COUNTS,
        },
      ]);
    });

    it('prefers path language when available', async () => {
      const bundle = (await service.resolvePublic('book', 'book-slug', {
        pathLang: 'es' as Language,
      })) as unknown as SeoBundle;
      expect(bundle.meta.canonicalUrl).toBe('http://localhost:5000/static/es/book/t-es');
      expect(bundle.meta.title).toBe('T ES de A | Leer y escuchar gratis');
    });

    it('uses query lang when path lang is not provided', async () => {
      const bundle = (await service.resolvePublic('book', 'book-slug', {
        queryLang: 'en',
      })) as unknown as SeoBundle;
      expect(bundle.meta.canonicalUrl).toBe('http://localhost:5000/static/en/book/t-en');
      expect(bundle.meta.title).toBe('T EN by A | Read & Listen Free | Bibliaris');
    });

    /**
     * 🔴 `LEGACY-104`. `Accept-Language` в выборе языка не участвует вовсе:
     * контроллер его не читает, а поле `acceptLanguage` снято и из
     * `ResolvePublicOptions`. Оба резолвера объявлены `public, s-maxage=300`,
     * а общий кэш ключует по URL — значит язык обязан складываться только
     * из адреса.
     *
     * Здесь проверяется, что без пути и без query выбор кончается
     * на `DEFAULT_LANGUAGE` (`en`): именно это делает тело чистой функцией
     * адреса. Ветку `Accept-Language` в самой `resolveRequestedLanguage`
     * правка не трогала — её читают приватные маршруты через свои сервисы.
     */
    it('без пути и query уходит на DEFAULT_LANGUAGE, а не на язык заголовка', async () => {
      const bundle = (await service.resolvePublic('book', 'book-slug', {})) as unknown as SeoBundle;
      expect(bundle.meta.canonicalUrl).toBe('http://localhost:5000/static/en/book/t-en');
      expect(bundle.meta.title).toBe('T EN by A | Read & Listen Free | Bibliaris');
    });

    it('handles no versions by using default language and book slug title', async () => {
      prisma.bookVersion.findMany.mockResolvedValueOnce([]);
      const bundle = (await service.resolvePublic('book', 'book-slug', {
        pathLang: 'en' as Language,
      })) as unknown as SeoBundle;
      expect(bundle.meta.canonicalUrl).toBe('http://localhost:5000/static/en/book/book-slug');
      expect(bundle.meta.title).toBe('Book book-slug');
    });
  });

  /**
   * 🔴 LEGACY-006. Ссылка на автора в разметке `schema.org` собиралась слагификацией
   * строки-имени: `(chosen.author || '').trim().toLowerCase().replace(/\s+/g, '-')`.
   * Настоящий публичный адрес автора — это `AuthorTranslation.slug`, и он бывает
   * транслитерацией: «Сунь-цзы» лежит под `sun-czy`, а слагификация давала `sun-tzu`.
   * То есть `@id` и `url` автора в разметке вели в 404.
   */
  describe('resolvePublic(book): слаг автора в разметке (LEGACY-006)', () => {
    const arrangeBook = (versionOverrides: Record<string, unknown> = {}) => {
      prisma.bookVersion.findFirst.mockResolvedValue(null);
      prisma.book.findUnique.mockResolvedValue({ id: 'b1', slug: 'book-slug' });
      prisma.bookVersion.findMany.mockResolvedValue([
        {
          id: 'v-ru',
          bookId: 'b1',
          language: 'ru',
          title: 'Искусство войны',
          author: 'Сунь-цзы',
          description: 'D',
          coverImageUrl: null,
          seoId: null,
          slug: 'iskusstvo-vojny',
          status: 'published',
          type: 'text',
          _count: TEXT_AUDIO_COUNTS,
          authorId: 'author-1',
          ...versionOverrides,
        },
      ]);
    };

    const authorOf = (bundle: SeoBundle): Record<string, unknown> | undefined => {
      const graph = (bundle.schema as { '@graph'?: Array<Record<string, unknown>> })['@graph'];
      const book = graph?.find((node) => node['@type'] === 'Book');
      return book?.author as Record<string, unknown> | undefined;
    };

    it('берёт адрес автора из справочника, а не собирает его из имени', async () => {
      arrangeBook();
      prisma.authorTranslation.findMany.mockResolvedValue([
        { authorId: 'author-1', language: 'ru', slug: 'sun-czy' },
      ]);

      const bundle = (await service.resolvePublic('book', 'book-slug', {
        pathLang: 'ru' as Language,
      })) as unknown as SeoBundle;

      const author = authorOf(bundle);
      expect(author?.url).toBe('http://localhost:5000/static/ru/author/sun-czy');
      expect(author?.['@id']).toBe('http://localhost:5000/static/ru/author/sun-czy#person');
      // Имя остаётся как есть — правка меняет адрес, а не подпись.
      expect(author?.name).toBe('Сунь-цзы');

      expect(prisma.authorTranslation.findMany).toHaveBeenCalledTimes(1);
      // 🔴 Язык спрашивается **строго** тот, что у страницы: английского фолбэка нет.
      // Слаг живёт только в паре с языком, и `en`-слаг под `/ru` — гарантированный 404.
      expect(prisma.authorTranslation.findMany).toHaveBeenCalledWith({
        where: { authorId: { in: ['author-1'] }, language: { in: ['ru'] } },
        select: { authorId: true, language: true, slug: true },
      });
      // Исправный ответ пометки не несёт — иначе проверка выше проходила бы всегда.
      expect((bundle as unknown as Record<symbol, unknown>)[DEGRADED_RESPONSE]).toBeUndefined();
    });

    // Перевода на язык нет — адреса нет вовсе. Ссылка на несуществующую страницу
    // хуже её отсутствия: автор в разметке остаётся назван, но без `url` и `@id`.
    it('не выдаёт адрес автора, когда перевода на язык нет', async () => {
      arrangeBook();
      prisma.authorTranslation.findMany.mockResolvedValue([]);

      const bundle = (await service.resolvePublic('book', 'book-slug', {
        pathLang: 'ru' as Language,
      })) as unknown as SeoBundle;

      const author = authorOf(bundle);
      expect(author?.name).toBe('Сунь-цзы');
      expect(author?.url).toBeUndefined();
      expect(author?.['@id']).toBeUndefined();
    });

    // Отказ базы на слаге автора — это деградация, а не 500: адрес автора необязателен,
    // и его потеря обязана вести себя как потеря жанров, рейтинга и отзывов рядом
    // (`LEGACY-277`, `LEGACY-305`). Иначе страница книги остаётся вовсе без мета-блока.
    it('не роняет ответ, когда справочник авторов отказал', async () => {
      arrangeBook();
      prisma.authorTranslation.findMany.mockRejectedValue(new Error('db is down'));

      const bundle = (await service.resolvePublic('book', 'book-slug', {
        pathLang: 'ru' as Language,
      })) as unknown as SeoBundle;

      expect(bundle.meta.canonicalUrl).toBe('http://localhost:5000/static/ru/book/iskusstvo-vojny');
      const author = authorOf(bundle);
      expect(author?.name).toBe('Сунь-цзы');
      expect(author?.url).toBeUndefined();
      // 🔴 Пометка обязательна, а не приятна: без неё обеднённый ответ уходит
      // в `PublicCacheInterceptor` с обычным `public, s-maxage=300` и оседает на CDN
      // на весь TTL вместо короткого кэша деградации (`LEGACY-305`).
      expect((bundle as unknown as Record<symbol, unknown>)[DEGRADED_RESPONSE]).toBe(true);
    });

    // Ключа автора у версии нет — в справочник не ходим вовсе.
    it('не ходит в справочник, когда у версии нет ключа автора', async () => {
      arrangeBook({ authorId: null });

      const bundle = (await service.resolvePublic('book', 'book-slug', {
        pathLang: 'ru' as Language,
      })) as unknown as SeoBundle;

      expect(authorOf(bundle)?.url).toBeUndefined();
      expect(prisma.authorTranslation.findMany).not.toHaveBeenCalled();
    });
  });

  describe('resolvePublic(page)', () => {
    it('chooses page by effective language and prefixes canonical', async () => {
      prisma.page.findMany.mockResolvedValueOnce([
        { id: 'p-en', language: 'en', slug: 'about' },
        { id: 'p-es', language: 'es', slug: 'about' },
      ]);
      prisma.page.findUnique.mockResolvedValueOnce({
        id: 'p-es',
        slug: 'about',
        title: 'Sobre',
        content: 'Content',
        seoId: null,
        status: 'published',
      });

      const bundle = (await service.resolvePublic('page', 'about', {
        pathLang: 'es' as Language,
      })) as unknown as SeoBundle;
      expect(bundle.meta.canonicalUrl).toBe('http://localhost:5000/static/es/pages/about');
      expect(bundle.meta.title).toBe('Sobre | Bibliaris');
    });

    it('throws when no published pages found', async () => {
      prisma.page.findMany.mockResolvedValueOnce([]);
      await expect(service.resolvePublic('page', 'about')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('includes schema.event when SEO contains event fields', async () => {
      prisma.page.findMany.mockResolvedValueOnce([{ id: 'p-en', language: 'en', slug: 'event' }]);
      prisma.page.findUnique.mockResolvedValueOnce({
        id: 'p-en',
        slug: 'event',
        title: 'Event page',
        content: 'Event Content',
        seoId: 77,
        status: 'published',
      });
      prisma.seo.findUnique.mockResolvedValueOnce({
        id: 77,
        eventName: 'Book Fair',
        eventDescription: 'Annual book fair',
        eventStartDate: new Date('2025-10-01T10:00:00Z'),
        eventEndDate: new Date('2025-10-02T18:00:00Z'),
        eventUrl: 'https://example.org/event',
        eventImageUrl: 'https://img/event.jpg',
        eventLocationName: 'Expo Center',
        eventLocationStreet: 'Main St 1',
        eventLocationCity: 'City',
        eventLocationRegion: 'Region',
        eventLocationPostal: '12345',
        eventLocationCountry: 'US',
      });

      const bundle = (await service.resolvePublic('page', 'event', {
        pathLang: 'en' as Language,
      })) as unknown as SeoBundle;

      expect(bundle.schema?.event).toEqual({
        name: 'Book Fair',
        description: 'Annual book fair',
        startDate: '2025-10-01T10:00:00.000Z',
        endDate: '2025-10-02T18:00:00.000Z',
        url: 'https://example.org/event',
        image: 'https://img/event.jpg',
        location: {
          name: 'Expo Center',
          street: 'Main St 1',
          city: 'City',
          region: 'Region',
          postal: '12345',
          country: 'US',
        },
      });
    });
  });

  /**
   * 🔴 `LEGACY-309`. Ветки `category`, `collection` и `genre` были копиями друг
   * друга: 34 строки различий из 130, остальное совпадало дословно, а имя типа
   * писалось руками отдельным литералом в каждой копии. Правка любого правила
   * публичной выдачи таксономии проходила мимо двух копий из трёх, и ни
   * компилятор, ни линт этого не видели — литерал брался из допустимого union.
   * Отсюда `LEGACY-273` (в ветку `genre` вписали `'collection'`) и три из семи
   * блоков `LEGACY-277`.
   *
   * 🔴 `LEGACY-316`. Четвёртой копией оставалась ветка `tag`: в `Location`
   * записи `309` она не входила. Набор расширен с трёх типов до четырёх —
   * до правки он краснел на теге третьим ожиданием (`breadcrumbPath` не отдавался
   * вовсе), и это и есть та расходимость, ради которой запись заведена.
   *
   * ⚠️ Спека на один тип таксономии тут бесполезна по определению: она зеленела
   * и на разошедшихся копиях. Проверять надо все четыре одним набором ожиданий.
   */
  /**
   * 🔴 `LEGACY-317`. Сборка публичного ответа лежала в четырёх копиях, а сам
   * `resolvePublic` был методом на 733 строки. Перед тем как их сводить, форма
   * ответа каждой из шести веток зафиксирована здесь — иначе рефакторинг
   * «заодно» добавил бы недостающие поля, а это смена публичного контракта
   * (решение арбитра от 30.08.2026: публичный ответ не меняется ни на одном
   * типе).
   *
   * ⚠️ Проверяется именно **набор полей верхнего уровня**, а не значения:
   * отличия веток вычитающие, и стеречь надо ровно их. У `version` нет
   * `hreflangs` и `breadcrumbPath`, у `page` и `catalog` нет `breadcrumbPath` —
   * и `endpoints.md:198` описывает это как поведение, а не как недоделку.
   *
   * ⚠️ Ожидаемые наборы выписаны здесь руками. Собранные из ответа самого
   * сервиса, они сверяли бы объект сам с собой (`L-016`) и зеленели бы
   * на любом изменении формы.
   */
  describe('resolvePublic: форма ответа каждой ветки (LEGACY-317)', () => {
    const TERM_KEYS = ['meta', 'openGraph', 'twitter', 'schema', 'hreflangs', 'breadcrumbPath'];

    const seedVersion = () => {
      prisma.bookVersion.findFirst.mockResolvedValueOnce({
        id: 'v1',
        title: 'Title',
        author: 'Author',
        description: 'Desc',
        coverImageUrl: 'http://img/cover.jpg',
        seoId: null,
        status: 'published',
        type: 'text',
        _count: TEXT_AUDIO_COUNTS,
        language: 'en',
        slug: 'v1-slug',
        book: { slug: 'book-slug' },
      });
    };

    const seedBook = () => {
      prisma.bookVersion.findFirst.mockResolvedValue(null);
      prisma.book.findUnique.mockResolvedValue({ id: 'b1', slug: 'book-slug' });
      prisma.bookVersion.findMany.mockResolvedValue([
        {
          id: 'v-en',
          bookId: 'b1',
          language: 'en',
          title: 'T EN',
          author: 'A',
          description: 'D EN',
          coverImageUrl: 'http://img/en.jpg',
          seoId: null,
          slug: 't-en',
          book: { slug: 'book-slug' },
          status: 'published',
          type: 'text',
          _count: TEXT_AUDIO_COUNTS,
        },
      ]);
    };

    const seedPage = () => {
      prisma.page.findMany.mockResolvedValueOnce([{ id: 'p-en', language: 'en', slug: 'about' }]);
      prisma.page.findUnique.mockResolvedValueOnce({
        id: 'p-en',
        slug: 'about',
        title: 'About',
        content: 'Content',
        seoId: null,
        status: 'published',
        language: 'en',
      });
      prisma.page.findMany.mockResolvedValueOnce([{ id: 'p-en', language: 'en', slug: 'about' }]);
    };

    const seedTaxonomy = () => {
      const row = {
        id: 'tt-en',
        categoryId: 'tax-1',
        language: Language.en,
        slug: 'the-term',
        name: 'The Term',
        description: null,
        seoId: null,
        autoIndexable: true,
        category: {
          id: 'tax-1',
          name: 'The Term',
          slug: 'the-term',
          type: 'genre',
          parentId: null,
          indexable: true,
        },
      };
      prisma.categoryTranslation.findMany.mockResolvedValueOnce([row]).mockResolvedValueOnce([row]);
    };

    const seedTag = () => {
      const row = {
        id: 'tt-en',
        tagId: 'tag-1',
        language: Language.en,
        slug: 'the-term',
        name: 'The Term',
        description: null,
        seoId: null,
        indexable: true,
        autoIndexable: true,
        tag: { id: 'tag-1', name: 'The Term', slug: 'the-term', indexable: true },
      };
      prisma.tagTranslation.findMany.mockResolvedValueOnce([row]).mockResolvedValueOnce([row]);
    };

    const CASES = [
      ['version', 'v1', seedVersion, ['meta', 'openGraph', 'twitter', 'schema']],
      ['book', 'book-slug', seedBook, TERM_KEYS],
      ['page', 'about', seedPage, ['meta', 'openGraph', 'twitter', 'schema', 'hreflangs']],
      ['genre', 'the-term', seedTaxonomy, TERM_KEYS],
      ['tag', 'the-term', seedTag, TERM_KEYS],
      [
        'catalog',
        'catalog',
        () => undefined,
        ['meta', 'openGraph', 'twitter', 'schema', 'hreflangs'],
      ],
    ] as const;

    it.each(CASES)(
      'ветка %s отдаёт ровно свой набор полей верхнего уровня',
      async (type, id, seed, expectedKeys) => {
        seed();
        const bundle = await service.resolvePublic(type, id, { pathLang: 'en' as Language });
        expect(Object.keys(bundle).sort()).toEqual([...expectedKeys].sort());
      },
    );

    it.each(CASES)(
      'у ветки %s канонический адрес один и тот же в meta, openGraph и @graph',
      async (type, id, seed) => {
        seed();
        const bundle = (await service.resolvePublic(type, id, {
          pathLang: 'en' as Language,
        })) as unknown as {
          meta: { canonicalUrl: string };
          openGraph: { url: string };
          schema: { '@graph': Array<{ '@id'?: string }> };
        };

        const canonical = bundle.meta.canonicalUrl;
        expect(canonical).toEqual(expect.stringContaining('http'));
        expect(bundle.openGraph.url).toBe(canonical);
        expect(bundle.schema['@graph'][0]['@id']).toBe(`${canonical}#webpage`);
      },
    );
  });

  /**
   * `LEGACY-317`. Название раздела «Каталог» на пяти языках стояло в резолвере
   * вложенными тернарниками, хотя рядом лежал `getHomeName` с тем же словарём
   * в `switch`, а `TAXONOMY_PAGES` держал третий такой словарь для подборок.
   *
   * ⚠️ Этот набор написан ДО замены лесенки словарём и на её выводе: он
   * фиксирует ровно те строки, которые ветка отдавала раньше. Иначе «перевели
   * на словарь» и «заодно поправили перевод» стали бы одной неразличимой
   * правкой, а меняется здесь публичная разметка хлебных крошек.
   */
  describe('resolvePublic(catalog): названия крошек по языкам (LEGACY-317)', () => {
    it.each([
      ['en', 'Home', 'Catalog'],
      ['ru', 'Главная', 'Каталог'],
      ['es', 'Inicio', 'Catálogo'],
      ['pt', 'Início', 'Catálogo'],
      ['fr', 'Accueil', 'Catalogue'],
    ] as const)('%s: главная — «%s», каталог — «%s»', async (lang, home, catalog) => {
      const bundle = (await service.resolvePublic('catalog', 'catalog', {
        pathLang: lang as Language,
      })) as unknown as {
        schema: { '@graph': Array<{ itemListElement?: Array<{ name: string }> }> };
      };

      const crumbs = bundle.schema['@graph']
        .map((node) => node.itemListElement)
        .find((items): items is Array<{ name: string }> => Array.isArray(items));

      expect(crumbs?.map((item) => item.name)).toEqual([home, catalog]);
    });
  });

  describe.each([
    ['category', 'Category translation not found', [] as Array<{ name: string; slug: string }>],
    [
      'collection',
      'Collection not found',
      [{ name: 'Collections', slug: 'collections' }] as Array<{ name: string; slug: string }>,
    ],
    ['genre', 'Genre translation not found', [] as Array<{ name: string; slug: string }>],
    ['tag', 'Tag translation not found', [] as Array<{ name: string; slug: string }>],
  ] as const)(
    'resolvePublic(%s) — четыре типа термина идут одним кодом (LEGACY-309, LEGACY-316)',
    (termType, notFoundText, expectedPath) => {
      const categoryId = 'tax-uuid-1';
      const tagId = 'tag-uuid-1';

      const categoryTranslation = {
        id: 'tt-en',
        categoryId,
        language: Language.en,
        slug: 'the-term',
        name: 'The Term',
        description: null,
        seoId: null,
        autoIndexable: true,
        category: {
          id: categoryId,
          name: 'The Term',
          slug: 'the-term',
          type: termType,
          parentId: null,
          indexable: true,
        },
      };

      const tagTranslation = {
        id: 'tt-en',
        tagId,
        language: Language.en,
        slug: 'the-term',
        name: 'The Term',
        description: null,
        seoId: null,
        indexable: true,
        autoIndexable: true,
        tag: { id: tagId, name: 'The Term', slug: 'the-term', indexable: true },
      };

      /** Термин есть: два чтения подряд — кандидаты и полный набор переводов. */
      const seedTerm = () => {
        if (termType === 'tag') {
          prisma.tagTranslation.findMany
            .mockResolvedValueOnce([tagTranslation])
            .mockResolvedValueOnce([tagTranslation]);
          return;
        }
        prisma.categoryTranslation.findMany
          .mockResolvedValueOnce([categoryTranslation])
          .mockResolvedValueOnce([categoryTranslation]);
      };

      /** Термина нет вовсе. */
      const seedMissing = () => {
        if (termType === 'tag') {
          prisma.tagTranslation.findMany.mockResolvedValueOnce([]);
          return;
        }
        prisma.categoryTranslation.findMany.mockResolvedValueOnce([]);
      };

      it('канонический адрес строится из типа страницы, а не из литерала соседней ветки', async () => {
        seedTerm();

        const bundle = await service.resolvePublic(termType, 'the-term', {
          pathLang: Language.en,
        });

        expect((bundle.meta as { canonicalUrl: string }).canonicalUrl).toContain(
          `/en/${termType}/the-term`,
        );
      });

      it('текст 404 называет запрошенный тип термина', async () => {
        seedMissing();

        await expect(
          service.resolvePublic(termType, 'missing', { pathLang: Language.en }),
        ).rejects.toThrow(notFoundText);
      });

      it('крошки начинаются с главной, а раздел стоит только у коллекций', async () => {
        seedTerm();

        const bundle = await service.resolvePublic(termType, 'the-term', {
          pathLang: Language.en,
        });

        expect(bundle.breadcrumbPath).toEqual(expectedPath);
      });

      it('hreflang собирается по типу страницы, а не по литералу', async () => {
        seedTerm();

        const bundle = await service.resolvePublic(termType, 'the-term', {
          pathLang: Language.en,
        });

        const links = bundle.hreflangs as Array<{ href: string }>;
        expect(links.length).toBeGreaterThan(0);
        for (const link of links) {
          expect(link.href).toContain(`/${termType}/`);
        }
      });

      it('канонический адрес одинаково стоит в meta, openGraph и в @graph', async () => {
        seedTerm();

        const bundle = await service.resolvePublic(termType, 'the-term', {
          pathLang: Language.en,
        });

        const canonical = (bundle.meta as { canonicalUrl: string }).canonicalUrl;
        expect((bundle.openGraph as { url: string }).url).toBe(canonical);
        const graph = (bundle.schema as { '@graph': Array<Record<string, unknown>> })['@graph'];
        expect(graph[0]['@id']).toBe(`${canonical}#webpage`);
        expect(graph[0].url).toBe(canonical);
      });
    },
  );

  describe('resolvePublic(category) — hreflangs from all translations', () => {
    const categoryId = 'cat-uuid-1';
    const allTranslations = [
      { id: 'ct-en', categoryId, language: Language.en, slug: 'fiction', name: 'Fiction' },
      { id: 'ct-es', categoryId, language: Language.es, slug: 'ficcion', name: 'Ficción' },
      { id: 'ct-fr', categoryId, language: Language.fr, slug: 'fiction', name: 'Fiction' },
      { id: 'ct-pt', categoryId, language: Language.pt, slug: 'ficcao', name: 'Ficção' },
      {
        id: 'ct-ru',
        categoryId,
        language: Language.ru,
        slug: 'khudozhestvennaya',
        name: 'Художественная',
      },
    ];
    const categoryObj = {
      id: categoryId,
      name: 'Fiction',
      slug: 'fiction',
      type: 'category',
      parentId: null,
      indexable: true,
    };

    beforeEach(() => {
      prisma.categoryTranslation.findMany
        .mockResolvedValueOnce([{ ...allTranslations[0], category: categoryObj }])
        .mockResolvedValueOnce(allTranslations);
    });

    it('returns hreflangs for all 5 translations', async () => {
      const result = await service.resolvePublic('category', 'fiction', {
        pathLang: Language.en,
      });
      const hreflangs = result.hreflangs as Array<{ hreflang: string; href: string }>;
      const langCodes = hreflangs.filter((h) => h.hreflang !== 'x-default').map((h) => h.hreflang);
      expect(langCodes).toEqual(expect.arrayContaining(['en', 'es', 'fr', 'pt', 'ru']));
      expect(langCodes).toHaveLength(5);
    });

    it('uses per-language slug in href', async () => {
      const result = await service.resolvePublic('category', 'fiction', {
        pathLang: Language.en,
      });
      const hreflangs = result.hreflangs as Array<{ hreflang: string; href: string }>;
      const esLink = hreflangs.find((h) => h.hreflang === 'es');
      expect(esLink?.href).toContain('/es/category/ficcion');
      const ruLink = hreflangs.find((h) => h.hreflang === 'ru');
      expect(ruLink?.href).toContain('/ru/category/khudozhestvennaya');
    });

    it('x-default points to English slug', async () => {
      const result = await service.resolvePublic('category', 'fiction', {
        pathLang: Language.en,
      });
      const hreflangs = result.hreflangs as Array<{ hreflang: string; href: string }>;
      const xDefault = hreflangs.find((h) => h.hreflang === 'x-default');
      expect(xDefault?.href).toContain('/en/category/fiction');
    });

    it('keeps canonical on current language and slug', async () => {
      const result = await service.resolvePublic('category', 'fiction', {
        pathLang: Language.en,
      });
      const meta = result.meta as { canonicalUrl: string };
      expect(meta.canonicalUrl).toContain('/en/category/fiction');
    });
  });

  describe('resolvePublic(genre) — hreflangs from all translations', () => {
    const genreId = 'genre-uuid-1';
    const allTranslations = [
      { id: 'gt-en', categoryId: genreId, language: Language.en, slug: 'mystery', name: 'Mystery' },
      {
        id: 'gt-es',
        categoryId: genreId,
        language: Language.es,
        slug: 'misterio',
        name: 'Misterio',
      },
      { id: 'gt-fr', categoryId: genreId, language: Language.fr, slug: 'mystere', name: 'Mystère' },
      {
        id: 'gt-pt',
        categoryId: genreId,
        language: Language.pt,
        slug: 'misterio',
        name: 'Mistério',
      },
      {
        id: 'gt-ru',
        categoryId: genreId,
        language: Language.ru,
        slug: 'detektiv',
        name: 'Детектив',
      },
    ];
    const genreObj = {
      id: genreId,
      name: 'Mystery',
      slug: 'mystery',
      type: 'genre',
      parentId: null,
      indexable: true,
    };

    beforeEach(() => {
      prisma.categoryTranslation.findMany
        .mockResolvedValueOnce([{ ...allTranslations[0], category: genreObj }])
        .mockResolvedValueOnce(allTranslations);
    });

    it('returns hreflangs for all 5 translations', async () => {
      const result = await service.resolvePublic('genre', 'mystery', {
        pathLang: Language.en,
      });
      const hreflangs = result.hreflangs as Array<{ hreflang: string; href: string }>;
      const langCodes = hreflangs.filter((h) => h.hreflang !== 'x-default').map((h) => h.hreflang);
      expect(langCodes).toEqual(expect.arrayContaining(['en', 'es', 'fr', 'pt', 'ru']));
      expect(langCodes).toHaveLength(5);
    });

    it('uses per-language slug in href', async () => {
      const result = await service.resolvePublic('genre', 'mystery', {
        pathLang: Language.en,
      });
      const hreflangs = result.hreflangs as Array<{ hreflang: string; href: string }>;
      const esLink = hreflangs.find((h) => h.hreflang === 'es');
      expect(esLink?.href).toContain('/es/genre/misterio');
    });
  });

  describe('resolvePublic(collection) — hreflangs from all translations', () => {
    const collectionId = 'col-uuid-1';
    const allTranslations = [
      {
        id: 'clt-en',
        categoryId: collectionId,
        language: Language.en,
        slug: 'classics',
        name: 'Classics',
      },
      {
        id: 'clt-es',
        categoryId: collectionId,
        language: Language.es,
        slug: 'clasicos',
        name: 'Clásicos',
      },
      {
        id: 'clt-fr',
        categoryId: collectionId,
        language: Language.fr,
        slug: 'classiques',
        name: 'Classiques',
      },
      {
        id: 'clt-pt',
        categoryId: collectionId,
        language: Language.pt,
        slug: 'classicos',
        name: 'Clássicos',
      },
      {
        id: 'clt-ru',
        categoryId: collectionId,
        language: Language.ru,
        slug: 'klassika',
        name: 'Классика',
      },
    ];
    const colObj = {
      id: collectionId,
      name: 'Classics',
      slug: 'classics',
      type: 'collection',
      parentId: null,
      indexable: true,
    };

    beforeEach(() => {
      prisma.categoryTranslation.findMany
        .mockResolvedValueOnce([{ ...allTranslations[0], category: colObj }])
        .mockResolvedValueOnce(allTranslations);
    });

    it('returns hreflangs for all 5 translations', async () => {
      const result = await service.resolvePublic('collection', 'classics', {
        pathLang: Language.en,
      });
      const hreflangs = result.hreflangs as Array<{ hreflang: string; href: string }>;
      const langCodes = hreflangs.filter((h) => h.hreflang !== 'x-default').map((h) => h.hreflang);
      expect(langCodes).toEqual(expect.arrayContaining(['en', 'es', 'fr', 'pt', 'ru']));
      expect(langCodes).toHaveLength(5);
    });

    it('uses per-language slug in href', async () => {
      const result = await service.resolvePublic('collection', 'classics', {
        pathLang: Language.en,
      });
      const hreflangs = result.hreflangs as Array<{ hreflang: string; href: string }>;
      const frLink = hreflangs.find((h) => h.hreflang === 'fr');
      expect(frLink?.href).toContain('/fr/collection/classiques');
    });
  });

  describe('resolvePublic(tag) — hreflangs from all translations', () => {
    const tagId = 'tag-uuid-1';
    const allTranslations = [
      { id: 'tt-en', tagId, language: Language.en, slug: 'love', name: 'Love', indexable: true },
      { id: 'tt-es', tagId, language: Language.es, slug: 'amor', name: 'Amor', indexable: true },
      { id: 'tt-fr', tagId, language: Language.fr, slug: 'amour', name: 'Amour', indexable: true },
      { id: 'tt-pt', tagId, language: Language.pt, slug: 'amor', name: 'Amor', indexable: true },
      {
        id: 'tt-ru',
        tagId,
        language: Language.ru,
        slug: 'lyubov',
        name: 'Любовь',
        indexable: true,
      },
    ];
    const tagObj = { id: tagId, name: 'Love', indexable: true };

    beforeEach(() => {
      prisma.tagTranslation.findMany
        .mockResolvedValueOnce([{ ...allTranslations[0], tag: tagObj }])
        .mockResolvedValueOnce(allTranslations);
    });

    it('returns hreflangs for all 5 translations', async () => {
      const result = await service.resolvePublic('tag', 'love', {
        pathLang: Language.en,
      });
      const hreflangs = result.hreflangs as Array<{ hreflang: string; href: string }>;
      const langCodes = hreflangs.filter((h) => h.hreflang !== 'x-default').map((h) => h.hreflang);
      expect(langCodes).toEqual(expect.arrayContaining(['en', 'es', 'fr', 'pt', 'ru']));
      expect(langCodes).toHaveLength(5);
    });

    it('uses per-language slug in href', async () => {
      const result = await service.resolvePublic('tag', 'love', {
        pathLang: Language.en,
      });
      const hreflangs = result.hreflangs as Array<{ hreflang: string; href: string }>;
      const esLink = hreflangs.find((h) => h.hreflang === 'es');
      expect(esLink?.href).toContain('/es/tag/amor');
      const ruLink = hreflangs.find((h) => h.hreflang === 'ru');
      expect(ruLink?.href).toContain('/ru/tag/lyubov');
    });
  });

  // `LEGACY-422`, `T73`: снятая в админке галочка перевода закрывает его страницу
  // и убирает язык из alternates соседей — robots и hreflang решают одинаково.
  describe('resolvePublic(tag) — translation closed by its own indexable', () => {
    const tagId = 'tag-uuid-2';
    const tagObj = { id: tagId, name: 'Love', indexable: true };
    const tr = (language: Language, slug: string, indexable: boolean) => ({
      id: `tt-${language}`,
      tagId,
      language,
      slug,
      name: slug,
      indexable,
      autoIndexable: true,
    });
    const all = [tr(Language.en, 'love', true), tr(Language.es, 'amor', false)];

    it('drops the closed language from hreflangs of an open sibling', async () => {
      prisma.tagTranslation.findMany
        .mockResolvedValueOnce([{ ...all[0], tag: tagObj }])
        .mockResolvedValueOnce(all);

      const result = await service.resolvePublic('tag', 'love', { pathLang: Language.en });
      const langs = (result.hreflangs as Array<{ hreflang: string }>).map((h) => h.hreflang);
      expect(langs).toContain('en');
      expect(langs).not.toContain('es');
      // `x-default` при закрытом `en` берётся первым из карты слагов — порядок задаёт база.
      expect(prisma.tagTranslation.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ orderBy: { language: 'asc' } }),
      );
    });

    const robotsOf = (result: Record<string, unknown>) =>
      (result.meta as { robots: string }).robots;

    it('serves the closed translation as noindex, the open one as index', async () => {
      prisma.tagTranslation.findMany
        .mockResolvedValueOnce([{ ...all[1], tag: tagObj }])
        .mockResolvedValueOnce(all);
      const closed = await service.resolvePublic('tag', 'amor', { pathLang: Language.es });
      expect(robotsOf(closed)).toContain('noindex');

      prisma.tagTranslation.findMany
        .mockResolvedValueOnce([{ ...all[0], tag: tagObj }])
        .mockResolvedValueOnce(all);
      const open = await service.resolvePublic('tag', 'love', { pathLang: Language.en });
      expect(robotsOf(open)).not.toContain('noindex');
    });
  });

  // `LEGACY-422`, пачка `T81` (решения арбитра 01.10.2026): hreflang термина строится по тому же
  // правилу, что robots его страницы, — тег: тег ∧ перевод ∧ `autoIndexable` ∧ нет `noindex` в поле
  // Robots; категория/жанр/коллекция: категория ∧ `autoIndexable` ∧ нет `noindex`. Закрытая страница
  // hreflang не отдаёт вовсе, и `x-default` тоже.
  describe('resolvePublic(term) — hreflang по правилу robots (T81)', () => {
    const langsOf = (result: Record<string, unknown>) =>
      (result.hreflangs as Array<{ hreflang: string }>).map((h) => h.hreflang);
    const robotsOf = (result: Record<string, unknown>) =>
      (result.meta as { robots: string }).robots;

    describe.each(['category', 'genre', 'collection'] as const)('%s', (termType) => {
      const categoryId = `cat-${termType}`;
      const category = {
        id: categoryId,
        name: 'T',
        slug: 't',
        type: termType,
        parentId: null,
        indexable: true,
      };
      const ct = (
        language: Language,
        slug: string,
        extra: { autoIndexable?: boolean; robots?: string | null } = {},
      ) => ({
        id: `ct-${termType}-${language}`,
        categoryId,
        language,
        slug,
        name: slug,
        autoIndexable: extra.autoIndexable ?? true,
        seo: extra.robots === undefined ? null : { robots: extra.robots },
      });
      const all = [
        ct(Language.en, 'open-en'),
        ct(Language.es, 'auto-closed-es', { autoIndexable: false }),
        ct(Language.fr, 'robots-closed-fr', { robots: 'noindex, follow' }),
        ct(Language.pt, 'none-pt', { robots: 'NONE' }),
        ct(Language.ru, 'open-ru', { robots: 'index, follow' }),
      ];

      it('в hreflang открытой страницы только индексируемые соседи, порядок по языку', async () => {
        prisma.categoryTranslation.findMany
          .mockResolvedValueOnce([{ ...all[0], category }])
          .mockResolvedValueOnce(all);

        const result = await service.resolvePublic(termType, 'open-en', { pathLang: Language.en });

        expect(langsOf(result).sort()).toEqual(['en', 'ru', 'x-default']);
        expect(prisma.categoryTranslation.findMany).toHaveBeenLastCalledWith(
          expect.objectContaining({
            orderBy: { language: 'asc' },
            include: { seo: { select: { robots: true } } },
          }),
        );
      });

      it('закрытая категорией страница — noindex и пустой hreflang без x-default', async () => {
        prisma.categoryTranslation.findMany
          .mockResolvedValueOnce([{ ...all[0], category: { ...category, indexable: false } }])
          .mockResolvedValueOnce(all);

        const result = await service.resolvePublic(termType, 'open-en', { pathLang: Language.en });

        expect(robotsOf(result)).toContain('noindex');
        expect(result.hreflangs).toEqual([]);
      });

      it('страница, закрытая автоматикой, — noindex и пустой hreflang', async () => {
        prisma.categoryTranslation.findMany
          .mockResolvedValueOnce([{ ...all[1], category }])
          .mockResolvedValueOnce(all);

        const result = await service.resolvePublic(termType, 'auto-closed-es', {
          pathLang: Language.es,
        });

        expect(robotsOf(result)).toContain('noindex');
        expect(result.hreflangs).toEqual([]);
      });
    });

    it('страница термина, закрытая полем Robots своего Seo, — пустой hreflang', async () => {
      const categoryId = 'cat-robots';
      const category = {
        id: categoryId,
        name: 'T',
        slug: 't',
        type: 'genre',
        parentId: null,
        indexable: true,
      };
      const own = {
        id: 'ct-r-en',
        categoryId,
        language: Language.en,
        slug: 'g',
        name: 'g',
        autoIndexable: true,
        seoId: 77,
      };
      prisma.categoryTranslation.findMany
        .mockResolvedValueOnce([{ ...own, category }])
        .mockResolvedValueOnce([{ ...own, seo: { robots: 'noindex' } }]);
      prisma.seo.findUnique.mockResolvedValueOnce({ id: 77, robots: 'noindex' });

      const result = await service.resolvePublic('genre', 'g', { pathLang: Language.en });

      expect(robotsOf(result)).toContain('noindex');
      expect(result.hreflangs).toEqual([]);
    });

    // Круг 1 ревью `T81`: поле Robots `Seo` не сворачивается в флаг, который получает `detectIndexability`,
    // иначе он сплющил бы строку редактора. И закрытая полем страница отличима от закрытой флагом
    // только при открытых соседях — у одного перевода пустой hreflang дала бы любая из двух веток.
    describe('поле Robots Seo (T81, круг 1)', () => {
      const categoryId = 'cat-robots-2';
      const category = {
        id: categoryId,
        name: 'T',
        slug: 't',
        type: 'genre',
        parentId: null,
        indexable: true,
      };
      const row = (language: Language, slug: string, robots?: string) => ({
        id: `ct2-${language}`,
        categoryId,
        language,
        slug,
        name: slug,
        autoIndexable: true,
        seoId: robots ? 90 : null,
        seo: robots ? { robots } : null,
      });

      it('строка редактора отдаётся как есть, а не сплющивается до «noindex, follow»', async () => {
        const own = row(Language.en, 'g-en', 'noindex, noarchive');
        prisma.categoryTranslation.findMany
          .mockResolvedValueOnce([{ ...own, category }])
          .mockResolvedValueOnce([own, row(Language.ru, 'g-ru')]);
        prisma.seo.findUnique.mockResolvedValueOnce({ id: 90, robots: 'noindex, noarchive' });

        const result = await service.resolvePublic('genre', 'g-en', { pathLang: Language.en });

        expect(robotsOf(result)).toBe('noindex, noarchive');
        expect(result.hreflangs).toEqual([]);
      });

      it('закрытая полем Robots страница при открытых соседях — пустой hreflang без x-default', async () => {
        const own = row(Language.en, 'g-en', 'none');
        prisma.categoryTranslation.findMany
          .mockResolvedValueOnce([{ ...own, category }])
          .mockResolvedValueOnce([own, row(Language.es, 'g-es'), row(Language.ru, 'g-ru')]);
        prisma.seo.findUnique.mockResolvedValueOnce({ id: 90, robots: 'none' });

        const result = await service.resolvePublic('genre', 'g-en', { pathLang: Language.en });

        expect(result.hreflangs).toEqual([]);
      });

      it('соседний язык, закрытый полем Robots, не попадает в hreflang открытой страницы', async () => {
        const open = row(Language.es, 'g-es');
        prisma.categoryTranslation.findMany
          .mockResolvedValueOnce([{ ...open, category }])
          .mockResolvedValueOnce([
            row(Language.en, 'g-en', 'noindex'),
            open,
            row(Language.ru, 'g-ru'),
          ]);

        const result = await service.resolvePublic('genre', 'g-es', { pathLang: Language.es });

        expect(langsOf(result)).toEqual(['es', 'ru', 'x-default']);
        // `en` закрыт, поэтому `x-default` берётся первым из карты — по порядку языка, а не по строкам.
        const xDefault = (result.hreflangs as Array<{ hreflang: string; href: string }>).find(
          (h) => h.hreflang === 'x-default',
        );
        expect(xDefault?.href).toContain('g-es');
      });
    });

    describe('tag', () => {
      const tagId = 'tag-t81';
      const tag = { id: tagId, name: 'T', indexable: true };
      const tt = (
        language: Language,
        slug: string,
        extra: { indexable?: boolean; autoIndexable?: boolean; robots?: string | null } = {},
      ) => ({
        id: `tt81-${language}`,
        tagId,
        language,
        slug,
        name: slug,
        indexable: extra.indexable ?? true,
        autoIndexable: extra.autoIndexable ?? true,
        seo: extra.robots === undefined ? null : { robots: extra.robots },
      });
      const all = [
        tt(Language.en, 'open-en'),
        tt(Language.es, 'auto-es', { autoIndexable: false }),
        tt(Language.fr, 'own-fr', { indexable: false }),
        tt(Language.pt, 'robots-pt', { robots: 'noindex,nofollow' }),
        tt(Language.ru, 'open-ru'),
      ];

      it('в hreflang открытой страницы только индексируемые соседи', async () => {
        prisma.tagTranslation.findMany
          .mockResolvedValueOnce([{ ...all[0], tag }])
          .mockResolvedValueOnce(all);

        const result = await service.resolvePublic('tag', 'open-en', { pathLang: Language.en });

        expect(langsOf(result).sort()).toEqual(['en', 'ru', 'x-default']);
        expect(prisma.tagTranslation.findMany).toHaveBeenLastCalledWith(
          expect.objectContaining({ include: { seo: { select: { robots: true } } } }),
        );
      });

      it('тег, закрытый целиком, — noindex и пустой hreflang', async () => {
        prisma.tagTranslation.findMany
          .mockResolvedValueOnce([{ ...all[0], tag: { ...tag, indexable: false } }])
          .mockResolvedValueOnce(all);

        const result = await service.resolvePublic('tag', 'open-en', { pathLang: Language.en });

        expect(robotsOf(result)).toContain('noindex');
        expect(result.hreflangs).toEqual([]);
      });

      it('перевод, закрытый автоматикой, — noindex и пустой hreflang', async () => {
        prisma.tagTranslation.findMany
          .mockResolvedValueOnce([{ ...all[1], tag }])
          .mockResolvedValueOnce(all);

        const result = await service.resolvePublic('tag', 'auto-es', { pathLang: Language.es });

        expect(robotsOf(result)).toContain('noindex');
        expect(result.hreflangs).toEqual([]);
      });
    });
  });

  describe('resolvePublic fallback — no English translation', () => {
    it('x-default points to first available language', async () => {
      const categoryId = 'cat-no-en';
      const translations = [
        { id: 'ct-es', categoryId, language: Language.es, slug: 'ficcion', name: 'Ficción' },
        { id: 'ct-fr', categoryId, language: Language.fr, slug: 'fiction', name: 'Fiction' },
      ];
      const catObj = {
        id: categoryId,
        name: 'Ficción',
        slug: 'ficcion',
        type: 'category',
        parentId: null,
        indexable: true,
      };

      prisma.categoryTranslation.findMany
        .mockResolvedValueOnce([{ ...translations[0], category: catObj }])
        .mockResolvedValueOnce(translations);

      const result = await service.resolvePublic('category', 'ficcion', {
        pathLang: Language.es,
      });
      const hreflangs = result.hreflangs as Array<{ hreflang: string; href: string }>;
      const xDefault = hreflangs.find((h) => h.hreflang === 'x-default');
      expect(xDefault).toBeDefined();
      expect(xDefault?.href).toContain('/es/category/ficcion');
    });

    it('missing translation does not break response', async () => {
      const categoryId = 'cat-partial';
      const translations = [
        { id: 'ct-en', categoryId, language: Language.en, slug: 'fiction', name: 'Fiction' },
        {
          id: 'ct-ru',
          categoryId,
          language: Language.ru,
          slug: 'khudozhestvennaya',
          name: 'Художественная',
        },
      ];
      const catObj = {
        id: categoryId,
        name: 'Fiction',
        slug: 'fiction',
        type: 'category',
        parentId: null,
        indexable: true,
      };

      prisma.categoryTranslation.findMany
        .mockResolvedValueOnce([{ ...translations[0], category: catObj }])
        .mockResolvedValueOnce(translations);

      const result = await service.resolvePublic('category', 'fiction', {
        pathLang: Language.en,
      });
      const hreflangs = result.hreflangs as Array<{ hreflang: string; href: string }>;
      const langCodes = hreflangs.filter((h) => h.hreflang !== 'x-default').map((h) => h.hreflang);
      expect(langCodes).toEqual(expect.arrayContaining(['en', 'ru']));
      expect(langCodes).not.toEqual(expect.arrayContaining(['es', 'fr', 'pt']));
      expect(langCodes).toHaveLength(2);
    });
  });

  // 🔴 LEGACY-277: семь блоков `resolvePublic` глушили отказ базы пустым
  // `catch`. Ответ 200 с обеднённым JSON-LD — поведение задуманное и здесь
  // не меняется; проверяется ровно то, что отказ перестал быть невидимым.
  // Каждый случай роняет свой вызов Prisma: посадка на один блок ничего
  // не говорит про остальные шесть.
  describe('resolvePublic — отказ базы на необязательном блоке не пропадает молча (LEGACY-277)', () => {
    let warn: jest.SpyInstance;

    const warnedParts = () =>
      warn.mock.calls.map((call) => String(call[0])).filter((msg) => msg.startsWith('SEO '));

    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
      warn.mockRestore();
    });

    describe('страница книги', () => {
      beforeEach(() => {
        prisma.bookVersion.findFirst.mockResolvedValue(null);
        prisma.book.findUnique.mockResolvedValue({ id: 'b1', slug: 'book-slug' });
        prisma.bookVersion.findMany.mockResolvedValue([
          {
            id: 'v-en',
            bookId: 'b1',
            language: 'en',
            title: 'T EN',
            author: 'A',
            description: 'D EN',
            coverImageUrl: null,
            seoId: null,
            slug: 't-en',
            book: { slug: 'book-slug' },
            status: 'published',
            type: 'text',
            _count: TEXT_AUDIO_COUNTS,
            primaryCategoryId: null,
          },
        ]);
      });

      const resolveBook = () =>
        service.resolvePublic('book', 'book-slug', {
          pathLang: Language.en,
        }) as unknown as Promise<SeoBundle>;

      it('отказ на крошках: ответ 200 без крошек, в логе — след', async () => {
        prisma.bookCategory.findMany.mockRejectedValueOnce(new Error('db is down'));

        const bundle = await resolveBook();

        expect(bundle.meta.canonicalUrl).toBe('http://localhost:5000/static/en/book/t-en');
        expect(bundle.breadcrumbPath).toEqual([]);
        expect(warnedParts()).toEqual([
          expect.stringContaining('failed to load breadcrumb categories'),
        ]);
        expect(warnedParts()[0]).toContain('db is down');
      });

      /**
       * 🔴 `LEGACY-305`. Лог показывал ОДИН случай деградации, а страниц
       * с обеднённой разметкой поисковик видел столько, сколько их запросят
       * за час: ответ уезжал на общий кэш с `s-maxage=300` и
       * `stale-while-revalidate=3600`. Метку снимает `PublicCacheInterceptor`
       * и переводит такой ответ на короткий кэш.
       *
       * ⚠️ Метка — символ, поэтому тело ответа не меняется ни на байт:
       * это проверяется здесь же, иначе правка тихо стала бы сменой контракта.
       */
      it('деградировавший ответ помечен для кэша, а тело не меняется (LEGACY-305)', async () => {
        prisma.bookCategory.findMany.mockRejectedValueOnce(new Error('db is down'));

        const bundle = await resolveBook();

        expect((bundle as unknown as Record<symbol, unknown>)[DEGRADED_RESPONSE]).toBe(true);
        const serialised = JSON.parse(JSON.stringify(bundle)) as Record<string, unknown>;
        expect(Object.keys(serialised)).not.toContain('degraded');
      });

      it('здоровый ответ метки не несёт (LEGACY-305)', async () => {
        const bundle = await resolveBook();

        expect((bundle as unknown as Record<symbol, unknown>)[DEGRADED_RESPONSE]).toBeUndefined();
      });

      /**
       * 🔴 `LEGACY-005`. Список жанров читал связь через `include`, то есть выбирал бы
       * все скаляры `BookCategory`, включая мёртвую `isPrimary`. Из связи нужен
       * только перевод термина.
       */
      it('жанры читаются белым списком, а не include на связи', async () => {
        await resolveBook();

        // Число вызовов зафиксировано рядом (`L-005`): их два — крошки и жанры, —
        // и без счётчика «последний вызов» молча станет другим запросом.
        const calls = prisma.bookCategory.findMany.mock.calls;
        expect(calls).toHaveLength(2);
        const [args] = calls[calls.length - 1] as [Record<string, unknown>];
        expect(args.include).toBeUndefined();
        expect(args.select).toEqual({ category: { select: { translations: true } } });
      });

      /**
       * 🔴 `LEGACY-307`. Среднее и количество считает база одним `aggregate`,
       * а не приложение по всем строкам рейтинга: прежний `findMany` без
       * потолка тянул в память столько строк, сколько у книги оценок.
       *
       * ⚠️ Проверяется и форма ответа: `AggregateRating` попадает в схему
       * только от трёх оценок (`generateBookSchema`), и подмена агрегата
       * не должна её сдвинуть.
       */
      it('рейтинг считается агрегатом, а не выборкой всех оценок (LEGACY-307)', async () => {
        prisma.bookRating.aggregate.mockResolvedValueOnce({
          _avg: { score: 4.333333 },
          _count: { _all: 9 },
        });

        const bundle = await resolveBook();

        expect(prisma.bookRating.findMany).not.toHaveBeenCalled();
        expect(prisma.bookRating.aggregate).toHaveBeenCalledWith(
          expect.objectContaining({ _avg: { score: true }, _count: { _all: true } }),
        );
        const graph = (bundle.schema as { '@graph': Array<Record<string, unknown>> })['@graph'];
        const book = graph.find((node) => node.aggregateRating) as
          | { aggregateRating: Record<string, string> }
          | undefined;
        expect(book?.aggregateRating).toEqual({
          '@type': 'AggregateRating',
          ratingValue: '4.33',
          ratingCount: '9',
          bestRating: '5',
          worstRating: '1',
        });
      });

      it('книга без оценок отдаётся без AggregateRating (LEGACY-307)', async () => {
        const bundle = await resolveBook();

        const graph = (bundle.schema as { '@graph': Array<Record<string, unknown>> })['@graph'];
        expect(graph.some((node) => node.aggregateRating)).toBe(false);
      });

      it('отказ на списке жанров: ответ 200, в логе — след', async () => {
        prisma.bookCategory.findMany
          .mockResolvedValueOnce([])
          .mockRejectedValueOnce(new Error('db is down'));

        const bundle = await resolveBook();

        expect(bundle.meta.canonicalUrl).toBe('http://localhost:5000/static/en/book/t-en');
        expect(warnedParts()).toEqual([expect.stringContaining('failed to load genre list')]);
      });

      it('отказ на рейтинге: ответ 200, в логе — след', async () => {
        prisma.bookRating.aggregate.mockRejectedValueOnce(new Error('db is down'));

        const bundle = await resolveBook();

        expect(bundle.meta.canonicalUrl).toBe('http://localhost:5000/static/en/book/t-en');
        expect(warnedParts()).toEqual([expect.stringContaining('failed to load ratings')]);
      });

      it('отказ на отзывах: ответ 200, в логе — след', async () => {
        prisma.comment.findMany.mockRejectedValueOnce(new Error('db is down'));

        const bundle = await resolveBook();

        expect(bundle.meta.canonicalUrl).toBe('http://localhost:5000/static/en/book/t-en');
        expect(warnedParts()).toEqual([expect.stringContaining('failed to load comments')]);
      });
    });

    // Крошки коллекции начинаются со статического раздела «Collections», и он
    // в `breadcrumbPath` остаётся: проверяется отсутствие предков, а не пустой
    // список вообще.
    describe.each([
      ['category', 'category', []],
      ['collection', 'collection', [{ name: 'Collections', slug: 'collections' }]],
      ['genre', 'genre', []],
    ] as const)('страница %s', (pageType, termType, expectedPath) => {
      it('отказ на подъёме к предкам: ответ 200 без крошек, в логе — след', async () => {
        const category = {
          id: 'cat-child',
          name: 'Child',
          slug: 'child',
          type: termType,
          // Предок обязателен: без него подъём не делает ни одного запроса
          // и ронять было бы нечего.
          parentId: 'cat-parent',
          indexable: true,
        };
        const translation = {
          id: 'ct-en',
          categoryId: category.id,
          language: Language.en,
          slug: 'child',
          name: 'Child',
          description: null,
          seoId: null,
          autoIndexable: true,
          category,
        };
        prisma.categoryTranslation.findMany.mockResolvedValue([translation]);
        prisma.category.findUnique.mockRejectedValue(new Error('db is down'));

        const bundle = (await service.resolvePublic(pageType, 'child', {
          pathLang: Language.en,
        })) as unknown as SeoBundle;

        expect(bundle.breadcrumbPath).toEqual(expectedPath);
        expect(warnedParts()).toEqual([
          expect.stringContaining('failed to load parent breadcrumbs'),
        ]);
        expect(warnedParts()[0]).toContain(`SEO ${pageType} "cat-child"`);
      });
    });
  });

  // 🔴 LEGACY-273: ветки `genre` и `collection` передавали в подбор запасного
  // перевода чужой тип термина. На прямом попадании в язык дефект не виден
  // вовсе — `exact` возвращает кандидата и тип не участвует. Он просыпается
  // ровно на фолбэке, поэтому здесь кандидаты намеренно без запрошенного языка,
  // а `findFirst` отдаёт перевод только при совпадении `category.type`.
  describe('resolvePublic — фолбэк подбора перевода таксономии (LEGACY-273)', () => {
    type TransFindManyArgs = { where?: { OR?: unknown } };
    type TransFindFirstArgs = { where?: { category?: { type?: string } } };

    const arrangeFallback = (type: 'genre' | 'collection') => {
      const category = {
        id: 'cat-1',
        name: 'Poetry',
        slug: 'poetry',
        type,
        parentId: null,
        indexable: true,
      };
      const enTranslation = {
        id: 'ct-en',
        categoryId: category.id,
        language: Language.en,
        slug: 'poetry',
        name: 'Poetry',
        description: null,
        seoId: null,
        autoIndexable: true,
        category,
      };
      const ruTranslation = {
        id: 'ct-ru',
        categoryId: category.id,
        language: Language.ru,
        slug: 'poeziya',
        name: 'Поэзия',
        description: null,
        seoId: null,
        autoIndexable: true,
        category,
      };

      prisma.categoryTranslation.findMany.mockImplementation((args: TransFindManyArgs) =>
        Promise.resolve(args?.where?.OR ? [enTranslation] : [enTranslation, ruTranslation]),
      );
      // Единственное, что отличает исправленный вызов от дефектного: запасной
      // запрос отдаёт перевод только под своим типом термина.
      prisma.categoryTranslation.findFirst.mockImplementation((args: TransFindFirstArgs) =>
        Promise.resolve(args?.where?.category?.type === type ? ruTranslation : null),
      );
    };

    it('страница жанра без перевода среди кандидатов берёт запасной перевод жанра, а не коллекции', async () => {
      arrangeFallback('genre');

      const result = (await service.resolvePublic('genre', 'poetry', {
        pathLang: Language.ru,
      })) as unknown as SeoBundle;

      expect(result.meta.canonicalUrl).toContain('/ru/genre/poeziya');
      // Ровно один запасной запрос: возврат дефекта «сначала чужой тип, потом
      // верный для подстраховки» прошёл бы проверку по любому вызову.
      expect(prisma.categoryTranslation.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.categoryTranslation.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ category: { type: 'genre' } }),
        }),
      );
    });

    it('страница коллекции без перевода среди кандидатов берёт запасной перевод коллекции, а не жанра', async () => {
      arrangeFallback('collection');

      const result = (await service.resolvePublic('collection', 'poetry', {
        pathLang: Language.ru,
      })) as unknown as SeoBundle;

      expect(result.meta.canonicalUrl).toContain('/ru/collection/poeziya');
      // Ровно один запасной запрос: возврат дефекта «сначала чужой тип, потом
      // верный для подстраховки» прошёл бы проверку по любому вызову.
      expect(prisma.categoryTranslation.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.categoryTranslation.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ category: { type: 'collection' } }),
        }),
      );
    });

    it('текст 404 называет тот тип термина, страницу которого запросили', async () => {
      arrangeFallback('genre');
      // Перевода нет ни под каким типом — важен текст отказа, а не сам отказ.
      prisma.categoryTranslation.findFirst.mockResolvedValue(null);

      await expect(
        service.resolvePublic('genre', 'poetry', { pathLang: Language.ru }),
      ).rejects.toThrow('No genre translation for language ru');
    });
  });

  // 🔴 LEGACY-265: четыре подъёма по дереву категорий на публичных маршрутах
  // `/seo/resolve` шли без потолка глубины. Петля `A → B → A` означала не
  // медленный ответ, а запрос, который не возвращается никогда.
  describe('resolvePublic — подъём по дереву категорий (LEGACY-265)', () => {
    type CategoryRow = {
      id: string;
      name: string;
      slug: string;
      type: string;
      parentId: string | null;
      indexable: boolean;
    };
    type TranslationRow = {
      id: string;
      categoryId: string;
      language: Language;
      name: string;
      slug: string;
    };
    type TransFindManyArgs = {
      where: { OR?: unknown; categoryId?: string | { in: string[] }; language?: Language };
    };

    const cat = (id: string, parentId: string | null, type = 'category'): CategoryRow => ({
      id,
      name: `Name ${id}`,
      slug: `slug-${id}`,
      type,
      parentId,
      indexable: true,
    });

    const trans = (categoryId: string, name: string, slug: string): TranslationRow => ({
      id: `tr-${categoryId}`,
      categoryId,
      language: Language.en,
      name,
      slug,
    });

    /**
     * ⚠️ Стаб считает обращения и падает на превышении потолка. Без счётчика
     * возврат дефекта дал бы не красный тест, а зависший jest, убитый по
     * таймауту, — а это выглядит как отказ среды, а не как поломанный код.
     * Тот же приём — в `category-tree.service.spec.ts`.
     */
    const wireTree = (rows: CategoryRow[], startId: string, translations: TranslationRow[]) => {
      const byId = new Map(rows.map((r) => [r.id, r]));
      let reads = 0;

      prisma.category.findUnique.mockImplementation((args: { where: { id: string } }) => {
        reads += 1;
        if (reads > CATEGORY_TREE_MAX_DEPTH * 4) {
          throw new Error(
            `category.findUnique вызван ${reads} раз — подъём по дереву идёт без потолка`,
          );
        }
        return Promise.resolve(byId.get(args.where.id) ?? null);
      });

      prisma.categoryTranslation.findMany.mockImplementation((args: TransFindManyArgs) => {
        const where = args.where;
        if (where.OR) {
          const own = translations.find(
            (tr) => tr.categoryId === startId && tr.language === Language.en,
          );
          return Promise.resolve(
            own
              ? [
                  {
                    ...own,
                    description: null,
                    seoId: null,
                    autoIndexable: true,
                    category: byId.get(startId) ?? null,
                  },
                ]
              : [],
          );
        }
        if (typeof where.categoryId === 'string') {
          const ownId = where.categoryId;
          return Promise.resolve(translations.filter((tr) => tr.categoryId === ownId));
        }
        const ids = (where.categoryId as { in: string[] }).in;
        return Promise.resolve(
          translations.filter(
            (tr) => ids.includes(tr.categoryId) && tr.language === where.language,
          ),
        );
      });

      return { reads: () => reads };
    };

    it.each(['category', 'genre', 'collection'] as const)(
      'замкнутое дерево A → B → A не вешает %s: ответ возвращается, число чтений ограничено',
      async (type) => {
        const counter = wireTree([cat('A', 'B', type), cat('B', 'A', type)], 'A', [
          trans('A', 'Node A', 'node-a'),
        ]);

        const result = await service.resolvePublic(type, 'node-a', { pathLang: Language.en });

        const path = result.breadcrumbPath as Array<{ name: string; slug: string }>;
        // Отсеиваем статическую крошку раздела (она есть только у коллекций).
        const trail = path.filter((p) => p.slug.startsWith('slug-'));
        // Подъём обрывается на петле: предок ровно один, и сам узел среди своих
        // предков не появляется.
        expect(trail).toEqual([{ name: 'Name B', slug: 'slug-b' }]);
        expect(counter.reads()).toBeLessThanOrEqual(2);
      },
    );

    /**
     * ⚠️ Петля из трёх узлов, а не из двух: подъём, где вместо множества
     * посещённых заведён один «предыдущий узел», двухузловую петлю переживает
     * и зеленеет — а на трёхузловой уходит в потолок и возвращает сам узел
     * среди своих предков.
     */
    it('петля A → B → C → A обрывается и не тащит сам узел в его предки', async () => {
      const counter = wireTree([cat('A', 'B'), cat('B', 'C'), cat('C', 'A')], 'A', [
        trans('A', 'Node A', 'node-a'),
      ]);

      const result = await service.resolvePublic('category', 'node-a', { pathLang: Language.en });

      expect(result.breadcrumbPath).toEqual([
        { name: 'Name C', slug: 'slug-c' },
        { name: 'Name B', slug: 'slug-b' },
      ]);
      expect(counter.reads()).toBeLessThanOrEqual(3);
    });

    it('здоровое дерево: крошки идут от корня к узлу, перевода нет — берётся базовое имя', async () => {
      wireTree([cat('A', 'M'), cat('M', 'R'), cat('R', null)], 'A', [
        trans('A', 'Node A', 'node-a'),
        trans('R', 'Root EN', 'root-en'),
      ]);

      const result = await service.resolvePublic('category', 'node-a', { pathLang: Language.en });

      expect(result.breadcrumbPath).toEqual([
        { name: 'Root EN', slug: 'root-en' },
        { name: 'Name M', slug: 'slug-m' },
      ]);
    });

    it('переводы предков берутся одним запросом, а не по запросу на уровень', async () => {
      wireTree([cat('A', 'M'), cat('M', 'R'), cat('R', null)], 'A', [
        trans('A', 'Node A', 'node-a'),
        trans('R', 'Root EN', 'root-en'),
      ]);

      await service.resolvePublic('category', 'node-a', { pathLang: Language.en });

      const batchCalls = prisma.categoryTranslation.findMany.mock.calls.filter(
        (call) => typeof (call[0] as TransFindManyArgs).where.categoryId === 'object',
      );
      expect(batchCalls).toHaveLength(1);
      expect(prisma.categoryTranslation.findUnique).not.toHaveBeenCalled();
    });

    describe('страница книги', () => {
      const wireBook = (primaryCategoryId: string) => {
        prisma.bookVersion.findFirst.mockResolvedValue(null);
        prisma.book.findUnique.mockResolvedValue({ id: 'b1', slug: 'book-slug' });
        prisma.bookVersion.findMany.mockResolvedValue([
          {
            id: 'v-en',
            bookId: 'b1',
            language: 'en',
            title: 'T EN',
            author: 'A',
            description: 'D EN',
            coverImageUrl: null,
            seoId: null,
            slug: 'book-slug',
            status: 'published',
            type: 'text',
            _count: TEXT_AUDIO_COUNTS,
            primaryCategoryId,
          },
        ]);
      };

      it('своя категория книги остаётся последней крошкой', async () => {
        wireBook('A');
        wireTree([cat('A', 'R'), cat('R', null)], 'A', [trans('R', 'Root EN', 'root-en')]);

        const result = await service.resolvePublic('book', 'book-slug', { pathLang: Language.en });

        expect(result.breadcrumbPath).toEqual([
          { name: 'Root EN', slug: 'root-en', type: 'category' },
          { name: 'Name A', slug: 'slug-a', type: 'category' },
        ]);
      });

      it('замкнутое дерево не вешает страницу книги', async () => {
        wireBook('A');
        const counter = wireTree([cat('A', 'B'), cat('B', 'A')], 'A', []);

        const result = await service.resolvePublic('book', 'book-slug', { pathLang: Language.en });

        expect(result.breadcrumbPath).toEqual([
          { name: 'Name B', slug: 'slug-b', type: 'category' },
          { name: 'Name A', slug: 'slug-a', type: 'category' },
        ]);
        // Одно чтение самой категории книги плюс одно на единственного предка.
        expect(counter.reads()).toBeLessThanOrEqual(3);
      });
    });
  });
});

// `LEGACY-400`, пачка `T61`: запись `Seo` версии — одной транзакцией под замком строки, чтение — без кэша.
describe('SeoService: SEO версии (T61)', () => {
  const outOfTransaction = (name: string) =>
    jest.fn(() => {
      throw new Error(`${name} вызван на клиенте пула, а не на tx`);
    });

  const build = (locked: { seoId: number | null }[]) => {
    const events: string[] = [];
    const seoUsage = {
      refreshQuietly: jest.fn(() => {
        events.push('refresh');
        return Promise.resolve();
      }),
    };
    const geo = { assertAccess: jest.fn() };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue(locked),
      seo: {
        create: jest.fn().mockResolvedValue({ id: 7, metaTitle: 'new' }),
        update: jest.fn().mockResolvedValue({ id: 5, metaTitle: 'upd' }),
        findUnique: jest
          .fn()
          .mockResolvedValue({ updatedAt: new Date('2026-12-30T10:00:00.000Z') }),
      },
      bookVersion: { update: jest.fn().mockResolvedValue({}) },
    };
    const client = {
      $queryRaw: outOfTransaction('$queryRaw'),
      seo: { create: outOfTransaction('seo.create'), update: outOfTransaction('seo.update') },
      bookVersion: {
        update: outOfTransaction('bookVersion.update'),
        findUnique: jest.fn(),
      },
      $transaction: jest.fn(async (fn: (t: unknown) => unknown) => {
        const result = await fn(tx);
        events.push('commit');
        return result;
      }),
    };
    const service = new SeoService(
      client as unknown as PrismaService,
      {} as unknown as CategoryTreeService,
      {} as unknown as AuthorService,
      geo as unknown as GeoBlockRuleService,
      seoUsage as unknown as SeoUsageService,
    );
    return { service, tx, client, geo, seoUsage, events };
  };

  it('без Seo: замок строки версии первым, создание и привязка через tx', async () => {
    const { service, tx, client } = build([{ seoId: null }]);

    await expect(service.upsertForVersion('v1', { metaTitle: 'new' })).resolves.toEqual({
      id: 7,
      metaTitle: 'new',
    });

    const [sql] = tx.$queryRaw.mock.calls[0] as [TemplateStringsArray];
    expect(sql.join('?')).toMatch(/FROM "BookVersion" WHERE id = \? FOR UPDATE$/);
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.seo.create.mock.invocationCallOrder[0],
    );
    expect(tx.bookVersion.update).toHaveBeenCalledTimes(1);
    expect(tx.bookVersion.update).toHaveBeenCalledWith({ where: { id: 'v1' }, data: { seoId: 7 } });
    expect(client.$transaction).toHaveBeenCalledTimes(1);
    expect(client.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 30_000,
      maxWait: 10_000,
    });
  });

  // `T265`: сверка вкладки под замком строки версии, до записи.
  describe('сверка expectedUpdatedAt / expectedAbsent', () => {
    it('updatedAt совпал (в другой тайм-зоне тот же момент) - запись идёт', async () => {
      const { service, tx } = build([{ seoId: 5 }]);
      await service.upsertForVersion(
        'v1',
        { metaTitle: 'x' },
        {
          expectedUpdatedAt: '2026-12-30T13:00:00+03:00',
        },
      );
      expect(tx.seo.update).toHaveBeenCalledTimes(1);
      expect(tx.seo.findUnique).toHaveBeenCalledWith({
        where: { id: 5 },
        select: { updatedAt: true },
      });
    });

    it('updatedAt другой - 409 RECORD_CHANGED, записи и пересчёта нет', async () => {
      const { service, tx, seoUsage } = build([{ seoId: 5 }]);
      const run = service.upsertForVersion(
        'v1',
        { metaTitle: 'x' },
        {
          expectedUpdatedAt: '2026-12-30T09:00:00.000Z',
        },
      );
      await expect(run).rejects.toBeInstanceOf(ConflictException);
      await expect(run).rejects.toMatchObject({ response: { code: 'RECORD_CHANGED' } });
      expect(tx.seo.update).not.toHaveBeenCalled();
      expect(seoUsage.refreshQuietly).not.toHaveBeenCalled();
    });

    it('expectedAbsent при существующей мете - 409, без меты - создаётся', async () => {
      const first = build([{ seoId: 5 }]);
      await expect(
        first.service.upsertForVersion('v1', { metaTitle: 'x' }, { expectedAbsent: 'true' }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(first.tx.seo.update).not.toHaveBeenCalled();

      const second = build([{ seoId: null }]);
      await second.service.upsertForVersion('v1', { metaTitle: 'x' }, { expectedAbsent: 'true' });
      expect(second.tx.seo.create).toHaveBeenCalledTimes(1);
    });

    it('expectedUpdatedAt, а меты нет (удалена) - 409, не создаётся заново', async () => {
      const { service, tx } = build([{ seoId: null }]);
      await expect(
        service.upsertForVersion(
          'v1',
          { metaTitle: 'x' },
          {
            expectedUpdatedAt: '2026-12-30T10:00:00.000Z',
          },
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(tx.seo.create).not.toHaveBeenCalled();
    });

    it('оба поля вместе - 400 без транзакции', async () => {
      const { service, client } = build([{ seoId: 5 }]);
      await expect(
        service.upsertForVersion(
          'v1',
          { metaTitle: 'x' },
          {
            expectedAbsent: 'true',
            expectedUpdatedAt: '2026-12-30T10:00:00.000Z',
          },
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(client.$transaction).not.toHaveBeenCalled();
    });

    it('без сверки строка Seo не читается', async () => {
      const { service, tx } = build([{ seoId: 5 }]);
      await service.upsertForVersion('v1', { metaTitle: 'x' });
      expect(tx.seo.findUnique).not.toHaveBeenCalled();
    });
  });

  it('есть Seo: правится привязанное, второе не заводится', async () => {
    const { service, tx } = build([{ seoId: 5 }]);

    await service.upsertForVersion('v1', { metaTitle: 'upd' });

    expect(tx.seo.update).toHaveBeenCalledTimes(1);
    expect(tx.seo.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 5 } }));
    expect(tx.seo.create).not.toHaveBeenCalled();
    expect(tx.bookVersion.update).not.toHaveBeenCalled();
  });

  // `F09-9` п.9: мета — текст раздела `main_meta` ядра; пересчёт после коммита, иначе он видел бы прежнюю.
  it.each([
    ['metaTitle', { metaTitle: 'x' }],
    ['metaDescription', { metaDescription: 'x' }],
    ['стёртая мета (пустая строка)', { metaDescription: '' }],
    ['стёртая мета (null)', { metaTitle: null } as unknown as { metaTitle: string }],
  ])('мета сменилась (%s) — один пересчёт main_meta после коммита', async (_, dto) => {
    const { service, seoUsage, events } = build([{ seoId: 5 }]);
    await service.upsertForVersion('v1', dto);
    expect(seoUsage.refreshQuietly.mock.calls).toEqual([['v1', 'main_meta']]);
    expect(events).toEqual(['commit', 'refresh']);
  });

  it('правка без меты — пересчёта нет', async () => {
    const { service, seoUsage } = build([{ seoId: 5 }]);
    await service.upsertForVersion('v1', { ogTitle: 'x' });
    expect(seoUsage.refreshQuietly).not.toHaveBeenCalled();
  });

  it('версию удалили, пока запись ждала замок, — 404, ничего не пишется', async () => {
    const { service, tx, seoUsage } = build([]);

    await expect(service.upsertForVersion('v1', { metaTitle: 'x' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(tx.seo.create).not.toHaveBeenCalled();
    expect(tx.seo.update).not.toHaveBeenCalled();
    expect(seoUsage.refreshQuietly).not.toHaveBeenCalled();
  });

  it('чтение — один запрос со связью, без полной строки версии; нет версии — 404', async () => {
    const { service, client } = build([]);
    client.bookVersion.findUnique.mockResolvedValueOnce({ status: 'published', seo: { id: 5 } });

    await expect(service.getByVersion('v1', null)).resolves.toEqual({ id: 5 });
    expect(client.bookVersion.findUnique).toHaveBeenCalledTimes(1);
    expect(client.bookVersion.findUnique).toHaveBeenCalledWith({
      where: { id: 'v1' },
      select: { status: true, seo: true },
    });

    client.bookVersion.findUnique.mockResolvedValueOnce(null);
    await expect(service.getByVersion('v1', null)).rejects.toBeInstanceOf(NotFoundException);
  });

  // `LEGACY-400`, пачка `T80`: ручка публичная — SEO черновика наружу не уходит, и текст 404
  // тот же, что у несуществующей версии, чтобы ответ не выдавал, есть ли черновик.
  it('чтение черновика — 404 с текстом несуществующей версии', async () => {
    const { service, client } = build([]);
    client.bookVersion.findUnique.mockResolvedValueOnce({ status: 'draft', seo: { id: 5 } });

    await expect(service.getByVersion('v1', null)).rejects.toThrow(
      new NotFoundException('BookVersion not found'),
    );
  });

  // `LEGACY-400`, пачка `T86`: гео-проверка идёт после статуса и получает страну запроса.
  it('чтение зовёт гео-проверку с версией и страной; закрытая страна — отказ без Seo', async () => {
    const { service, client, geo } = build([]);
    client.bookVersion.findUnique.mockResolvedValue({ status: 'published', seo: { id: 5 } });

    await service.getByVersion('v1', 'GB');
    expect(geo.assertAccess).toHaveBeenCalledTimes(1);
    expect(geo.assertAccess).toHaveBeenCalledWith({
      bookVersionId: 'v1',
      countryCode: 'GB',
      scope: 'LANGUAGE_EDITION',
    });

    geo.assertAccess.mockRejectedValueOnce(new Error('451'));
    await expect(service.getByVersion('v1', 'GB')).rejects.toThrow('451');
  });

  it('черновик и несуществующая версия не доходят до гео-проверки', async () => {
    const { service, client, geo } = build([]);
    client.bookVersion.findUnique.mockResolvedValueOnce({ status: 'draft', seo: { id: 5 } });
    await expect(service.getByVersion('v1', 'GB')).rejects.toBeInstanceOf(NotFoundException);
    expect(geo.assertAccess).not.toHaveBeenCalled();
  });

  it('опубликованная версия без Seo — null, а не 404', async () => {
    const { service, client } = build([]);
    client.bookVersion.findUnique.mockResolvedValueOnce({ status: 'published', seo: null });

    await expect(service.getByVersion('v1', null)).resolves.toBeNull();
  });
});
