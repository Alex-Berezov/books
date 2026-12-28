import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  PUBLIC_BOOK_SELECT,
  PUBLIC_BOOK_VERSION_OVERVIEW_SELECT,
  PUBLIC_BOOK_VERSION_SELECT,
} from '../../common/selects/public-book.select';
import { ModeratorRolesService } from '../../common/roles/moderator-roles.service';
import { AuthorService, authorSlugKey } from '../author/author.service';
import { AdminAuditService } from '../../shared/admin-audit/admin-audit.service';
import {
  licenseSnapshotPayload,
  lockLicenseSnapshotsByBook,
} from '../../shared/rights-license-snapshot/rights-license-snapshot';
import { PrismaService } from '../../prisma/prisma.service';
import { UpdateBookDto } from './dto/update-book.dto';
import { BookCardDto } from './dto/book-card.dto';
import {
  BOOK_CARD_SELECT,
  type BookCardRating,
  type BookCardRow,
  loadBookCardRatings,
  SUMMARIES_WITH_TEXT_COUNT,
  ANALYSES_WITH_CORE_COUNT,
  OVERVIEW_WORLD_KEYS,
  WORLD_ENTITIES_PUBLIC_COUNT,
  summarySectionsCount,
  toBookCardDto,
} from './book-card';
import { BOOK_CARDS_MAX_LIMIT } from './dto/book-cards-query.dto';
import { PaginationDto } from '../../shared/dto/pagination.dto';
import { escapeLikeWildcards } from '../../shared/prisma/escape-like';
import { mapTranslators, translatorsSelect } from './book-translators';
import {
  parseRelatedSlugs,
  type WithParsedRelatedSlugs,
} from '../../shared/prisma/json-string-array.util';
import {
  foldCategoryTranslation,
  foldTagTranslation,
  isCategoryTermOpen,
  isTagTermOpen,
} from '../../shared/seo/term-indexable.util';
import {
  BookType,
  Language,
  Category,
  CategoryTranslation,
  Prisma,
  TagTranslation,
  AdminAuditAction,
  AdminAuditTargetType,
} from '@prisma/client';
import { resolveRequestedLanguage } from '../../shared/language/language.util';
import { cleanDescription } from '../seo/utils/cleanDescription';
import { RedirectException } from '../../common/exceptions/redirect.exception';
import { GeoBlockRuleService } from '../geo-block/geo-block-rule.service';
import { RelatedTaxonomyService } from '../seo/related-taxonomy/related-taxonomy.service';
import { GeoBlockScope } from '../geo-block/dto/geo-block.dto';
import { SlugRedirectService } from '../slug-redirect/slug-redirect.service';
import {
  paginated,
  PaginatedResult,
  PaginationInfoDto,
  totalPagesOf,
} from '../../shared/dto/paginated-response.dto';
import { deleteSeoIfUnreferenced } from '../../shared/seo/seo-orphan.util';
import {
  BOOK_SLUG_TAKEN_BY_OTHER_BOOK_MESSAGE,
  findBookSlugConflict,
  findVersionSlugConflict,
  lockBookSlugs,
  type VersionSlugOwner,
} from '../../shared/slug/book-slug-conflict';
import {
  assertChangedSlugLength,
  findFreeSlugSuggestionOneByOne,
} from '../../shared/validators/slug';

/**
 * `remove()` каскадом сносит все версии книги вместе с их главами и
 * статистикой чтения — тот же дедлайн, что у `TAG_TX_OPTIONS`
 * и `CATEGORY_TREE_TX_OPTIONS`, и по той же причине (`L-020`): дефолт
 * Prisma (5000/2000 мс) отдал бы `P2028` на книге с большой историей.
 */
const BOOK_REMOVE_TX_OPTIONS = { timeout: 30_000, maxWait: 10_000 } as const;

/** Перевод категории в ответе книги: одна форма на `categories` и `primaryCategory` (`T90`). */
type OverviewCategoryTranslation = CategoryTranslation & { indexable: boolean };

/** Дедлайн транзакции смены `Book.slug` — тот же, что у создания версии, которое ждёт тот же замок слага. */
const BOOK_SLUG_WRITE_TX_OPTIONS = { timeout: 30_000, maxWait: 10_000 } as const;

@Injectable()
export class BookService {
  constructor(
    private prisma: PrismaService,
    private geoBlockRuleService: GeoBlockRuleService,
    private relatedTaxonomy: RelatedTaxonomyService,
    private slugRedirects: SlugRedirectService,
    private readonly moderatorRoles: ModeratorRolesService,
    // LEGACY-006: добор настоящих слагов авторов живёт в домене автора — потребителей
    // у него двое, карточки книг и разметка schema.org, и третья копия запроса
    // разошлась бы с остальными молча.
    private readonly authors: AuthorService,
    // `LEGACY-015`, пачка `T19`: удаление книги отвечает критерию админского действия
    // из докблока `AdminAuditEvent` — маршрут закрыт ролями и физически стирает строку.
    private readonly adminAudit: AdminAuditService,
  ) {}

  async rateBook(userId: string, bookId: string, score: number) {
    const book = await this.prisma.book.findUnique({ where: { id: bookId } });
    if (!book) throw new NotFoundException(`Book with ID ${bookId} not found`);

    return this.prisma.bookRating.upsert({
      where: { userId_bookId: { userId, bookId } },
      create: { userId, bookId, score },
      update: { score },
    });
  }

  async getUserRating(userId: string, bookId: string): Promise<{ score: number | null }> {
    const rating = await this.prisma.bookRating.findUnique({
      where: { userId_bookId: { userId, bookId } },
    });
    return { score: rating?.score ?? null };
  }

  private async getAverageRating(bookId: string): Promise<number | null> {
    const agg = await this.prisma.bookRating.aggregate({
      where: { bookId },
      _avg: { score: true },
    });
    return agg._avg.score ?? null;
  }

  /**
   * Список книг для витрины и для админской таблицы.
   *
   * 🔴 `publishedOnly` — не удобство, а граница между двумя потребителями
   * (`LEGACY-093`). До 10.08.2026 маршрут был один на обоих: админской таблице
   * нужны черновики, поэтому фильтра не было ни у кого, и публичная выдача
   * сообщала анониму, какие переводы готовятся. Теперь публичный
   * `GET /:lang/books` просит `publishedOnly`, а админский `GET /books` закрыт
   * гвардом и получает всё.
   *
   * ⚠️ Фильтр стоит **и** в отборе книг, и во вложенных версиях. Только в
   * `where` — это ровно тот дефект `LEGACY-090`: книга отбирается по наличию
   * опубликованной версии, а прицепляются к ней все подряд.
   */
  async findAll(paginationDto?: PaginationDto, options?: { publishedOnly?: boolean }) {
    const { page = 1, limit = 10 } = paginationDto || {};
    const skip = (page - 1) * limit;
    const publishedOnly = options?.publishedOnly === true;
    const bookWhere: Prisma.BookWhereInput = publishedOnly
      ? { versions: { some: { status: 'published' } } }
      : {};

    const [books, total] = await Promise.all([
      this.prisma.book.findMany({
        where: bookWhere,
        select: {
          ...PUBLIC_BOOK_SELECT,
          versions: {
            ...(publishedOnly ? { where: { status: 'published' as const } } : {}),
            // `LEGACY-484`: `(bookId, language)` уникален, админка берёт `versions[0]`.
            orderBy: { language: 'asc' as const },
            select: {
              ...PUBLIC_BOOK_VERSION_SELECT,
              _count: {
                select: {
                  chapters: true,
                  audioChapters: true,
                  summaries: SUMMARIES_WITH_TEXT_COUNT,
                  analyses: ANALYSES_WITH_CORE_COUNT,
                  worldEntities: WORLD_ENTITIES_PUBLIC_COUNT,
                },
              },
              tags: {
                select: {
                  tag: {
                    include: {
                      translations: true,
                    },
                  },
                },
              },
            },
          },
        },
        // `LEGACY-483`: без порядка соседние страницы могли повторить книгу и потерять другую.
        // Уникальный `id` последним: при равных `createdAt` раскладка всё равно одна.
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        skip,
        take: limit,
      }),
      // ⚠️ Тот же `where`, что и у выборки. Расхождение здесь не даёт ошибки:
      // `meta.total` просто показывает больше, чем маршрут отдаёт, — а по этому
      // числу карта сайта решает, сколько файлов запрашивать, и лишние страницы
      // молча отвечали бы 404 при живом индексе, который их перечисляет.
      this.prisma.book.count({ where: bookWhere }),
    ]);

    // Рейтинги одним групповым запросом на страницу, а не агрегатом на книгу
    // (`LEGACY-124`): при `limit=100` это было 100 обращений к базе поверх одного
    // `findMany`, и `Promise.all` их только маскировал.
    const ratingsMap = await loadBookCardRatings(
      this.prisma,
      books.map((b) => b.id),
    );

    const data = books.map((book) => {
      const rating = ratingsMap.get(book.id)?.avg ?? null;
      const hasText = book.versions.some(
        (v) => v.status === 'published' && (v._count?.chapters > 0 || v.type === 'text'),
      );
      const hasAudio = book.versions.some(
        (v) => v.status === 'published' && v._count?.audioChapters > 0,
      );
      const hasSummary = book.versions.some(
        (v) => v.status === 'published' && v._count?.summaries > 0,
      );

      return {
        ...book,
        rating,
        hasText,
        hasAudio,
        hasSummary,
      };
    });

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: totalPagesOf(total, limit),
      },
    };
  }

  /**
   * Черновики здесь видит только модератор (`LEGACY-090`).
   *
   * ⚠️ Просто зафильтровать по `published` было **нельзя**: на этот же адрес
   * ходит админский переключатель версий, которому черновики и нужны. Поэтому
   * здесь, как в саммари и комментариях, разделяется не доступ, а ответ — иначе
   * закрытие маршрута сломало бы редактору работу с непубликованным переводом.
   *
   * 🔴 Прежний комментарий на этом месте объяснял, почему статус не
   * фильтруется, и был верен ровно наполовину: маршрут действительно
   * админский — но **анонимный**, и отдавал черновики кому угодно.
   */
  async findOne(id: string, actor?: { userId: string; email: string }) {
    const includeDrafts = await this.moderatorRoles.isModerator(actor);

    const book = await this.prisma.book.findUnique({
      where: { id },
      select: {
        ...PUBLIC_BOOK_SELECT,
        versions: {
          where: includeDrafts ? undefined : { status: 'published' },
          // `LEGACY-484`: `(bookId, language)` уникален — порядок версий один от запроса к запросу.
          orderBy: { language: 'asc' },
          select: {
            ...PUBLIC_BOOK_VERSION_SELECT,
            categories: {
              select: { category: true },
            },
            tags: {
              select: { tag: true },
            },
          },
        },
      },
    });

    if (!book || (!includeDrafts && book.versions.length === 0)) {
      // Книга, у которой посетителю нечего показать, для него не существует:
      // иначе сам факт её заведения и её слаг остаются наблюдаемыми.
      throw new NotFoundException(`Book with ID ${id} not found`);
    }

    const rating = await this.getAverageRating(book.id);

    return {
      ...book,
      rating,
      versions: book.versions.map((v) => ({
        ...v,
        categories: v.categories.map((c) => c.category),
        tags: v.tags.map((t) => t.tag),
      })),
    };
  }

  /** Черновики видит только модератор — как в `findOne` (`LEGACY-090`). */
  async findBySlug(slug: string, actor?: { userId: string; email: string }) {
    const includeDrafts = await this.moderatorRoles.isModerator(actor);

    const version = await this.prisma.bookVersion.findFirst({
      where: includeDrafts ? { slug } : { slug, status: 'published' },
      select: { bookId: true },
    });

    const bookId = version?.bookId;

    const book = await this.prisma.book.findFirst({
      where: bookId ? { id: bookId } : { slug },
      select: {
        ...PUBLIC_BOOK_SELECT,
        versions: {
          where: includeDrafts ? undefined : { status: 'published' },
          // `LEGACY-484`: `(bookId, language)` уникален — порядок версий один от запроса к запросу.
          orderBy: { language: 'asc' },
          select: {
            ...PUBLIC_BOOK_VERSION_SELECT,
            categories: {
              select: { category: true },
            },
            tags: {
              select: { tag: true },
            },
          },
        },
      },
    });

    if (!book || (!includeDrafts && book.versions.length === 0)) {
      throw new NotFoundException(`Book with slug ${slug} not found`);
    }

    const rating = await this.getAverageRating(book.id);

    return {
      ...book,
      rating,
      versions: book.versions.map((v) => ({
        ...v,
        categories: v.categories.map((c) => c.category),
        tags: v.tags.map((t) => t.tag),
      })),
    };
  }

  /**
   * Overview aggregation for frontend.
   *
   * ⚠️ Третьего аргумента (`acceptLanguageHeader`) здесь больше нет, и это не упрощение.
   * До 15.09.2026 метод обслуживал два маршрута: языковой `GET /:lang/books/:slug/overview`
   * передавал язык префиксом, а безъязыкий `GET /books/:slug/overview` — заголовком
   * `Accept-Language` и `?lang`. Безъязыкий снят вместе с этим поведением
   * (`LEGACY-387`, решение арбитра 15.09.2026, вариант A), и читать заголовок стало
   * некому: единственный оставшийся вызов передаёт язык пути вторым аргументом.
   */
  async getOverview(slug: string, lang: Language) {
    // 1. Try to find the version by slug.
    //
    // 🔴 `LEGACY-375`. Слаг версии уникален только в паре с языком
    // (`@@unique([language, slug])` в `prisma/schema.prisma`, модель `BookVersion`),
    // глобальной проверки нет нигде: создание версии сверяет лишь «версия на этот язык
    // уже есть» (`BookVersionService`, поиск по `P2002` и по проверке дубля языка),
    // а слаг кладёт как есть. Значит один слаг законно принадлежит версиям **разных книг**
    // на разных языках — и голый `findFirst` отдавал любую из них, то есть `bookId`,
    // а с ним всё тело обзора и цель 301, выбирались произвольно. Под `public, s-maxage=300`
    // один из исходов замерзал.
    //
    // Язык пути **предпочитается, а не требуется**: безусловное сужение `where` убило бы
    // штатный 301 при несовпадении слага и языка (ниже по методу) — запрос на чужой слаг
    // перестал бы находить книгу и отдавал бы 404 вместо редиректа. Поэтому сначала точное
    // совпадение по языку, затем прежний поиск, но уже с порядком. Запасная ветка написана
    // один раз намеренно: две копии одного запроса разъезжаются на первой же правке
    // `orderBy` или `select`, и тогда дефект вернётся ровно на той из них, которую забыли.
    // Решение арбитра 13.09.2026, вариант A.
    // ⚠️ Проверки «а язык ли это вообще» здесь больше нет: с 15.09.2026 аргумент
    // объявлен `Language`, и оба зова передают значение, прошедшее `LangParamPipe`.
    // Прежний `isPathLang` дублировал пайп и существовал ради безъязыкого маршрута,
    // где язык приходил строкой из `?lang` (`LEGACY-387`).
    const versionBySlugAndLang = await this.prisma.bookVersion.findFirst({
      where: { slug, status: 'published', language: lang },
      select: { bookId: true, language: true, id: true },
    });

    const matchedVersion =
      versionBySlugAndLang ??
      (await this.prisma.bookVersion.findFirst({
        where: { slug, status: 'published' },
        orderBy: { language: 'asc' },
        select: { bookId: true, language: true, id: true },
      }));

    let bookId: string | null = null;
    if (matchedVersion) {
      bookId = matchedVersion.bookId;
    } else {
      // Fallback to legacy Book.slug search
      const legacyBook = await this.prisma.book.findUnique({
        where: { slug },
        select: { id: true },
      });
      if (legacyBook) {
        bookId = legacyBook.id;
      }
    }

    if (!bookId) {
      throw new NotFoundException(`Book with slug "${slug}" not found`);
    }

    // Load all published versions for this book.
    //
    // 🔴 Раньше здесь стоял голый `include`, то есть наружу уезжала вся модель
    // версии — 66 полей, 29 из них правовые (`LEGACY-090`).
    //
    // 🔴 `LEGACY-375`. `orderBy` здесь обязателен. Ниже из этого массива берётся
    // `versions[0]` как запасная версия (ниже по методу, `targetVersion`), и он же
    // уезжает наружу целиком
    // (`versions` в теле ответа) — а `findMany` без `orderBy` не обещает никакого
    // порядка вовсе: он меняется после `UPDATE`, после `VACUUM`, при смене плана,
    // на реплике. С включённым edge-кэшем (13.09.2026) первый пришедший замораживал
    // бы случайную из двух целей 301 на 300 секунд плюс час `stale-while-revalidate`.
    // `@@unique([bookId, language])` (модель `BookVersion` в `prisma/schema.prisma`)
    // делает порядок по языку полным без тай-брейка. Решение арбитра 13.09.2026, вариант A.
    const versions = await this.prisma.bookVersion.findMany({
      where: { bookId, status: 'published' },
      orderBy: { language: 'asc' },
      select: {
        ...PUBLIC_BOOK_VERSION_OVERVIEW_SELECT,
        // F01-5: переводчики - отдельной выборкой, не в белом списке (`book-translators.ts`).
        contributors: translatorsSelect(lang),
        _count: {
          select: {
            chapters: true,
            audioChapters: true,
            summaries: SUMMARIES_WITH_TEXT_COUNT,
            analyses: ANALYSES_WITH_CORE_COUNT,
            worldEntities: WORLD_ENTITIES_PUBLIC_COUNT,
            summarySections: summarySectionsCount(new Date()),
          },
        },
        // F08-1: публичные сущности мира книги — навигации, карте сайта и ссылкам без второго запроса.
        worldEntities: OVERVIEW_WORLD_KEYS,
      },
    });

    // ⚠️ `seoId` и `primaryCategoryId` нужны методу, но публике не нужны, и
    // читаются они **отдельным** запросом намеренно. Выбрать их вместе с
    // версиями и вычесть перед ответом было бы на один запрос дешевле — и на
    // одну забытую строку опаснее: тогда «что выбрано, то и отдано» перестало
    // бы быть правдой, а именно на этом допущении дефект и держался.
    // `orderBy` тот же, что у выборки выше (`LEGACY-375`): обе читают один и тот же
    // набор строк, и расходиться в порядке им незачем.
    const internals = await this.prisma.bookVersion.findMany({
      where: { bookId, status: 'published' },
      orderBy: { language: 'asc' },
      select: { id: true, seoId: true, primaryCategoryId: true },
    });
    const seoIdOf = new Map(internals.map((v) => [v.id, v.seoId]));
    const primaryCategoryIdOf = new Map(internals.map((v) => [v.id, v.primaryCategoryId]));

    const availableLanguages = Array.from(new Set(versions.map((v) => v.language)));

    const preferredLang = resolveRequestedLanguage({
      queryLang: lang,
      available: availableLanguages,
    });

    // Check if we need to redirect due to slug/language mismatch
    // (e.g. requested slug is Portuguese but language context is English, or requested slug is legacy Book.slug)
    const targetVersion = versions.find((v) => v.language === preferredLang) || versions[0];
    if (targetVersion && targetVersion.slug && targetVersion.slug !== slug) {
      // 🔴 `LEGACY-104`. Язык редиректа берётся у самой версии, если выбор
      // не состоялся. `resolveRequestedLanguage` возвращает `undefined`, когда
      // задан `available`, и в нём нет ни запрошенного языка, ни
      // `DEFAULT_LANGUAGE` (`language.util.ts:66`): книга издана только на `es`
      // и `fr`, дефолт `en`, запрошен `/pt/...`. Без подстановки в адрес
      // уезжала строка `undefined` — `/api/undefined/books/<slug>/overview`, —
      // и этот битый 301 объявлялся `public, s-maxage=300`.
      //
      // Исход был достижим и раньше, но редко: до снятия `Accept-Language`
      // (13.09.2026) заголовок мог выручить. Теперь он на этом маршруте
      // не читается, и случай стал постоянным для такой формы адреса.
      //
      // `targetVersion.language` по построению лежит в `available` и указывает
      // на ту самую версию, на слаг которой ведёт редирект. Когда язык
      // определился, значение совпадает с `preferredLang` — поведение
      // не меняется ни на байт. Решение арбитра 13.09.2026, вариант B.
      const redirectLang = preferredLang ?? targetVersion.language;

      // ⚠️ Ветки «язык не из пути» здесь больше нет. Она строила адрес
      // `/api/books/<slug>/overview?lang=<x>` — безъязыкий маршрут, снятый
      // 15.09.2026 (`LEGACY-387`), то есть 301 вёл бы в 404. Оба живых зова
      // передают язык, прошедший `LangParamPipe` (`public.controller.ts` и
      // `getReaderBootstrap` ниже), так что выбора не осталось.
      throw new RedirectException(`/api/${redirectLang}/books/${targetVersion.slug}/overview`);
    }

    // We can read it if it is preferredLang and has chapters OR has type text, or fallback to first version with chapters/text
    const textVersion =
      versions.find(
        (v) => v.language === preferredLang && (v._count.chapters > 0 || v.type === BookType.text),
      ) ||
      versions.find((v) => v._count.chapters > 0 || v.type === BookType.text) ||
      null;

    // We can listen if it is preferredLang and has audioChapters
    const audioVersion =
      versions.find((v) => v.language === preferredLang && v._count.audioChapters > 0) || null;

    // Pick referral version
    const referralVersion =
      versions.find((v) => v.language === preferredLang && v.type === BookType.referral) ||
      versions.find((v) => v.type === BookType.referral) ||
      null;

    // Check features
    const hasText =
      !!textVersion && (textVersion._count.chapters > 0 || textVersion.type === BookType.text);
    const hasAudio = !!audioVersion;

    // Summary exists if BookSummary row exists for the resolved text or audio version
    const hasSummary =
      (!!textVersion && textVersion._count.summaries > 0) ||
      (!!audioVersion && audioVersion._count.summaries > 0);

    // 🔴 Все четыре поля `seo` собираются из **одной** выборки (`LEGACY-126`).
    // Раньше здесь стояла локальная `loadSeo` без памяти, и один и тот же
    // `seoId` уезжал в базу до четырёх раз подряд, последовательными `await`
    // прямо в литерале объекта: запросы одинаковы до последнего поля и
    // отличаются только временем ответа. Версий тут не больше трёх, поэтому
    // идентификаторов в `in` тоже не больше трёх.
    const seoIdsNeeded = Array.from(
      new Set(
        [textVersion?.id, audioVersion?.id, referralVersion?.id]
          .map((versionId) => (versionId ? (seoIdOf.get(versionId) ?? null) : null))
          .filter((seoId): seoId is number => seoId !== null),
      ),
    );
    const seoRows = seoIdsNeeded.length
      ? await this.prisma.seo.findMany({
          where: { id: { in: seoIdsNeeded } },
          select: { id: true, metaTitle: true, metaDescription: true },
        })
      : [];
    const seoById = new Map(
      seoRows.map((row) => [
        row.id,
        { metaTitle: row.metaTitle, metaDescription: row.metaDescription },
      ]),
    );
    // Объект свой на каждое поле: прежняя `loadSeo` ходила в базу заново и
    // возвращала разные строки, а общий на три поля объект сделал бы
    // `seo.main === seo.read` — правка одного поля переписала бы соседние.
    const seoOf = (versionId: string | null | undefined) => {
      if (!versionId) return null;
      const seoId = seoIdOf.get(versionId);
      if (!seoId) return null;
      const row = seoById.get(seoId);
      return row ? { ...row } : null;
    };
    const seo = {
      main: seoOf(textVersion?.id) ?? seoOf(audioVersion?.id) ?? seoOf(referralVersion?.id) ?? null,
      read: seoOf(textVersion?.id) ?? null,
      listen: seoOf(audioVersion?.id) ?? null,
      summary: seoOf(textVersion?.id) ?? seoOf(audioVersion?.id) ?? null,
    } as const;

    // Каст здесь больше не нужен: с белым списком тип версии выводится сам
    // (`LEGACY-090`). Раньше он перечислял поля вручную и потому молчал бы о
    // том, что рядом в ответ уезжает ещё полсотни.
    const activeVersion = textVersion || audioVersion || referralVersion;

    // Fetch categories and tags for the active version
    const categoriesRelation =
      activeVersion && this.prisma.bookCategory
        ? await this.prisma.bookCategory.findMany({
            where: { bookVersionId: activeVersion.id },
            // Белый список, а не `include`: голый вызов тянет все скаляры модели, и это
            // требование `books/CLAUDE.md` само по себе, а не разовая мера под одну колонку.
            // Поводом был `LEGACY-005` (мёртвая `isPrimary`, которая уйдёт `DROP COLUMN`
            // отдельным тегом), но возврат к `include` запрещён и после него — перечень держит
            // `src/common/testing/book-category-select.spec.ts`.
            // Поле Robots `Seo` перевода — для свёртки `translations[].indexable` ниже, наружу не уходит.
            select: {
              categoryId: true,
              category: {
                include: { translations: { include: { seo: { select: { robots: true } } } } },
              },
            },
          })
        : [];
    const tagsRelation =
      activeVersion && this.prisma.bookTag
        ? await this.prisma.bookTag.findMany({
            where: { bookVersionId: activeVersion.id },
            include: {
              tag: {
                include: { translations: { include: { seo: { select: { robots: true } } } } },
              },
            },
          })
        : [];

    // Live per-language book counts for the terms shown on the page. The client
    // decides whether a term may be linked with `isTaxonomyLinkable`, whose floor
    // is this live count — without it every term on a book page would look empty
    // and lose its link. Counted in the language actually being rendered.
    const countedLanguage = preferredLang ?? Language.en;
    const categoryIds = categoriesRelation.map((c) => c.categoryId);
    const tagIds = tagsRelation.map((t) => t.tagId);

    const categoryCountMap = new Map<string, number>();
    if (categoryIds.length > 0) {
      const rows = await this.prisma.bookCategory.groupBy({
        by: ['categoryId'],
        where: {
          categoryId: { in: categoryIds },
          bookVersion: { status: 'published', language: countedLanguage },
        },
        _count: { _all: true },
      });
      rows.forEach((row) => categoryCountMap.set(row.categoryId, row._count._all));
    }

    const tagCountMap = new Map<string, number>();
    if (tagIds.length > 0) {
      const rows = await this.prisma.bookTag.groupBy({
        by: ['tagId'],
        where: {
          tagId: { in: tagIds },
          bookVersion: { status: 'published', language: countedLanguage },
        },
        _count: { _all: true },
      });
      rows.forEach((row) => tagCountMap.set(row.tagId, row._count._all));
    }

    // `translations[].indexable` сворачивает `noindex` поля Robots `Seo` перевода — то же правило, что
    // у публичных списков (`LEGACY-422`, `T81`/`T90`, решение арбитра 03.10.2026): чипы книги
    // (`BookTaxonomyChips`) читают этот флаг и не ставят ссылку на закрытую страницу. У перевода
    // категории своего флага нет, поле аддитивное; сам `seo` в ответ не уходит.
    const categories = categoriesRelation.map((c) => ({
      ...c.category,
      translations:
        c.category.translations.map<OverviewCategoryTranslation>(foldCategoryTranslation),
      booksCount: categoryCountMap.get(c.categoryId) ?? 0,
    }));
    const tags = tagsRelation.map((t) => ({
      ...t.tag,
      translations: t.tag.translations.map((tr) => parseRelatedSlugs(foldTagTranslation(tr))),
      booksCount: tagCountMap.get(t.tagId) ?? 0,
    }));

    const book = await this.prisma.book.findUnique({ where: { id: bookId } });

    // Переводы главной категории — то же правило `translations[].indexable`, что у `categories` выше
    // (`T90`): одна форма перевода категории на весь ответ книги.
    let primaryCategory: (Category & { translations: OverviewCategoryTranslation[] }) | null = null;
    const primaryCategoryId = activeVersion ? primaryCategoryIdOf.get(activeVersion.id) : null;
    if (primaryCategoryId) {
      const row = await this.prisma.category.findUnique({
        where: { id: primaryCategoryId },
        include: { translations: { include: { seo: { select: { robots: true } } } } },
      });
      primaryCategory = row
        ? {
            ...row,
            translations:
              row.translations.map<OverviewCategoryTranslation>(foldCategoryTranslation),
          }
        : null;
    }

    // 🔴 LEGACY-006. Публичный адрес автора отдаётся ключом, а не собирается фронтом
    // из отображаемого имени: слаг бывает транслитерацией («Сунь-цзы» лежит под `sun-czy`),
    // и собранный из имени адрес ведёт в 404 или на чужую страницу. Relation в белый
    // список не добавлена намеренно — слаг доберается отдельным запросом, иначе в выдачу
    // версии заехал бы весь `AuthorTranslation`. Ключа или перевода нет — `null`,
    // и фронт рисует имя текстом без ссылки.
    const authorSlugMap = await this.authors.getSlugsByAuthorIds([
      ...versions
        .filter((v): v is typeof v & { authorId: string } => !!v.authorId)
        .map((v) => ({ authorId: v.authorId, language: v.language })),
      // 🔴 Верхнеуровневый `authorSlug` отдаётся в языке **ответа** (`language` ниже),
      // а не в языке активной версии. Эти языки расходятся: активной может стать версия
      // другого языка (текст нашёлся только там), и тогда её слаг, склеенный потребителем
      // с языком ответа, дал бы пару «слаг + язык», которой нет, — то есть 404.
      //
      // ⚠️ Язык берётся у `preferredLang`, а **не** у `countedLanguage`: второй подставляет
      // `en`, когда выбор языка не состоялся вовсе (книга издана только на `es` и `fr`,
      // запрос на `/pt` — `LEGACY-104`). Тот `en` и был бы снятым английским фолбэком,
      // только заведённым заново с другой стороны: ответ ушёл бы с `language: undefined`
      // и английским слагом, а потребитель склеил бы его с языком адреса.
      ...(activeVersion?.authorId && preferredLang
        ? [{ authorId: activeVersion.authorId, language: preferredLang }]
        : []),
    ]);
    // 🔴 Язык берётся у самой версии, а не у страницы: у книги версии разноязычные,
    // и слаг версии `fr` обязан быть французским. Иначе ссылка из `versions[fr]`
    // уехала бы с русским слагом и упёрлась в 404 — `getPublicBySlug` ищет строго
    // по паре (слаг, язык).
    const authorSlugOf = (version: { authorId: string | null; language: Language } | null) =>
      version?.authorId
        ? (authorSlugMap.get(authorSlugKey(version.authorId, version.language)) ?? null)
        : null;

    const cleanedDesc = activeVersion
      ? await cleanDescription(
          this.prisma,
          activeVersion.id,
          activeVersion.title,
          activeVersion.author,
          preferredLang || 'en',
          activeVersion.description,
        )
      : '';

    return {
      id: bookId,
      slug: targetVersion?.slug || slug,
      // `LEGACY-472`: слаг самой книги — им бэкенд строит адрес и `@id` версии без своего слага
      // (`bookCardSlug`); `slug` выше бывает слагом версии другого языка.
      bookSlug: book?.slug ?? null,
      title: activeVersion?.title || '',
      author: activeVersion?.author || '',
      authorSlug:
        activeVersion?.authorId && preferredLang
          ? (authorSlugMap.get(authorSlugKey(activeVersion.authorId, preferredLang)) ?? null)
          : null,
      description: cleanedDesc,
      coverUrl: activeVersion?.coverImageUrl || '',
      rating: await this.getAverageRating(bookId),
      firstPublishedYear: activeVersion?.firstPublishedYear ?? null,
      editionPublishedYear: activeVersion?.editionPublishedYear ?? null,
      publicationYear: activeVersion?.firstPublishedYear
        ? activeVersion.firstPublishedYear
        : activeVersion?.editionPublishedYear
          ? activeVersion.editionPublishedYear
          : activeVersion?.publishedAt
            ? new Date(activeVersion.publishedAt).getFullYear()
            : null,
      language: preferredLang,
      categories,
      tags,
      primaryCategoryId: primaryCategoryId ?? null,
      primaryCategory,
      // Что выбрано, то и отдано: `versions` собран по белому списку и вычитать
      // из него ничего не нужно (`LEGACY-090`).
      versions: versions.map(({ contributors, worldEntities, faqItems, ...v }) => ({
        ...v,
        // F09-7a: пары FAQ версии под своим именем, сырое имя связи наружу не уходит.
        editorialFaq: faqItems,
        // F08-1: сырое имя связи наружу не уходит — только `worldKeys`.
        worldKeys: worldEntities,
        coverUrl: v.coverImageUrl, // compatibility alias
        authorSlug: authorSlugOf(v),
        // F01-5: сырые `contributors` вычитаются здесь и в ответ не уходят, только имена.
        translators: mapTranslators(contributors),
      })),
      createdAt: book?.createdAt || new Date(),
      updatedAt: book?.updatedAt || new Date(),
      // Keep legacy structure properties for compatibility
      book: { id: bookId, slug: targetVersion?.slug || slug },
      availableLanguages,
      hasText,
      hasAudio,
      hasSummary,
      versionIds: {
        text: textVersion?.id ?? null,
        audio: audioVersion?.id ?? null,
      },
      seo,
    };
  }

  /**
   * Find related books for a book page: same-author and similar-by-category cards.
   *
   * Returns a compact BookCardDto[] per block (no versions/translations/JSON content).
   * - sameAuthor matched by stable `authorId` (NOT by localized author string); legacy fallback by
   *   normalized author string only when authorId IS NULL.
   * - similar matched by stable `categoryId`.
   * - Rating fetched via a single `groupBy` (no N+1).
   * - Stable sort: sameAuthor by publishedAt DESC, id ASC; similar by matched-categories count DESC,
   *   rating DESC, publishedAt DESC, id ASC; fallback by rating DESC, publishedAt DESC, id ASC.
   * - Dedup: current book excluded; a book cannot appear in both blocks; total <= limit.
   *
   * SQL count is bounded by a constant (does not grow with `limit`); no N+1.
   */
  async findRelated(
    slug: string,
    lang: Language,
    limit = 8,
  ): Promise<{
    sameAuthor: BookCardDto[];
    similar: BookCardDto[];
  }> {
    const effectiveLimit = Math.min(Math.max(limit, 1), 16);
    const sameAuthorTake = Math.ceil(effectiveLimit / 2);

    // 1. Resolve the current book's published version for this language
    const currentVersion = await this.prisma.bookVersion.findFirst({
      where: { slug, language: lang, status: 'published' },
      select: {
        bookId: true,
        author: true,
        authorId: true,
      },
    });

    let currentBookId: string | null = currentVersion?.bookId ?? null;
    let currentAuthor: string | null = currentVersion?.author ?? null;
    let currentAuthorId: string | null = currentVersion?.authorId ?? null;
    let currentCategoryIds: string[] = [];

    if (!currentBookId) {
      // Fallback: find by slug across any language, then check a version for the requested lang.
      //
      // 🔴 `LEGACY-375`, тот же класс, что у `getOverview` выше: слаг версии уникален лишь
      // в паре с языком, поэтому один слаг законно принадлежит версиям **разных книг**,
      // и без `orderBy` подборка похожих собиралась бы вокруг произвольной из них.
      // Маршрут `GET /:lang/books/:slug/related` кэшируется публично, то есть случайный
      // исход замерзал бы на 300 секунд плюс час. Решение арбитра 13.09.2026.
      const anyVersion = await this.prisma.bookVersion.findFirst({
        where: { slug, status: 'published' },
        orderBy: { language: 'asc' },
        select: { bookId: true },
      });
      // Затем `Book.slug` — третий шаг `getOverview`: на него ведёт карточка версии без своего
      // слага (`bookCardSlug`, `LEGACY-472`), и без этого шага страница открывается, а её
      // «другие книги автора» и похожие отвечают 404. Только книга с опубликованной версией:
      // черновая книга по своему слагу подборку не получает, как и по слагу версии выше.
      const legacyBook = anyVersion
        ? null
        : await this.prisma.book.findFirst({
            where: { slug, versions: { some: { status: 'published' } } },
            select: { id: true },
          });
      currentBookId = anyVersion?.bookId ?? legacyBook?.id ?? null;
      if (currentBookId) {
        const langVersion = await this.prisma.bookVersion.findFirst({
          where: { bookId: currentBookId, language: lang, status: 'published' },
          select: { author: true, authorId: true },
        });
        currentAuthor = langVersion?.author ?? null;
        currentAuthorId = langVersion?.authorId ?? null;
      }
    }

    if (!currentBookId) {
      throw new NotFoundException(`Book with slug "${slug}" not found in language "${lang}"`);
    }

    // Gather all category IDs of the current book's version for this language
    if (currentBookId) {
      const currentLangVersion = await this.prisma.bookVersion.findFirst({
        where: { bookId: currentBookId, language: lang, status: 'published' },
        select: { id: true },
      });
      if (currentLangVersion) {
        const cats = await this.prisma.bookCategory.findMany({
          where: { bookVersionId: currentLangVersion.id },
          select: { categoryId: true },
        });
        currentCategoryIds = cats.map((c) => c.categoryId);
      }
    }

    // 2. sameAuthor: by stable authorId (preferred) or author string (legacy fallback)
    const sameAuthorWhere: Prisma.BookVersionWhereInput = {
      bookId: { not: currentBookId },
      language: lang,
      status: 'published',
      ...(currentAuthorId
        ? { authorId: currentAuthorId }
        : currentAuthor
          ? { author: { equals: currentAuthor, mode: 'insensitive' } }
          : {}),
    };

    const sameAuthorVersions = await this.prisma.bookVersion.findMany({
      where: sameAuthorWhere,
      select: BOOK_CARD_SELECT,
      orderBy: [{ publishedAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
      take: sameAuthorTake,
    });

    const sameAuthorIds = sameAuthorVersions.map((v) => v.bookId);
    const excludedFromSimilar = new Set<string>([currentBookId, ...sameAuthorIds]);

    // 3. similar: by any shared category ID (stable), excluding sameAuthor + current.
    //    Collect candidates first; rating sort applied after ratings are fetched (below).
    let similarCandidates: { version: (typeof sameAuthorVersions)[number]; matched: number }[] = [];
    if (currentCategoryIds.length > 0) {
      const similarBookVersions = await this.prisma.bookCategory.findMany({
        where: {
          categoryId: { in: currentCategoryIds },
          bookVersion: {
            bookId: { notIn: Array.from(excludedFromSimilar) },
            language: lang,
            status: 'published',
          },
        },
        select: {
          bookVersion: { select: BOOK_CARD_SELECT },
          categoryId: true,
        },
      });

      // Aggregate: count matched categories per bookId
      const byBookId = new Map<
        string,
        { version: (typeof sameAuthorVersions)[number]; matched: number }
      >();
      for (const row of similarBookVersions) {
        const v = row.bookVersion;
        const existing = byBookId.get(v.bookId);
        if (existing) {
          existing.matched += 1;
        } else {
          byBookId.set(v.bookId, { version: v, matched: 1 });
        }
      }
      similarCandidates = Array.from(byBookId.values());
    }

    // 4. fallback candidates: any published books in this language not yet selected
    const similarCandidateBookIds = similarCandidates.map((c) => c.version.bookId);
    const remainingSlots = effectiveLimit - sameAuthorVersions.length - similarCandidates.length;
    let fallbackCandidates: (typeof sameAuthorVersions)[number][] = [];
    if (remainingSlots > 0) {
      const alreadySelected = new Set<string>([
        currentBookId,
        ...sameAuthorIds,
        ...similarCandidateBookIds,
      ]);
      // Fetch a slightly larger pool to allow rating-based sorting, then trim
      fallbackCandidates = await this.prisma.bookVersion.findMany({
        where: {
          bookId: { notIn: Array.from(alreadySelected) },
          language: lang,
          status: 'published',
        },
        select: BOOK_CARD_SELECT,
        // Order by publishedAt as a baseline; final rating-based sort below
        orderBy: [{ publishedAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
        take: remainingSlots,
      });
    }

    // 5. Ratings via a single groupBy (no N+1) — for all selected books (sameAuthor + similar + fallback)
    const candidateBookIds = Array.from(
      new Set<string>([
        ...sameAuthorIds,
        ...similarCandidates.map((c) => c.version.bookId),
        ...fallbackCandidates.map((v) => v.bookId),
      ]),
    );
    const ratingsMap = await loadBookCardRatings(this.prisma, candidateBookIds);

    // Sort similar by matched DESC, rating DESC, publishedAt DESC, id ASC (stable)
    const similarSorted = similarCandidates
      .sort(
        (a, b) =>
          b.matched - a.matched ||
          (ratingsMap.get(b.version.bookId)?.avg ?? -1) -
            (ratingsMap.get(a.version.bookId)?.avg ?? -1) ||
          this.comparePublishedAtDesc(a.version.publishedAt, b.version.publishedAt) ||
          a.version.id.localeCompare(b.version.id),
      )
      .slice(0, effectiveLimit - sameAuthorVersions.length)
      .map((x) => x.version);

    // Fill remaining with fallback, sorted by rating DESC, publishedAt DESC, id ASC (stable)
    const remainingAfterSimilar = effectiveLimit - sameAuthorVersions.length - similarSorted.length;
    const fallbackSorted = fallbackCandidates
      .filter((v) => !similarSorted.some((s) => s.bookId === v.bookId))
      .sort(
        (a, b) =>
          (ratingsMap.get(b.bookId)?.avg ?? -1) - (ratingsMap.get(a.bookId)?.avg ?? -1) ||
          this.comparePublishedAtDesc(a.publishedAt, b.publishedAt) ||
          a.id.localeCompare(b.id),
      )
      .slice(0, Math.max(remainingAfterSimilar, 0));
    const similarVersions = [...similarSorted, ...fallbackSorted];

    // 6. Fetch author slugs (AuthorTranslation.slug) for the requested language
    const authorIds = Array.from(
      new Set<string>(
        [...sameAuthorVersions, ...similarVersions]
          .map((v) => v.authorId)
          .filter((id): id is string => !!id),
      ),
    );
    // Карточка ведёт на `/{lang}/author/...`, то есть слаг нужен в языке страницы;
    // перевода на него нет — ссылки не будет, имя останется текстом.
    const authorSlugMap = await this.authors.getSlugsByAuthorIds(
      authorIds.map((authorId) => ({ authorId, language: lang })),
    );

    return {
      sameAuthor: sameAuthorVersions.map((v) =>
        this.toBookCardDto(v, ratingsMap, authorSlugMap, lang),
      ),
      similar: similarVersions.map((v) => this.toBookCardDto(v, ratingsMap, authorSlugMap, lang)),
    };
  }

  /**
   * Compact paginated list of published book cards for a language (homepage / catalog).
   *
   * Returns BookCardDto[] (no versions/translations/JSON content). One card per book,
   * using the localized published version for slug/title/author/cover.
   * Rating via a single groupBy (no N+1). Server-side max limit = 48.
   *
   * Supports optional filters:
   * - sort: 'popular' (rating desc, publishedAt desc, id asc) or 'new' (publishedAt desc, id asc)
   * - type: 'audio' (hasAudio === true) or 'text' (hasText === true)
   * - q: search by title/author (case-insensitive contains)
   */
  async findCards(
    lang: Language,
    page = 1,
    limit = 24,
    sort?: string,
    type?: string,
    q?: string,
  ): Promise<{
    items: BookCardDto[];
    pagination: PaginationInfoDto;
  }> {
    const effectivePage = Math.max(page, 1);
    const effectiveLimit = Math.min(Math.max(limit, 1), BOOK_CARDS_MAX_LIMIT);
    const skip = (effectivePage - 1) * effectiveLimit;

    // Отбор один на весь метод и на обе ветки сортировки. До 29.08.2026 их было два:
    // объект `Prisma.BookVersionWhereInput` для `total` и `groupBy`, и этот набор для
    // сырого запроса ветки `popular`. Фильтр, добавленный в один набор и забытый
    // в другом, отдавал бы список и `total` из разных выборок на одном URL - `totalPages`
    // насчитывал бы страницы, которых нет. Ни `tsc`, ни линт двух наборов не сличают.
    const conditions: Prisma.Sql[] = [
      Prisma.sql`bv.language = ${lang}::"Language"`,
      Prisma.sql`bv.status = 'published'::"PublicationStatus"`,
    ];
    if (type === 'audio') {
      conditions.push(
        Prisma.sql`EXISTS (SELECT 1 FROM "AudioChapter" ac WHERE ac."bookVersionId" = bv.id)`,
      );
    } else if (type === 'text') {
      conditions.push(
        Prisma.sql`(EXISTS (SELECT 1 FROM "Chapter" ch WHERE ch."bookVersionId" = bv.id) OR bv.type = 'text'::"BookType")`,
      );
    }
    if (q) {
      // `%` и `_` в запросе — символы, а не подстановки (`LEGACY-462`): «100%» иначе совпал бы со всем.
      const pattern = `%${escapeLikeWildcards(q)}%`;
      conditions.push(
        Prisma.sql`(bv.title ILIKE ${pattern} ESCAPE '\\' OR bv.author ILIKE ${pattern} ESCAPE '\\')`,
      );
    }
    const whereSql = Prisma.join(conditions, ' AND ');

    // Одна книга - одна строка, и это самая свежая её версия: `DISTINCT ON` берёт
    // первую строку каждой группы в порядке своего `ORDER BY`, поэтому первые
    // выражения этого `ORDER BY` обязаны совпадать с выражениями `DISTINCT ON`.
    // Фрагмент общий на обе ветки: разъехавшись, они выбрали бы разные версии одной
    // книги, и на витрине одна карточка получила бы разные `slug`, заголовок и обложку
    // в зависимости от сортировки, а `total` при этом совпал бы.
    const dedupedByBook = Prisma.sql`
      SELECT DISTINCT ON (bv."bookId") bv."bookId", bv."publishedAt", bv.id
      FROM "BookVersion" bv
      WHERE ${whereSql}
      ORDER BY bv."bookId", bv."publishedAt" DESC NULLS LAST, bv.id ASC
    `;

    // Счёт книг, а не версий, одной строкой. `::int` обязателен: `COUNT` отдаёт
    // `BigInt`, и без приведения подсчёт страниц падает в `TypeError`.
    const totalRows = await this.prisma.$queryRaw<Array<{ total: number }>>`
      SELECT COUNT(*)::int AS total
      FROM (
        SELECT DISTINCT bv."bookId"
        FROM "BookVersion" bv
        WHERE ${whereSql}
      ) matched
    `;
    const total = totalRows[0]?.total ?? 0;

    // Страница за пределами выдачи в базу за страницей не ходит (`LEGACY-255`).
    // `LIMIT/OFFSET` режет страницу **после** сортировки, поэтому `?page=1000000`
    // стоил ровно столько же, сколько первая страница, а `PublicCacheInterceptor`
    // ключуется по URL - перебор номеров шёл мимо кэша каждым запросом. Ответ
    // не меняется: пустой список и честный `total`. `buildCardsResponse` на пустом
    // наборе в базу тоже не ходит.
    if (skip >= total) {
      return this.buildCardsResponse([], lang, effectivePage, effectiveLimit, total);
    }

    if (sort === 'popular') {
      // 🔴 Сортировка по рейтингу считается в базе (`LEGACY-128`). До этого
      // ветка забирала **все** опубликованные версии под фильтр без `take`,
      // агрегировала рейтинги по всему каталогу и резала страницу через
      // `slice` уже в памяти процесса: стоимость первой страницы равнялась
      // размеру каталога, а включался этот режим значением query-параметра,
      // который приходит снаружи.
      //
      // Второй ключ развёрнут на `DESC NULLS LAST` (`LEGACY-253`). До 29.08.2026 здесь
      // стояло `ASC NULLS FIRST` - дословный перенос прежнего кода, который звал
      // `comparePublishedAtDesc(b, a)` с переставленными аргументами: функция, названная
      // `Desc`, упорядочивала по возрастанию, а книги без даты ставила в начало группы.
      // Ни JSDoc метода, ни ветка `new` с этим не сходились. Разворот - разовый сдвиг
      // границ страниц популярного каталога: у книг без оценок рейтинг общий, и таких
      // большинство, поэтому второй ключ решает порядок почти всей выдачи.
      // Рейтинг по убыванию, книга без оценок после любой оценённой -
      // `COALESCE(..., -1)` вместо прежнего `?? -1`; третий ключ - `id`.
      const rows = await this.prisma.$queryRaw<Array<{ bookId: string }>>`
        WITH matched AS (
          ${dedupedByBook}
        ),
        ranked AS (
          SELECT m."bookId", m."publishedAt", m.id, AVG(r.score) AS "avgScore"
          FROM matched m
          LEFT JOIN "BookRating" r ON r."bookId" = m."bookId"
          GROUP BY m."bookId", m."publishedAt", m.id
        )
        SELECT ranked."bookId"
        FROM ranked
        ORDER BY COALESCE(ranked."avgScore", -1) DESC,
                 ranked."publishedAt" DESC NULLS LAST,
                 ranked.id ASC
        LIMIT ${effectiveLimit} OFFSET ${skip}
      `;

      const paginatedBookIds = rows.map((row) => row.bookId);
      return this.buildCardsResponse(paginatedBookIds, lang, effectivePage, effectiveLimit, total);
    }

    // Default/new sort: дедупликация по книге идёт **до** страницы (`LEGACY-254`).
    // Прежде здесь стоял `findMany` с `distinct: ['bookId']`, `skip` и `take`, а Prisma
    // применяет `distinct` уже **после** того, как страница отрезана: две версии одной
    // книги в окне страницы - и карточек меньше, чем обещает `limit`, при верном `total`.
    // Сегодня этого не видно (`@@unique([bookId, language])` плюс язык всегда в фильтре),
    // но снятие уникальности или необязательный язык оживили бы дефект в правке,
    // с этим методом не связанной. Убрать дедупликацию вовсе нельзя:
    // `buildCardsResponse` раскладывает `bookIds` по `Map`, и повторившийся `bookId`
    // дал бы **две одинаковые** карточки вместо одной пропавшей.
    // Порядок страницы - тот же `publishedAt DESC NULLS LAST, id ASC`, что и раньше.
    const rows = await this.prisma.$queryRaw<Array<{ bookId: string }>>`
      SELECT deduped."bookId"
      FROM (
        ${dedupedByBook}
      ) deduped
      ORDER BY deduped."publishedAt" DESC NULLS LAST, deduped.id ASC
      LIMIT ${effectiveLimit} OFFSET ${skip}
    `;

    const bookIds = rows.map((row) => row.bookId);
    return this.buildCardsResponse(bookIds, lang, effectivePage, effectiveLimit, total);
  }

  /**
   * Compact paginated list of published book cards for an author (author page "load more").
   *
   * `authorSlug` is resolved to a stable `authorId` via AuthorTranslation.slug (requested
   * language first, then `en`). Набор, порядок и форма карточек — общие со страницей автора:
   * `AuthorService.getPublishedBookCards` (решение арбитра 14.10.2026, `F02 | F02-1`), иначе
   * догрузка отдавала бы другой набор книг в другом порядке, чем первая порция страницы.
   */
  async findCardsByAuthor(
    authorSlug: string,
    lang: Language,
    page = 1,
    limit = 24,
  ): Promise<{
    items: BookCardDto[];
    pagination: PaginationInfoDto;
  }> {
    const effectivePage = Math.max(page, 1);
    const effectiveLimit = Math.min(Math.max(limit, 1), BOOK_CARDS_MAX_LIMIT);
    const skip = (effectivePage - 1) * effectiveLimit;

    const author = await this.authors.resolvePublicAuthorRef(authorSlug, lang);
    if (!author) {
      return paginated([], { page: effectivePage, limit: effectiveLimit, total: 0 });
    }

    const { entries, total } = await this.authors.getPublishedBookCards(author, lang, {
      skip,
      take: effectiveLimit,
    });
    // Год первой публикации нужен только странице автора; в общей карточке его нет.
    return paginated(
      entries.map((e) => e.card),
      { page: effectivePage, limit: effectiveLimit, total },
    );
  }

  /**
   * Compact paginated list of published book cards for a category (or genre/collection).
   *
   * Resolves the category slug to a stable category ID via CategoryTranslation,
   * then returns BookCardDto[] for books in that category.
   */
  async findCardsByCategory(
    categorySlug: string,
    lang: Language,
    page = 1,
    limit = 24,
  ): Promise<{
    category: Record<string, unknown> | null;
    items: BookCardDto[];
    pagination: PaginationInfoDto;
  }> {
    const effectivePage = Math.max(page, 1);
    const effectiveLimit = Math.min(Math.max(limit, 1), BOOK_CARDS_MAX_LIMIT);
    const skip = (effectivePage - 1) * effectiveLimit;

    // Resolve category slug to a stable category ID (prefer translation, fallback base slug)
    // Поле Robots `Seo` перевода — для свёртки `indexable` ниже (`LEGACY-422`, `T90`), в ответ не уходит.
    const catTrans = await this.prisma.categoryTranslation.findUnique({
      where: { language_slug: { language: lang, slug: categorySlug } },
      include: { seo: { select: { robots: true } } },
    });

    let categoryId: string | null = catTrans?.categoryId ?? null;
    let matchedRobotsSeo = catTrans?.seo ?? null;
    let matchedTranslation: Record<string, unknown> | null = catTrans
      ? { ...foldCategoryTranslation(catTrans), category: undefined }
      : null;

    if (!categoryId) {
      const baseCat = await this.prisma.category.findFirst({
        where: {
          OR: [
            { slug: categorySlug },
            ...(categorySlug.match(/^[0-9a-f-]{36}$/i) ? [{ id: categorySlug }] : []),
          ],
        },
        select: { id: true },
      });
      if (!baseCat) {
        return {
          category: null,
          ...paginated([], { page: effectivePage, limit: effectiveLimit, total: 0 }),
        };
      }
      categoryId = baseCat.id;

      const trans = await this.prisma.categoryTranslation.findFirst({
        where: { categoryId, language: lang },
        include: { seo: { select: { robots: true } } },
      });
      matchedRobotsSeo = trans?.seo ?? null;
      matchedTranslation = trans
        ? { ...foldCategoryTranslation(trans), category: undefined }
        : null;
    }
    // Fetch full category with translation
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
      select: {
        id: true,
        key: true,
        slug: true,
        name: true,
        type: true,
        parentId: true,
        indexable: true,
        isVisible: true,
        sortOrder: true,
      },
    });

    // Find distinct bookIds that have a published version in this language with this category
    const bookIds = await this.getBookIdsByCategory(categoryId, lang, skip, effectiveLimit);
    const total = await this.countBookIdsByCategory(categoryId, lang);

    const cardsResponse = await this.buildCardsResponse(
      bookIds,
      lang,
      effectivePage,
      effectiveLimit,
      total,
    );

    return {
      category: category
        ? {
            id: category.id,
            key: category.key,
            slug: matchedTranslation?.slug ?? category.slug,
            name: matchedTranslation?.name ?? category.name,
            type: category.type,
            parentId: category.parentId,
            // Флаг категории и `noindex` поля Robots `Seo` перевода — правило деталей категории
            // (`LEGACY-422`, `T90`, решение арбитра 03.10.2026).
            indexable: isCategoryTermOpen(category, matchedRobotsSeo),
            isVisible: category.isVisible,
            sortOrder: category.sortOrder,
            booksCount: total,
            language: lang,
            translation: matchedTranslation,
            translations: matchedTranslation ? [matchedTranslation] : [],
          }
        : null,
      items: cardsResponse.items,
      pagination: cardsResponse.pagination,
    };
  }

  /**
   * Compact paginated list of published book cards for a tag.
   *
   * Resolves the tag slug to a stable tag ID via TagTranslation,
   * then returns BookCardDto[] for books with that tag.
   */
  async findCardsByTag(
    tagSlug: string,
    lang: Language,
    page = 1,
    limit = 24,
    includeTag = false,
  ): Promise<{
    tag: Record<string, unknown> | null;
    items: BookCardDto[];
    pagination: PaginationInfoDto;
  }> {
    const effectivePage = Math.max(page, 1);
    const effectiveLimit = Math.min(Math.max(limit, 1), BOOK_CARDS_MAX_LIMIT);
    const skip = (effectivePage - 1) * effectiveLimit;

    // Resolve tag slug to a stable tag ID (prefer translation, fallback base slug)
    // Поле Robots `Seo` перевода читается для свёртки `indexable` (`LEGACY-422`, `T90`) и в ответ
    // не уходит: `translation` отдаётся целиком, поэтому `seo` снимается до `parseRelatedSlugs`.
    const tagTransWithSeo = await this.prisma.tagTranslation.findUnique({
      where: { language_slug: { language: lang, slug: tagSlug } },
      include: { seo: { select: { robots: true } } },
    });
    let tagId: string | null = tagTransWithSeo?.tagId ?? null;
    let matchedRobotsSeo = tagTransWithSeo?.seo ?? null;
    // `related*Slugs` разбираются на выходе из базы: `translation` уходит в ответ целиком,
    // и сырой `Json` там не сверяла схема (`LEGACY-417`, `T74`).
    let matchedTranslation: WithParsedRelatedSlugs<TagTranslation> | null = tagTransWithSeo
      ? parseRelatedSlugs(foldTagTranslation(tagTransWithSeo))
      : null;

    if (!tagId) {
      const baseTag = await this.prisma.tag.findFirst({
        where: { slug: tagSlug, isVisible: true },
        select: { id: true },
      });
      if (!baseTag) {
        return {
          tag: null,
          ...paginated([], { page: effectivePage, limit: effectiveLimit, total: 0 }),
        };
      }
      tagId = baseTag.id;

      const trans = await this.prisma.tagTranslation.findFirst({
        where: { tagId, language: lang },
        include: { seo: { select: { robots: true } } },
      });
      matchedRobotsSeo = trans?.seo ?? null;
      matchedTranslation = trans ? parseRelatedSlugs(foldTagTranslation(trans)) : null;
    }

    // Find distinct bookIds that have a published version in this language with this tag
    const bookIds = await this.getBookIdsByTag(tagId, lang, skip, effectiveLimit);
    const total = await this.countBookIdsByTag(tagId, lang);

    const cardsResponse = await this.buildCardsResponse(
      bookIds,
      lang,
      effectivePage,
      effectiveLimit,
      total,
    );

    let tagResult: Record<string, unknown> | null = null;
    if (includeTag) {
      const tag = await this.prisma.tag.findUnique({
        where: { id: tagId },
        select: {
          id: true,
          key: true,
          slug: true,
          name: true,
          indexable: true,
          isVisible: true,
          sortOrder: true,
        },
      });
      if (tag) {
        // 🔴 Слаги из `related*Slugs` разрешаются здесь, а не рендерятся как есть.
        // Раньше страница тега выводила их напрямую: существование термина не
        // проверялось, видимость и индексируемость тоже, а текстом ссылки шёл
        // сырой слаг. Замер на проде 09.08.2026 по `en`: из 1039 таких ссылок
        // 114 вели на несуществующий термин и 622 — на закрытый `noindex`.
        //
        // Отдаются **факты**, без вердикта: решение «ставить ли ссылку»
        // принимает фронтовый `isTaxonomyLinkable`, и он обязан остаться в
        // одном экземпляре.
        const relatedTerms = await this.relatedTaxonomy.resolve(lang, {
          tags: matchedTranslation?.relatedTagSlugs ?? [],
          genres: matchedTranslation?.relatedGenreSlugs ?? [],
          categories: matchedTranslation?.relatedCategorySlugs ?? [],
          collections: matchedTranslation?.relatedCollectionSlugs ?? [],
        });

        tagResult = {
          id: tag.id,
          key: tag.key,
          slug: matchedTranslation?.slug ?? tag.slug,
          name: matchedTranslation?.name ?? tag.name,
          // Флаг тега, перевода на этот язык и `noindex` поля Robots `Seo` перевода — то же правило,
          // что у `TagsService.list` (`LEGACY-422`, `T73`/`T81`/`T90`): по нему фронт решает robots,
          // когда SEO-бандл не ответил.
          indexable: isTagTermOpen(tag, matchedTranslation, matchedRobotsSeo),
          isVisible: tag.isVisible,
          sortOrder: tag.sortOrder,
          booksCount: total,
          language: lang,
          translation: matchedTranslation,
          translations: matchedTranslation ? [matchedTranslation] : [],
          relatedTerms,
        };
      }
    }

    return {
      tag: tagResult,
      items: cardsResponse.items,
      pagination: cardsResponse.pagination,
    };
  }

  private async getBookIdsByCategory(
    categoryId: string,
    lang: Language,
    skip: number,
    take: number,
  ): Promise<string[]> {
    const versions = await this.prisma.bookVersion.findMany({
      where: {
        language: lang,
        status: 'published',
        categories: { some: { categoryId } },
      },
      select: { id: true, bookId: true },
      distinct: ['bookId'],
      skip,
      take,
      orderBy: [{ publishedAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
    });
    return versions.map((v) => v.bookId);
  }

  private async countBookIdsByCategory(categoryId: string, lang: Language): Promise<number> {
    const groups = await this.prisma.bookVersion.groupBy({
      by: ['bookId'],
      where: {
        language: lang,
        status: 'published',
        categories: { some: { categoryId } },
      },
    });
    return groups.length;
  }

  private async getBookIdsByTag(
    tagId: string,
    lang: Language,
    skip: number,
    take: number,
  ): Promise<string[]> {
    const versions = await this.prisma.bookVersion.findMany({
      where: {
        language: lang,
        status: 'published',
        tags: { some: { tagId } },
      },
      select: { id: true, bookId: true },
      distinct: ['bookId'],
      skip,
      take,
      orderBy: [{ publishedAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
    });
    return versions.map((v) => v.bookId);
  }

  private async countBookIdsByTag(tagId: string, lang: Language): Promise<number> {
    const groups = await this.prisma.bookVersion.groupBy({
      by: ['bookId'],
      where: {
        language: lang,
        status: 'published',
        tags: { some: { tagId } },
      },
    });
    return groups.length;
  }

  /**
   * Build a BookCardDto[] response from a set of bookIds for a language.
   * Shared by findCards / findCardsByCategory / findCardsByTag; the author shelf goes through
   * `AuthorService.getPublishedBookCards` (F02-1).
   */
  private async buildCardsResponse(
    bookIds: string[],
    lang: Language,
    page: number,
    limit: number,
    total: number,
  ): Promise<PaginatedResult<BookCardDto>> {
    if (bookIds.length === 0) return paginated([], { page, limit, total });

    // Fetch one localized published version per book (the first by publishedAt desc)
    const versions = await this.prisma.bookVersion.findMany({
      where: { bookId: { in: bookIds }, language: lang, status: 'published' },
      select: BOOK_CARD_SELECT,
      orderBy: [{ publishedAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
    });

    // Deduplicate by bookId (keep first = latest publishedAt), preserve bookIds order
    const byBookId = new Map<string, (typeof versions)[number]>();
    for (const v of versions) {
      if (!byBookId.has(v.bookId)) byBookId.set(v.bookId, v);
    }
    const ordered = bookIds
      .map((id) => byBookId.get(id))
      .filter((v): v is (typeof versions)[number] => !!v);

    const ratingsMap = await loadBookCardRatings(this.prisma, bookIds);
    const authorIds = Array.from(
      new Set(ordered.map((v) => v.authorId).filter((id): id is string => !!id)),
    );
    // Карточка ведёт на `/{lang}/author/...`, то есть слаг нужен в языке страницы;
    // перевода на него нет — ссылки не будет, имя останется текстом.
    const authorSlugMap = await this.authors.getSlugsByAuthorIds(
      authorIds.map((authorId) => ({ authorId, language: lang })),
    );

    return paginated(
      ordered.map((v) => this.toBookCardDto(v, ratingsMap, authorSlugMap, lang)),
      { page, limit, total },
    );
  }

  /**
   * Comparator: newest first, undated last. ⚠️ Звать `(a, b)` — перестановка аргументов
   * переворачивает и порядок дат, и место записей без даты (`LEGACY-253`).
   */
  private comparePublishedAtDesc(a: Date | null | undefined, b: Date | null | undefined): number {
    if (!a && !b) return 0;
    if (!a) return 1; // nulls last
    if (!b) return -1;
    return b.getTime() - a.getTime();
  }

  private toBookCardDto(
    version: BookCardRow,
    ratingsMap: Map<string, BookCardRating>,
    authorSlugMap: Map<string, string>,
    lang: Language,
  ): BookCardDto {
    return toBookCardDto(
      version,
      ratingsMap.get(version.bookId),
      version.authorId ? (authorSlugMap.get(authorSlugKey(version.authorId, lang)) ?? null) : null,
    );
  }

  async update(id: string, data: UpdateBookDto) {
    // Базовый слаг книги участвует в резолве публичного URL как фолбэк, когда у
    // версии слага нет, поэтому его смена ломает адрес во всех языках сразу
    // (LEGACY-062). Транзакция здесь появилась именно ради этого: без неё
    // существовал бы момент, когда слаг уже новый, а редиректа со старого ещё нет.
    // 🔴 `LEGACY-320`. Старый слаг для редиректа берётся из строки, запертой внутри
    // транзакции, а не из чтения на пуле: иначе встречная смена слага, закоммиченная
    // между чтением и записью, оставалась без редиректа со своего слага. Замок
    // `FOR NO KEY UPDATE`: писателей строки сериализует, а вставки версий, лайков
    // и оценок (`FOR KEY SHARE` проверки FK) не держит до записи слага; сама запись
    // уникального `slug` поднимает замок до `FOR UPDATE`, как и до правки
    // (решения арбитра 25.09.2026).
    return this.prisma.$transaction(async (tx) => {
      const currentSlug = await this.lockBookRow(tx, id, 'noKeyUpdate');

      // `LEGACY-437`: предел длины — только у изменённого слага; неизменный слаг старой книги проходит.
      assertChangedSlugLength(data.slug, currentSlug);
      if (data.slug && data.slug !== currentSlug) {
        // `LEGACY-437`: `Book.slug` — фоллбэк резолва, версия чужой книги с этим слагом или её
        // старый адрес нашлись бы раньше него. Замок слагов — общий с писателями версий; прежний
        // запирается тоже: ниже он становится старым адресом.
        await lockBookSlugs(tx, currentSlug, data.slug);
        if (await findBookSlugConflict(tx, data.slug, id)) {
          throw new BadRequestException(BOOK_SLUG_TAKEN_BY_OTHER_BOOK_MESSAGE);
        }
      }

      const updated = await tx.book.update({ where: { id }, data });
      // История адресов — последней в транзакции: под ней общий замок книжных редиректов, после
      // которого запирать можно только строки `SlugRedirect` (решение арбитра `T221 | LEGACY-488`);
      // запись `Book.slug` поднимает замок строки и потому идёт до неё.
      if (data.slug && data.slug !== currentSlug) {
        await this.slugRedirects.recordBaseSlugChange('book', currentSlug, data.slug, tx, id);
      }
      return updated;
      // Явный дедлайн (`L-020`): замок слага держит и создание версии до своего коммита
      // (`BOOK_VERSION_CREATE_TX_OPTIONS`); на дефолтных 5 секундах здесь был бы `P2028` и 500.
    }, BOOK_SLUG_WRITE_TX_OPTIONS);
  }

  /**
   * Замок строки книги — одна точка на всех писателей (`LEGACY-320`, образец —
   * `TagLockService`). Отдаёт слаг запертой строки.
   *
   * Сила замка — аргумент: `update` берёт `FOR NO KEY UPDATE` и FK-вставок не держит,
   * `remove` — `FOR UPDATE`, который обязан с ними конфликтовать (см. `remove`).
   * Два литерала, а не подстановка: `$queryRaw` параметризует значения, не ключевые слова.
   *
   * Ноль строк — книгу снёс встречный запрос, пока мы ждали замка. Идти дальше
   * нельзя: запись ответит `P2025`, глобального фильтра Prisma в проекте нет,
   * и наружу уйдёт 500 вместо 404. Приём взят у `lockLicenseSnapshot`.
   */
  private async lockBookRow(
    tx: Prisma.TransactionClient,
    id: string,
    strength: 'update' | 'noKeyUpdate',
  ): Promise<string> {
    const locked =
      strength === 'update'
        ? await tx.$queryRaw<{ slug: string }[]>`
            SELECT slug FROM "Book" WHERE id = ${id} FOR UPDATE`
        : await tx.$queryRaw<{ slug: string }[]>`
            SELECT slug FROM "Book" WHERE id = ${id} FOR NO KEY UPDATE`;
    if (locked.length === 0) {
      throw new NotFoundException(`Book with ID ${id} not found`);
    }
    return locked[0].slug;
  }

  /**
   * `LEGACY-395`. `Book.slug` — фолбэк публичного резолва (см. `update()` выше),
   * и он **языконезависим**: при промахе по паре (слаг, язык) `getOverview`
   * берёт `bookVersion.findFirst({slug, status:'published'})` без фильтра
   * по языку, и лишь если не нашла ничего — падает на `Book.slug`. Значит одна
   * живая опубликованная версия с этим слагом держит адрес живым **во всех
   * пяти языках сразу**, а не только в своём — ответ здесь бинарный (жив
   * везде / мёртв везде), как у базового `Category.slug`, а не «по языкам»,
   * как у перевода. Решать это по каждому языку отдельно (прежняя редакция
   * правки) было ошибкой ревью: дефект внесён этим же заходом, починен здесь
   * же, а не новой записью.
   *
   * Преемника (как родитель у категории) у книги нет — только уборка.
   *
   * `LEGACY-320`, пачка `T71`: уборка идёт не только по `Book.slug`, но и по слагу
   * каждой версии, которую унёс каскад, — тем же общим предикатом `isBookSlugLive`
   * (`src/shared/slug/book-slug-liveness.ts`), что у прямого `DELETE /versions/:id`:
   * опубликованная версия с этим слагом в любом языке, иначе `Book.slug` другой книги
   * (слаг версии против `Book.slug` не уникален). Слаги читаются до `book.delete`,
   * живость — после него.
   * Транзакция получает тот же явный дедлайн, что у соседей по этой задаче
   * (`TAG_TX_OPTIONS`, `CATEGORY_TREE_TX_OPTIONS`, `L-020`): каскад тянет
   * версии со всеми главами и статистикой чтения, и голая `$transaction`
   * укладывается в дефолтные 5 секунд не на каждой книге.
   */
  async remove(id: string, actorUserId: string | null) {
    return this.prisma.$transaction(async (tx) => {
      // Два замка, и ни один не лишний — иначе список каскадных версий разойдётся
      // с тем, что реально снесёт каскад. Обе дыры найдены ревью 20.09.2026.
      //
      // Первый, на строку книги, закрывает встречную **вставку** версии: `FOR UPDATE`
      // конфликтует с `FOR KEY SHARE`, который берёт на родительскую строку проверка
      // внешнего ключа. По существующим строкам такую вставку не поймать — новой
      // строки ещё нет, поэтому одним замком версий не обойтись.
      await this.lockBookRow(tx, id, 'update');

      // Второй замок и чтение снимков — одним запросом общего помощника. Он же
      // держит состав колонок снимка в одном месте с `VERSION_PUBLISHED`
      // и `VERSION_UNPUBLISHED`: рукописная копия `select` разошлась бы с ними молча
      // при первой же новой колонке `rightsLicense*`.
      //
      // Читается **до** удаления: после каскада ни идентификаторов, ни снимка взять
      // негде, а журнал обязан назвать каждую снесённую версию (решение арбитра
      // 20.09.2026, `LEGACY-180`).
      const doomedVersions = await lockLicenseSnapshotsByBook(tx, id);

      // Строки версий уже заперты выше; до удаления с них читается то, чего после каскада
      // взять негде. `seoId` — `LEGACY-400`, пачка `T61`: `BookVersion.seoId` без каскада,
      // `Seo` версий оставались сиротами. `slug` — `LEGACY-320`, пачка `T71`: у версии свой
      // слаг, и редирект на него без уборки висел бы 308-м на 404 — то же правило, что
      // у прямого `DELETE /versions/:id` (`book-version.service.ts`, `LEGACY-395`).
      const doomedVersionRefs = await tx.bookVersion.findMany({
        where: { bookId: id },
        select: { seoId: true, slug: true },
      });

      // `onDelete: Cascade` снимает версии книги вместе с ней — до запроса
      // живости слага ниже, поэтому свои же версии в нём уже не участвуют.
      const removed = await tx.book.delete({ where: { id } });

      for (const { seoId } of doomedVersionRefs) {
        await deleteSeoIfUnreferenced(tx, seoId);
      }

      // Событие на саму книгу и на каждую версию, которую унёс каскад. Без второй
      // половины журнал начинает врать ровно тем способом, который закрывали в `V1`:
      // `VERSION_PUBLISHED` пережил бы версию, стёртую вместе с книгой, и по журналу
      // она осталась бы опубликованной. Тот же класс, что снятие ролей при удалении
      // пользователя (`users.service.ts`).
      await this.adminAudit.record(tx, {
        action: AdminAuditAction.BOOK_DELETED,
        targetType: AdminAuditTargetType.BOOK,
        targetId: id,
        actorUserId,
        payload: { slug: removed.slug, versionCount: doomedVersions.length },
      });

      for (const version of doomedVersions) {
        await this.adminAudit.record(tx, {
          action: AdminAuditAction.VERSION_DELETED,
          targetType: AdminAuditTargetType.BOOK_VERSION,
          targetId: version.id,
          actorUserId,
          // `cascade` отличает эту строку от прямого `DELETE versions/:id`: без признака
          // журнал перестаёт различать «удалили версию» и «удалили книгу с версиями».
          // Снимок лицензий — тот же, что у `VERSION_PUBLISHED` и `VERSION_UNPUBLISHED`:
          // после каскада ответить, на что опиралась публикация, больше нечем.
          payload: {
            ...licenseSnapshotPayload(version),
            bookId: id,
            language: version.language,
            status: version.status,
            cascade: true,
          },
        });
      }

      // Живость решается после каскада и на каждый слаг отдельно тем же предикатом, что
      // у прямого удаления версии (`isBookSlugLive`, `src/shared/slug/`): слаг версии мог
      // совпасть с `Book.slug` или со слагом соседней версии, и `Set` спрашивает базу один раз.
      const doomedSlugs = new Set<string>([removed.slug]);
      for (const { slug } of doomedVersionRefs) {
        if (slug !== null) doomedSlugs.add(slug);
      }
      // Последним в транзакции: живость читается под общим замком книжных редиректов
      // (`cleanupDeadBookSlugs`, решение арбитра `T221 | LEGACY-488`).
      await this.slugRedirects.cleanupDeadBookSlugs(doomedSlugs, tx);

      return removed;
    }, BOOK_REMOVE_TX_OPTIONS);
  }

  /**
   * Check if a slug can be given to a book version in `language` - the rule of
   * `findVersionSlugConflict` (`src/shared/slug/book-slug-conflict.ts`), the same one
   * the version write path enforces.
   * @param slug - The slug to check
   * @param language - Version language
   * @param exclude - The edited version and/or the own book (see `resolveVersionSlugOwner`)
   * @returns The book id and slug of the conflict, or null if the slug is available
   */
  async checkVersionSlugExists(slug: string, language: Language, exclude: VersionSlugOwner = {}) {
    const owner = await this.resolveVersionSlugOwner(exclude);
    const conflict = await findVersionSlugConflict(this.prisma, slug, language, owner);
    return conflict ? { id: conflict.bookId, slug: conflict.slug } : null;
  }

  /**
   * The own book of a checked version slug. With a version id it is that version's book, and the
   * client's `bookId` is ignored: a mismatched pair must not clear a conflict. Without one - the
   * client's `bookId` (a version being created). A version id that does not exist gives no own
   * book: every match is then a conflict.
   */
  private async resolveVersionSlugOwner(exclude: VersionSlugOwner): Promise<VersionSlugOwner> {
    if (!exclude.versionId) return { bookId: exclude.bookId };
    const version = await this.prisma.bookVersion.findUnique({
      where: { id: exclude.versionId },
      select: { bookId: true },
    });
    return { versionId: exclude.versionId, bookId: version?.bookId };
  }

  /**
   * Check if a `Book.slug` is taken, by the rule of its write (`findBookSlugConflict`,
   * `LEGACY-437`): `Book.slug` of another book, a version of another book in any language, or an old
   * address of another book in any language. The answer keeps its shape: `id` is the holding book.
   * @param slug - The slug to check
   * @param excludeId - Optional own book ID (when editing): its slugs are no conflict
   * @returns The holding book and the slug, or null if the slug is available
   */
  async checkSlugExists(slug: string, excludeId?: string) {
    const conflict = await findBookSlugConflict(this.prisma, slug, excludeId);
    return conflict ? { id: conflict.bookId, slug } : null;
  }

  /**
   * Generate a unique slug by appending a numeric suffix.
   * @param baseSlug - The base slug to make unique
   * @param language - When set, the suffix is free for a version in this language by the rules
   *   of `checkVersionSlugExists`; otherwise among `Book.slug`
   * @param exclude - The edited version and/or the own book, as in `checkVersionSlugExists`
   * @returns A unique slug with numeric suffix (e.g., "harry-potter-2")
   */
  async generateUniqueSuggestedSlug(
    baseSlug: string,
    language?: Language,
    exclude: VersionSlugOwner = {},
  ): Promise<string> {
    // The own book is resolved once, not per candidate.
    const owner = language ? await this.resolveVersionSlugOwner(exclude) : {};
    const isTaken = async (candidate: string): Promise<boolean> =>
      Boolean(
        language
          ? await findVersionSlugConflict(this.prisma, candidate, language, owner)
          : await this.checkSlugExists(candidate, exclude.bookId),
      );

    return findFreeSlugSuggestionOneByOne(baseSlug, isTaken);
  }

  /**
   * Get all unique themes across all book versions.
   */
  async getAllThemes(): Promise<string[]> {
    const versions = await this.prisma.bookVersion.findMany({
      where: {
        NOT: {
          themes: {
            equals: Prisma.DbNull,
          },
        },
      },
      select: {
        themes: true,
      },
    });

    const uniqueThemes = new Set<string>();
    for (const v of versions) {
      if (Array.isArray(v.themes)) {
        for (const t of v.themes) {
          if (typeof t === 'string' && t.trim()) {
            uniqueThemes.add(t.trim());
          }
        }
      }
    }
    return Array.from(uniqueThemes).sort();
  }

  /**
   * Get Reader bootstrap data in a single request.
   */
  async getReaderBootstrap(
    slug: string,
    lang: Language,
    userId?: string,
    countryCode: string | null = null,
  ) {
    let overview: Awaited<ReturnType<BookService['getOverview']>>;
    try {
      overview = await this.getOverview(slug, lang);
    } catch (err) {
      if (err instanceof RedirectException) {
        // The RedirectException url has format: /api/[lang]/books/[targetSlug]/overview —
        // единственная с 15.09.2026, безъязыкая форма снята вместе с маршрутом (`LEGACY-387`).
        // We can extract the target slug from the URL to bypass redirection
        const match = err.url.match(/\/books\/([^/]+)\/overview/);
        if (match && match[1]) {
          overview = await this.getOverview(match[1], lang);
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }
    const textVersionId = overview.versionIds.text;
    let lastProgressChapterNumber: number | null = null;
    let lastProgressPosition = 0;
    let hasProgress = false;

    if (userId && textVersionId) {
      // 1. Try to find progress for the requested language version first
      const progress = await this.prisma.readingProgress.findFirst({
        where: {
          userId,
          bookVersionId: textVersionId,
        },
      });

      if (progress) {
        lastProgressChapterNumber = progress.chapterNumber;
        lastProgressPosition = progress.position;
        hasProgress = true;
      } else {
        // 2. Fallback: find progress in any other version of this book, ordered by latest updated
        const allVersionIds = overview.versions.map((v) => v.id);
        // 🔴 `select` вместо `include: { bookVersion: true }` (`LEGACY-127`):
        // прежний вариант тянул все 66 колонок версии, включая Json
        // `rightsContentHashInput` в 1,18 МБ (`LEGACY-090`), ради одного
        // `.type`. Наружу лишнее не уходило, но ездило из базы в процесс на
        // каждом открытии читалки - и любой будущий `return { ...version }`
        // превращал бы это в утечку правового контура.
        const fallbackProgress = await this.prisma.readingProgress.findFirst({
          where: {
            userId,
            bookVersionId: { in: allVersionIds },
          },
          select: {
            chapterNumber: true,
            position: true,
            bookVersion: { select: { type: true } },
          },
          orderBy: {
            updatedAt: 'desc',
          },
        });

        if (fallbackProgress && fallbackProgress.bookVersion.type === BookType.text) {
          lastProgressChapterNumber = fallbackProgress.chapterNumber;
          lastProgressPosition = fallbackProgress.position;
          hasProgress = true;
        }
      }
    }

    if (!textVersionId) {
      throw new NotFoundException(`No text version found for book slug "${slug}"`);
    }

    await this.geoBlockRuleService.assertAccess({
      bookVersionId: textVersionId,
      countryCode,
      scope: GeoBlockScope.TEXT_READER,
    });

    // Fetch chapters
    const chapters = await this.prisma.chapter.findMany({
      where: { bookVersionId: textVersionId },
      orderBy: { number: 'asc' },
      select: {
        id: true,
        number: true,
        title: true,
        content: true,
      },
    });

    return {
      bookId: overview.id,
      versionId: textVersionId,
      slug: overview.slug,
      title: overview.title,
      author: overview.author,
      chapters,
      lastProgress: hasProgress
        ? {
            chapterNumber: lastProgressChapterNumber,
            position: lastProgressPosition,
          }
        : null,
    };
  }
}
