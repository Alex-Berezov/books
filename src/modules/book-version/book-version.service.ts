import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  HttpException,
} from '@nestjs/common';
import { PUBLIC_BOOK_VERSION_SELECT } from '../../common/selects/public-book.select';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateBookVersionDto } from './dto/create-book-version.dto';
import { UpdateBookVersionDto } from './dto/update-book-version.dto';
import { assertRowAsExpected, type ExpectedRow } from '../../shared/dto/expected-row.util';
import {
  VERSION_AUTHOR_EMPTY_MESSAGE,
  VERSION_TITLE_MIN_LENGTH,
  VERSION_TITLE_TOO_SHORT_MESSAGE,
} from '../../shared/constants/validation';
import { BookRightsDashboardDto } from './dto/rights-dashboard.dto';
import { PublicationGateService } from './publication-gate.service';
import { AUTO_TEXT_MARKS_SELECT, unreadAutoTextKinds } from './auto-text-marks';
import {
  autoTextNotReadReason,
  isVersionContentFieldFilled,
  VERSION_CONTENT_FIELDS,
  type VersionContentField,
} from './publication-gate.constants';
import { RightsContentHashService } from '../rights-intake/rights-content-hash.service';
import { RightsClearanceLockService } from '../rights-intake/rights-clearance-lock.service';
import { TerritoryRegionAggregationService } from '../rights-intake/territory-region-aggregation.service';
import { RightsProfileService } from '../rights-intake/rights-profile.service';
import type { RightsProfileDetailDto } from '../rights-intake/dto/rights-profile-response.dto';
import type { RightsIntakeResponseDto } from '../rights-intake/dto/rights-intake-response.dto';
import type { RightsReviewApprovalDto } from '../rights-intake/dto/rights-review-approval.dto';
import { mapRightsReviewApproval } from '../rights-intake/rights-review-approval.mapper';
import type { BookRightsDashboardReviewDto } from './dto/rights-dashboard-review.dto';
import { mapDashboardReview } from './rights-dashboard-review.mapper';
import { Language, BookType, Prisma, AdminAuditAction, AdminAuditTargetType } from '@prisma/client';
import { ContributorRole } from '../persons/person-interface';
import { CreateBookVersionContributorDto } from './dto/create-version-contributor.dto';
import { UpdateBookVersionContributorDto } from './dto/update-version-contributor.dto';
import { ReorderBookVersionContributorsDto } from './dto/reorder-version-contributors.dto';
import { randomUUID } from 'crypto';
import { GeoBlockRuleService } from '../geo-block/geo-block-rule.service';
import { jsonField, toJsonInput } from '../../shared/prisma/json-field.util';
import { GeoBlockScope, GeoCountrySourceStatus } from '../geo-block/dto/geo-block.dto';
import { GeoIpCountryService } from '../geo-block/geo-ip-country.service';
import { RightsLicenseCoverageService } from '../rights-licenses/rights-license-coverage.service';
import { RightsLicenseStatus } from '../rights-licenses/rights-license-interface';
import { AdminAuditService } from '../../shared/admin-audit/admin-audit.service';
import {
  CLEAR_LICENSE_SNAPSHOT,
  licenseSnapshotPayload,
  licenseSnapshotChanged,
  lockLicenseSnapshot,
} from '../../shared/rights-license-snapshot/rights-license-snapshot';
import { RightsClaimsService } from '../rights-claims/rights-claims.service';
import { RightsRecheckService } from '../rights-recheck/rights-recheck.service';
import { RightsLawyerReviewService } from '../rights-lawyer/rights-lawyer-review.service';
import type { VersionLawyerReviewDto } from '../rights-lawyer/dto/version-lawyer-review-response.dto';
import { TaxonomyIndexabilityService } from '../seo/indexability/taxonomy-indexability.service';
import { SlugRedirectService } from '../slug-redirect/slug-redirect.service';
import { AuthorService } from '../author/author.service';
import { deleteSeoIfUnreferenced } from '../../shared/seo/seo-orphan.util';
import {
  BOOK_LANGUAGE_TX_OPTIONS,
  lockBookLanguages,
  unfinishedRunLanguages,
} from './book-language-lock';
import { assertChangedSlugFormat, assertChangedSlugLength } from '../../shared/validators/slug';
import {
  BOOK_SLUG_TAKEN_BY_OTHER_BOOK_MESSAGE,
  findVersionSlugConflict,
  lockBookSlugs,
} from '../../shared/slug/book-slug-conflict';
import { uniqueViolationFields, violationModelName } from '../../shared/prisma/prisma-error.util';
import { approvedTargetLanguages } from './intake-target-languages';
import {
  CREATE_FROM_RUN_REJECTIONS,
  CreateFromRun,
  CreateFromRunRejectedError,
} from './create-from-run';
import { stampWorldFirstPublished } from '../book-world/world-public';
import { SeoUsageService } from '../seo-core/seo-usage.service';

interface BookWithRights {
  id: string;
  rightsIntakeId: string | null;
  currentRightsProfileId: string | null;
  approvedRightsReviewId: string | null;
}

interface RightsIntakeWithLanguages {
  id: string;
  /** `RightsIntake.targetLanguages` is a JSON column: the shape has to be checked, not assumed. */
  targetLanguages: unknown;
}

/**
 * Форма, которой отвечают `publish` и `unpublish`: строка версии вместе с блоком SEO.
 * Названа один раз, потому что на ней стоит сверка схемы ответа: разойдись две копии
 * `include`, сторож сверил бы маршрут с формой, которой метод уже не отдаёт
 * (`LEGACY-016`, 14.09.2026).
 */
type BookVersionWithSeo = Prisma.BookVersionGetPayload<{ include: { seo: true } }>;

/**
 * `remove()` (`LEGACY-395`) каскадом сносит главы, аудио-главы и статистику
 * чтения версии — тот же явный дедлайн, что у `TAG_TX_OPTIONS`
 * и `CATEGORY_TREE_TX_OPTIONS`, и по той же причине (`L-020`): дефолт Prisma
 * (5000/2000 мс) не гарантирован на версии с большой историей.
 */
export const BOOK_VERSION_REMOVE_TX_OPTIONS = { timeout: 30_000, maxWait: 10_000 } as const;

/**
 * 🔴 `LEGACY-320`, тема владельца 3 (решение владельца 27.09.2026, пачка `T55c`): язык существующей
 * версии не меняется — другой язык это другая версия книги. Редирект слага живёт в одном языке
 * (`SlugRedirect` без языка назначения), и смена языка оставляла старый адрес 404 либо писала 308
 * на несуществующий адрес. Админка поле языка у существующей версии и так отключает — запрет
 * на API закрывает прямой вызов. Тот же приём, что у страницы (`PagesService`, `T55b`).
 */
const BOOK_VERSION_LANGUAGE_IMMUTABLE_MESSAGE =
  'Book version language cannot be changed after creation; create a new version instead';

/** Один текст на своё и базовое «язык занят» (`@@unique([bookId, language])`). */
const BOOK_VERSION_LANGUAGE_TAKEN_MESSAGE =
  'Version for this language already exists for this book';

/**
 * На язык идёт перевод (незавершённый запуск, Р23): свой текст, а не «версия уже есть» - версии ещё
 * нет, она появится в конце запуска (решение арбитра `F05 | F05-4b`).
 */
const BOOK_VERSION_TRANSLATION_IN_PROGRESS_MESSAGE = 'Translation to this language is in progress';

/** Один текст на «слаг занят» (`@@unique([language, slug])`) в `create` и в `update`. */
const BOOK_VERSION_SLUG_TAKEN_MESSAGE = 'Slug is already used by another version in this language';

/** `P2002` версии, индекс которого не разобрался: причину не угадываем (решение арбитра 28.09.2026). */
const BOOK_VERSION_CONFLICT_MESSAGE =
  'Version conflicts with an existing version (language or slug)';

/** Поля нарушенного уникального индекса версии; `null` - не P2002 версии. */
function bookVersionUniqueFields(e: unknown): string[] | null {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError) || e.code !== 'P2002') return null;
  const model = violationModelName(e);
  if (model !== undefined && model !== 'BookVersion') return null;
  return uniqueViolationFields(e);
}

/** Гонка по уникальному индексу языка книги (`@@unique([bookId, language])`). */
function isLanguageTakenViolation(e: unknown): boolean {
  return bookVersionUniqueFields(e)?.includes('bookId') ?? false;
}

/**
 * `P2002` записи версии — в 400 по индексу, на котором упал (`LEGACY-400`, пачка `T61`). До пачки `create`
 * и запасная ветка `update` отвечали «язык занят» и на занятый слаг. В обоих индексах есть `language`,
 * поэтому различает их второе поле: `slug` или `bookId`. Поля не разобрались или не из этих индексов —
 * общий текст: по пустым полям гонку по языку и занятый слаг не различить (в `create` дубль языка
 * проверяется под замком языка, `P2002` по языку там — запасной путь). `P2002` чужой таблицы в той же транзакции (журнал, история слагов) дублем версии
 * не называется — уходит как есть, как у страниц (`pageWriteError`).
 */
function bookVersionUniqueViolation(e: unknown): unknown {
  const fields = bookVersionUniqueFields(e);
  if (fields === null) return e;
  if (fields.includes('slug')) return new BadRequestException(BOOK_VERSION_SLUG_TAKEN_MESSAGE);
  if (fields.includes('bookId'))
    return new BadRequestException(BOOK_VERSION_LANGUAGE_TAKEN_MESSAGE);
  // Поля пусты или не из двух индексов (имя ограничения строкой, `seoId`) — свой отказ версии, но причину не угадываем.
  return new BadRequestException(BOOK_VERSION_CONFLICT_MESSAGE);
}

/**
 * Границы транзакций публикации и снятия с публикации (`L-020`). Константа **одна
 * на оба пути**, а не копия у каждого: они берут один и тот же `FOR UPDATE` по строке
 * версии и ждут друг друга на нём. Разъехавшись, бюджеты сделали бы дедлайн зависящим
 * от того, кто пришёл к замку первым, — проигравший отдал бы `P2028` и 500 вместо
 * ответа. Комментарий «значения те же, что у соседа» такой связи не держит (`LEGACY-310`),
 * поэтому её держит имя.
 *
 * Дефолт Prisma (5000/2000 мс) рассчитан на пару операторов, а здесь их до пяти: замок
 * строки, запись статуса со снимком лицензий, `finalizeBaselineOnPublish` (своё чтение
 * версии со всеми главами, запись слепка и событие закрытия окна) и строка журнала.
 * На книге в несколько сотен глав дефолт отдаёт `P2028` и 500 **после** того,
 * как гейт публикацию уже пропустил.
 */
const BOOK_VERSION_VISIBILITY_TX_OPTIONS = { timeout: 30_000, maxWait: 10_000 } as const;

@Injectable()
export class BookVersionService {
  private readonly logger = new Logger(BookVersionService.name);

  constructor(
    private prisma: PrismaService,
    private publicationGateService: PublicationGateService,
    private rightsContentHashService: RightsContentHashService,
    private geoBlockRuleService: GeoBlockRuleService,
    private licenseCoverageService: RightsLicenseCoverageService,
    private rightsClaimsService: RightsClaimsService,
    // Phase 18: placed before the optional parameter — TypeScript forbids a required
    // parameter after an optional one, so it cannot literally be last.
    private rightsRecheckService: RightsRecheckService,
    // Phase 19: same reason — must sit before the optional parameter.
    private rightsLawyerReviewService: RightsLawyerReviewService,
    // WP-1.2а: the dashboard reports whether Phase 12 still has a country source at all.
    private geoIpCountryService: GeoIpCountryService,
    // Обязателен намеренно, хотя и приходится ставить перед необязательными:
    // необязательная зависимость здесь означала бы «история слагов иногда не
    // пишется», а отсутствие записи неотличимо от её ненадобности (LEGACY-062).
    private slugRedirects: SlugRedirectService,
    // Обязателен по той же причине, что и история слагов: необязательный писатель
    // журнала означал бы «событие иногда не пишется», а отсутствие строки в журнале
    // неотличимо от того, что действия не было (`LEGACY-015`).
    private adminAudit: AdminAuditService,
    // LEGACY-368: без замка группы параллельные правки версий одного клиренса ловят 40P01.
    private clearanceLock: RightsClearanceLockService,
    // LEGACY-006: вывод `authorId` из имени живёт в домене автора, потому что писателей
    // версий двое, и второй (`RightsBookCreationService`) не может видеть приватный метод
    // этого сервиса — `BookVersionModule` сам импортирует `RightsIntakeModule`.
    private authorService: AuthorService,
    // LEGACY-412: дашборд зовёт ту же проекцию профиля, что и ручка профиля
    // (`RightsProfileService.getById` → `mapToDetail`), а не собирает её заново сырой
    // выборкой Prisma — два независимых пути молча расходились составом полей.
    private rightsProfileService: RightsProfileService,
    // F09-5 (решение `F09 | F09-5 круг 1` S9): отметка покрытия ключей `main_description` после
    // сохранения описания. Обязателен по той же причине, что журнал и история слагов: необязательный
    // означал бы «отметка иногда не пересчитывается» молча.
    private seoUsage: SeoUsageService,
    private regionAggregationService?: TerritoryRegionAggregationService,
    // Optional so existing direct instantiations in unit tests keep working; a
    // missing counter only means the taxonomy state is refreshed by the admin
    // recompute endpoint instead of immediately.
    private taxonomyIndexabilityService?: TaxonomyIndexabilityService,
  ) {}

  async list(
    bookId: string,
    filters: { language?: Language; type?: BookType; isFree?: boolean },
    acceptLanguageHeader?: string,
  ) {
    const where: Prisma.BookVersionWhereInput = {
      bookId,
      ...(filters.language ? { language: filters.language } : {}),
      ...(filters.type ? { type: filters.type } : {}),
      ...(filters.isFree !== undefined ? { isFree: filters.isFree } : {}),
      status: 'published',
    };
    // If no explicit language filter is provided, apply Accept-Language fallback to prefer one language
    if (!filters.language && acceptLanguageHeader) {
      const all = await this.prisma.bookVersion.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        select: {
          ...PUBLIC_BOOK_VERSION_SELECT,
          seo: { select: { metaTitle: true, metaDescription: true } },
        },
      });
      const available = Array.from(new Set(all.map((v) => v.language)));
      const { resolveRequestedLanguage } = await import('../../shared/language/language.util');
      const preferred = resolveRequestedLanguage({
        acceptLanguage: acceptLanguageHeader,
        available,
      });
      return preferred ? all.filter((v) => v.language === preferred) : all;
    }
    return this.prisma.bookVersion.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      select: {
        ...PUBLIC_BOOK_VERSION_SELECT,
        seo: { select: { metaTitle: true, metaDescription: true } },
      },
    });
  }

  /**
   * Новая версия книги. `fromRun` - создание черновика запуском перевода (`F05-6`, 6b): те же
   * предусловия, но свой запуск язык не держит, `authorId` берётся как есть (подбор по имени
   * не зовётся, Р22), ссылка запуска пишется той же транзакцией, а отказ приходит типизированным
   * `CreateFromRunRejectedError` (`VERSION_EXISTS` / `CREATE_REJECTED`), без разбора текста ответа.
   */
  async create(
    bookId: string,
    dto: CreateBookVersionDto,
    overrideLanguage?: Language,
    fromRun?: CreateFromRun,
  ) {
    if (!fromRun) return this.createVersion(bookId, dto, overrideLanguage);
    try {
      return await this.createVersion(bookId, dto, overrideLanguage, fromRun);
    } catch (e: unknown) {
      if (e instanceof CreateFromRunRejectedError) throw e;
      // Свои отказы предусловий - исключения HTTP до 500: запуск отдаёт их текст языку. 409 -
      // конфликт, который проходит сам (перепривязка группы прав посреди замка): ошибкой шага он
      // уходит в повторы исполнителя, а не закрывает язык навсегда (Н8, решение арбитра `F05 | F05-7v`).
      if (e instanceof HttpException && e.getStatus() < 500 && e.getStatus() !== 409) {
        throw new CreateFromRunRejectedError(CREATE_FROM_RUN_REJECTIONS.CREATE_REJECTED, e.message);
      }
      throw e;
    }
  }

  private async createVersion(
    bookId: string,
    dto: CreateBookVersionDto,
    overrideLanguage?: Language,
    fromRun?: CreateFromRun,
  ) {
    const effectiveLanguage = overrideLanguage ?? dto.language;

    // Get book with rights intake to check clearance
    const book = (await this.prisma.book.findUnique({
      where: { id: bookId },
      select: {
        id: true,
        rightsIntakeId: true,
        currentRightsProfileId: true,
        approvedRightsReviewId: true,
      },
    })) as unknown as BookWithRights | null;

    if (!book) {
      throw new NotFoundException(`Book with ID ${bookId} not found`);
    }

    // Check if book has rights clearance
    if (!book.rightsIntakeId) {
      throw new BadRequestException(
        'Cannot create version for a book without approved rights clearance',
      );
    }

    // Get rights intake to check target languages
    const rightsIntake = (await this.prisma.rightsIntake.findUnique({
      where: { id: book.rightsIntakeId },
      select: {
        id: true,
        targetLanguages: true,
      },
    })) as unknown as RightsIntakeWithLanguages | null;

    // WP-10.9 (R2-03): the check used to read `rightsIntake?.targetLanguages && !includes(...)`,
    // so a missing intake row or a JSON `null` in the column made the condition false and cleared
    // every language. An integrity check must fail closed: no readable list of cleared languages
    // means no version.
    if (!rightsIntake) {
      throw new BadRequestException(
        'Cannot create version: the rights intake of this book was not found',
      );
    }

    const targetLanguages = approvedTargetLanguages(rightsIntake.targetLanguages);
    if (!targetLanguages) {
      throw new BadRequestException(
        'Cannot create version: the rights intake of this book has no approved target languages',
      );
    }

    // Check if language is in approved target languages
    if (!targetLanguages.includes(effectiveLanguage)) {
      throw new BadRequestException(
        `Language ${effectiveLanguage} is not in approved target languages for this book`,
      );
    }

    // Аннотация обязательна: `let` без типа и без инициализатора — «развивающийся
    // any», и всё, что читается из него ниже (`rightsProfileId`, `id`,
    // `approvedRightsReviewId`), проверку типов не проходит вовсе. Пока файл был
    // выведен из-под unsafe-правил ESLint, этого не было видно (`LEGACY-038`).
    let version: BookVersionWithSeo;
    try {
      version = await this.prisma.$transaction(async (tx) => {
        // Замок языка - первым оператором: дубль языка и идущий перевод проверяются под ним,
        // встречный старт запуска на тот же язык ждёт коммита (Р6, `F05-4b`).
        await lockBookLanguages(tx, bookId, [effectiveLanguage]);
        const existing = await tx.bookVersion.findFirst({
          where: { bookId, language: effectiveLanguage },
          select: { id: true },
        });
        if (existing) {
          if (fromRun) {
            throw new CreateFromRunRejectedError(
              CREATE_FROM_RUN_REJECTIONS.VERSION_EXISTS,
              BOOK_VERSION_LANGUAGE_TAKEN_MESSAGE,
            );
          }
          throw new BadRequestException(BOOK_VERSION_LANGUAGE_TAKEN_MESSAGE);
        }
        if (
          (await unfinishedRunLanguages(tx, bookId, [effectiveLanguage], fromRun?.runId)).length > 0
        ) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            message: BOOK_VERSION_TRANSLATION_IN_PROGRESS_MESSAGE,
            code: 'TRANSLATION_IN_PROGRESS',
          });
        }

        let seoId: number | undefined;
        if (dto.seoMetaTitle || dto.seoMetaDescription) {
          const seo = await tx.seo.create({
            data: {
              metaTitle: dto.seoMetaTitle,
              metaDescription: dto.seoMetaDescription,
            },
          });
          seoId = seo.id;
        }

        // Search for any existing sibling version of this book to copy tags/categories from

        const siblingVersion = await tx.bookVersion.findFirst({
          where: { bookId },
          orderBy: { createdAt: 'asc' },
        });

        const effectivePrimaryCategoryId =
          dto.primaryCategoryId || siblingVersion?.primaryCategoryId || undefined;

        // Copy rights snapshot from sibling version or book's current profile
        const rightsProfileId = siblingVersion?.rightsProfileId || book.currentRightsProfileId;
        const approvedRightsReviewId =
          siblingVersion?.approvedRightsReviewId || book.approvedRightsReviewId;
        const rightsStatus = siblingVersion?.rightsStatus;
        const rightsAllowedCountryCodes = siblingVersion?.rightsAllowedCountryCodes;
        const rightsBlockedCountryCodes = siblingVersion?.rightsBlockedCountryCodes;
        const rightsLicenseRequiredCountryCodes = siblingVersion?.rightsLicenseRequiredCountryCodes;
        const rightsPendingCountryCodes = siblingVersion?.rightsPendingCountryCodes;
        const rightsRequiredActions = siblingVersion?.rightsRequiredActions;

        // WP-10.9 (R1-03): the obligation to geo-block is a property of the clearance and is
        // inherited; the confirmation that it was configured is a property of this version's own
        // rules, and a version that has just been created has none. Copying it made the version
        // claim a configuration it does not have and softened gate block 6.13 to a warning.
        const rightsGeoBlockRequired = siblingVersion?.rightsGeoBlockRequired ?? false;
        const rightsGeoBlockConfigured = false;
        const rightsGeoBlockConfiguredAt = null;
        // The notes are written by `verifyRulesForVersion` together with the confirmation, so they
        // belong to it: keeping them would leave "rules checked" text on an unverified version.
        const rightsGeoBlockNotesRu = null;

        await this.assertVersionSlugFree(tx, dto.slug, effectiveLanguage, { bookId });

        const newVersion = await tx.bookVersion.create({
          data: {
            bookId,
            language: effectiveLanguage,
            title: dto.title,
            author: dto.author,
            // Колонки в схеме обязательные, а поля DTO — уже нет: незаполненный черновик
            // хранится пустой строкой, а не падает на записи.
            description: dto.description ?? '',
            coverImageUrl: dto.coverImageUrl ?? '',
            type: dto.type,
            isFree: dto.isFree,
            referralUrl: dto.referralUrl,
            seoId,
            status: 'draft',
            slug: dto.slug,
            primaryCategoryId: effectivePrimaryCategoryId,
            firstPublishedYear: dto.firstPublishedYear,
            editionPublishedYear: dto.editionPublishedYear,
            originalLanguage: dto.originalLanguage,
            copyrightStatus: dto.copyrightStatus,
            authorPageUrl: dto.authorPageUrl,
            // Запуск перевода копирует автора исходника, а не подбирает его по переведённому
            // имени: `null` исходника остаётся `null` (Р16, Р22).
            authorId: fromRun
              ? (dto.authorId ?? null)
              : await this.authorService.resolveAuthorIdByName(
                  tx,
                  effectiveLanguage,
                  dto.author,
                  dto.authorId,
                ),
            characters: toJsonInput(dto.characters),
            quotes: toJsonInput(dto.quotes),
            faq: toJsonInput(dto.faq),
            themes: toJsonInput(dto.themes),
            originalTitle: dto.originalTitle,
            alternativeTitles: toJsonInput(dto.alternativeTitles),
            shortDescription: dto.shortDescription,
            summaryShort: dto.summaryShort,
            symbols: toJsonInput(dto.symbols),
            coverAlt: dto.coverAlt,
            // Rights fields from clearance
            rightsProfileId,
            approvedRightsReviewId,
            rightsStatus,
            rightsAllowedCountryCodes: rightsAllowedCountryCodes as Prisma.InputJsonValue,
            rightsBlockedCountryCodes: rightsBlockedCountryCodes as Prisma.InputJsonValue,
            rightsLicenseRequiredCountryCodes:
              rightsLicenseRequiredCountryCodes as Prisma.InputJsonValue,
            rightsPendingCountryCodes: rightsPendingCountryCodes as Prisma.InputJsonValue,
            rightsRequiredActions: rightsRequiredActions as Prisma.InputJsonValue,
            // Phase 7: geo-block fields
            rightsGeoBlockRequired,
            rightsGeoBlockConfigured,
            rightsGeoBlockConfiguredAt,
            rightsGeoBlockNotesRu,
            rightsGeoBlockVerifiedAt: null,
            rightsGeoBlockVerifiedByUserId: null,
          },
          include: { seo: true },
        });

        // Copy categories and tags if sibling version exists
        if (siblingVersion) {
          const siblingCategories = await tx.bookCategory.findMany({
            where: { bookVersionId: siblingVersion.id },
            select: { categoryId: true },
          });
          if (siblingCategories.length > 0) {
            await tx.bookCategory.createMany({
              data: siblingCategories.map((c) => ({
                id: randomUUID(),
                bookVersionId: newVersion.id,
                categoryId: c.categoryId,
              })),
            });
          }
          const siblingTags = await tx.bookTag.findMany({
            where: { bookVersionId: siblingVersion.id },
            select: { tagId: true },
          });
          if (siblingTags.length > 0) {
            await tx.bookTag.createMany({
              data: siblingTags.map((t) => ({
                id: randomUUID(),
                bookVersionId: newVersion.id,
                tagId: t.tagId,
              })),
            });
          }
        }

        await this.rightsContentHashService.initializeVersionBaseline(
          newVersion.id,
          'INITIAL_VERSION_SNAPSHOT',
          null,
          tx,
        );

        await fromRun?.afterCreate(tx, newVersion);

        // Слаг взят — остаточный редирект с него в других языках снимается (`LEGACY-437`).
        // Последним в транзакции: под ним общий замок книжных редиректов, после которого запирать
        // можно только строки `SlugRedirect` (решение арбитра `T221 | LEGACY-488`) — иначе вставка
        // версии (FK на `Book`) встаёт в цикл с удалением книги.
        if (dto.slug) await this.slugRedirects.releaseBookSlug(dto.slug, tx);
        return newVersion;
      }, BOOK_LANGUAGE_TX_OPTIONS);
    } catch (e: unknown) {
      // Гонка по уникальному индексу языка в режиме запуска - тот же `VERSION_EXISTS`, что и
      // версия, найденная под замком (Р6); прочие отказы разбирает `create`.
      if (fromRun && isLanguageTakenViolation(e)) {
        throw new CreateFromRunRejectedError(
          CREATE_FROM_RUN_REJECTIONS.VERSION_EXISTS,
          BOOK_VERSION_LANGUAGE_TAKEN_MESSAGE,
        );
      }
      throw bookVersionUniqueViolation(e);
    }

    // Решение владельца 27.09.2026: автоматических перепроверок прав больше нет, остаются только
    // ручные (`RightsRecheckService.createManual`). Новая языковая версия задачу LANGUAGE_ADDED
    // не открывает — перепроверку при необходимости заводит редактор руками.
    return version;
  }

  async getPublic(id: string, countryCode: string | null = null) {
    const version = await this.prisma.bookVersion.findFirst({
      where: { id, status: 'published' },
      select: {
        ...PUBLIC_BOOK_VERSION_SELECT,
        seo: true,
        categories: {
          select: { category: true },
        },
        tags: {
          select: { tag: true },
        },
      },
    });
    if (!version) throw new NotFoundException('BookVersion not found');
    await this.geoBlockRuleService.assertAccess({
      bookVersionId: id,
      countryCode,
      scope: GeoBlockScope.LANGUAGE_EDITION,
    });
    return {
      ...version,
      categories: version.categories.map((c) => c.category),
      tags: version.tags.map((t) => t.tag),
    };
  }

  // Админский доступ — любая версия
  async getAdmin(id: string) {
    const version = await this.prisma.bookVersion.findUnique({
      where: { id },
      include: {
        seo: true,
        book: {
          select: {
            id: true,
            slug: true,
            rightsIntakeId: true,
            currentRightsProfileId: true,
            approvedRightsReviewId: true,
            rightsCreatedAt: true,
          },
        },
        // `include` на связи тянул бы все скаляры самой связи (`LEGACY-005`, мёртвая
        // `isPrimary`); наружу отсюда идёт только `c.category`.
        categories: {
          select: { category: true },
        },
        // `tags` намеренно оставлен на `include`: у `BookTag` мёртвой колонки нет,
        // и правка этой строки была бы попутной (`books/CLAUDE.md`, запрет 10).
        tags: {
          include: { tag: true },
        },
      },
    });
    if (!version) throw new NotFoundException('BookVersion not found');

    // Добавляем bookSlug к результату
    return {
      ...version,
      bookSlug: version.book.slug,
      categories: version.categories.map((c) => c.category),
      tags: version.tags.map((t) => t.tag),
    };
  }

  async getRightsDashboard(versionId: string): Promise<BookRightsDashboardDto> {
    const version = await this.prisma.bookVersion.findUnique({
      where: { id: versionId },
      include: {
        book: {
          select: {
            id: true,
            slug: true,
            rightsIntakeId: true,
            currentRightsProfileId: true,
            approvedRightsReviewId: true,
            rightsCreatedAt: true,
          },
        },
      },
    });
    if (!version) throw new NotFoundException('BookVersion not found');
    const versionRecord = version as unknown as Record<string, unknown>;

    const bookVersions = await this.prisma.bookVersion.findMany({
      where: { bookId: version.bookId },
      select: {
        id: true,
        language: true,
        type: true,
        status: true,
        title: true,
        rightsProfileId: true,
        approvedRightsReviewId: true,
        rightsStatus: true,
        rightsGeoBlockRequired: true,
        rightsGeoBlockConfigured: true,
        rightsRecheckRequired: true,
        rightsStaleDetectedAt: true,
        rightsStaleReasonCode: true,
      },
    });

    const intakeId = version.book.rightsIntakeId;
    let intake: RightsIntakeResponseDto | null = null;
    let approvalHistory: RightsReviewApprovalDto[] = [];
    if (intakeId) {
      // Строка целиком, без связей — ровно то, что отдаёт `GET /admin/rights/intakes/:id`;
      // даты уходят в JSON строками, поэтому форма ответа — `RightsIntakeResponseDto`.
      const foundIntake = await this.prisma.rightsIntake.findUnique({
        where: { id: intakeId },
      });
      intake = (foundIntake as unknown as RightsIntakeResponseDto | null) || null;

      const foundApprovals = await this.prisma.rightsReviewApproval.findMany({
        where: { rightsIntakeId: intakeId },
        include: { decidedByUser: { select: { id: true, name: true, email: true } } },
        orderBy: { createdAt: 'desc' },
      });
      approvalHistory = foundApprovals.map(mapRightsReviewApproval);
    }

    const profileId = version.rightsProfileId || version.book.currentRightsProfileId;
    // Типизированная проекция — все чтения полей профиля в методе идут через неё, имена полей
    // сверяет компилятор; `currentProfile` — она же с подменой покрытия и регионов ниже.
    let profileDetail: RightsProfileDetailDto | null = null;
    let currentProfile: RightsProfileDetailDto | null = null;
    let reviewHistory: BookRightsDashboardReviewDto[] = [];
    let approvedReview: BookRightsDashboardReviewDto | null = null;

    if (profileId) {
      // LEGACY-412: дашборд раньше собирал профиль своей сырой выборкой Prisma мимо
      // `RightsProfileService.mapToDetail` — два независимых пути отдавали разный состав
      // полей, и добавленное в ручку профиля поле сюда само не попадало (так уже вышло
      // с журналом участников, LEGACY-037). Теперь оба пути — одна проекция.
      // `getById` бросает `NotFoundException`, если `profileId` указывает на удалённую
      // строку; дашборд в этом случае просто остаётся без блока профиля, как и раньше.
      try {
        profileDetail = await this.rightsProfileService.getById(profileId);
      } catch (error) {
        if (!(error instanceof NotFoundException)) {
          throw error;
        }
      }
      if (profileDetail) {
        currentProfile = profileDetail;
        const foundReviews = await this.prisma.rightsReview.findMany({
          where: { rightsProfileId: profileId },
          orderBy: { createdAt: 'desc' },
        });
        reviewHistory = foundReviews.map(mapDashboardReview);
        const approvedId = version.approvedRightsReviewId || version.book.approvedRightsReviewId;
        if (approvedId) {
          approvedReview =
            reviewHistory.find((r) => r.id === approvedId) || reviewHistory[0] || null;
        } else {
          approvedReview = reviewHistory[0] || null;
        }
      }
    }

    const publicationGate = await this.publicationGateService.checkVersionCanPublish(versionId);
    const contentHash = await this.rightsContentHashService.checkVersionStaleness(
      versionId,
      'MANUAL_HASH_CHECK',
    );

    const hasClearance = !!intakeId || !!profileId;
    const canPublishCurrentVersion = publicationGate.canPublish;

    const territoryDecisions = (profileDetail?.territoryDecisions ?? []) as unknown as Array<
      Record<string, unknown>
    >;
    const actions = (profileDetail?.actions ?? []) as unknown as Array<Record<string, unknown>>;
    const components = (profileDetail?.components ?? []) as unknown as Array<
      Record<string, unknown>
    >;
    const evidence = (profileDetail?.evidence ?? []) as unknown as Array<Record<string, unknown>>;
    const componentTerritoryAssessments = components.flatMap((component) =>
      Array.isArray(component['territoryAssessments'])
        ? (component['territoryAssessments'] as Array<Record<string, unknown>>)
        : [],
    );

    const blockedCountriesCount = territoryDecisions.filter(
      (t) => t['finalStatus'] === 'BLOCKED' || t['accessPolicy'] === 'BLOCK',
    ).length;
    const licenseRequiredCountriesCount = territoryDecisions.filter(
      (t) => t['finalStatus'] === 'LICENSE_REQUIRED',
    ).length;
    // Статусов ровно два, и третьего быть не может: `finalStatus` - колонка enum
    // `TerritoryRightsStatus` (`schema.prisma`), а «ожидающих» значений в нём только
    // `PENDING_REVIEW` и `NOT_CHECKED`. До 05.09.2026 здесь стояли ещё `UNCERTAIN`
    // и `PENDING` - их в enum нет вовсе, то есть две ветки были мертвы, а фикстура
    // спеки подставляла именно их и выдавала мёртвый код за покрытый (LEGACY-109).
    //
    // ⚠️ `classifyTerritoryDecisions` (`rights-clearance.util.ts`) считает ожидающие
    // страны **шире**: там к этим же двум статусам добавлен `accessPolicy ===
    // 'REVIEW_REQUIRED'`. Это не эталон для дашборда: пара `REVIEW_REQUIRED` +
    // `ALLOWED_AFTER_CHANGES` законна, и сведение счётов записало бы решённую страну
    // в ожидающие. Совпадают только два дизъюнкта, а не определение целиком.
    const pendingCountriesCount = territoryDecisions.filter(
      (t) => t['finalStatus'] === 'PENDING_REVIEW' || t['finalStatus'] === 'NOT_CHECKED',
    ).length;
    const geoBlockRequiredCount = territoryDecisions.filter((t) => t['geoBlockRequired']).length;
    const unresolvedBlockingActionsCount = actions.filter(
      (a) => a['isBlocking'] && a['status'] !== 'COMPLETED' && a['status'] !== 'WAIVED',
    ).length;
    const blockedComponentTerritoryAssessmentsCount = componentTerritoryAssessments.filter(
      (assessment) =>
        assessment['accessPolicy'] === 'BLOCK' || assessment['geoBlockRequired'] === true,
    ).length;
    const reviewRequiredComponentTerritoryAssessmentsCount = componentTerritoryAssessments.filter(
      (assessment) => assessment['accessPolicy'] === 'REVIEW_REQUIRED',
    ).length;
    const componentAssessmentExpiryThreshold = new Date();
    componentAssessmentExpiryThreshold.setDate(componentAssessmentExpiryThreshold.getDate() + 180);
    const now = new Date();
    const expiringComponentTerritoryAssessmentsCount = componentTerritoryAssessments.filter(
      (assessment) => {
        if (!assessment['rightsExpireAt']) return false;
        const rightsExpireAt = new Date(assessment['rightsExpireAt'] as string);
        return rightsExpireAt >= now && rightsExpireAt <= componentAssessmentExpiryThreshold;
      },
    ).length;

    // Решение владельца 27.09.2026: расхождение хеша — запись в журнал, а не устаревание
    // клиренса. Stale — только то, что помечено на самой версии.
    const isStale = !!version.rightsStaleDetectedAt || contentHash.isStale;
    const recheckRequired = version.rightsRecheckRequired || contentHash.recheckRequired;

    // WP-C.4: план публикации берётся из интейка версии — региональная сводка отдаёт долю
    // и по справочнику региона, и по целевым странам.
    const intakeTargetCountryCodes = Array.isArray(intake?.['targetCountryCodes'])
      ? (intake['targetCountryCodes'] as unknown[]).filter(
          (countryCode): countryCode is string => typeof countryCode === 'string',
        )
      : [];

    // Сводка регионов на дашборде считается по целевым странам интейка книги — того же `intake`,
    // что отдаётся в этом ответе; проекция профиля берёт интейк профиля, и при снимке профиля
    // из другого интейка доли NOT_TARGETED разошлись бы. Как и покрытие, подменяется в профиле.
    const regionalTerritorySummary =
      this.regionAggregationService?.aggregateTerritoryDecisions(
        territoryDecisions,
        intakeTargetCountryCodes,
      ) ||
      profileDetail?.regionalTerritorySummary ||
      [];

    // LEGACY-412: счётчики участников уже посчитаны проекцией профиля — второе правило
    // подсчёта рядом с ней разошлось бы с `currentProfile` в одном ответе.
    const contributorsCount = profileDetail?.contributorsCount ?? 0;
    const authorsCount = profileDetail?.authorsCount ?? 0;
    const translatorsCount = profileDetail?.translatorsCount ?? 0;
    const narratorsCount = profileDetail?.narratorsCount ?? 0;
    const contributorsWithoutPersonCount = profileDetail?.contributorsWithoutPersonCount ?? 0;

    // Phase 15: licenses reachable from the profile plus the version's own coverage
    const profileLicenses = profileId
      ? await this.licenseCoverageService.loadLicensesForProfile(profileId)
      : [];
    const licenseCoverage = await this.licenseCoverageService.evaluateVersionCoverage(versionId);
    const licenseCheckedAt = new Date();
    const licenseSummaries = profileLicenses.map((license) => ({
      id: license.id,
      title: license.title,
      licensor: license.licensor,
      licenseType: license.licenseType,
      status: license.status,
      effectiveStatus: this.licenseCoverageService.effectiveStatus(license, licenseCheckedAt),
      territoryScope: license.territoryScope,
      expiresAt: license.expiresAt ? license.expiresAt.toISOString() : null,
      isPerpetual: license.isPerpetual,
      attributionRequired: license.attributionRequired,
    }));

    const activeLicensesCount = licenseSummaries.filter(
      (l) => l.effectiveStatus === RightsLicenseStatus.ACTIVE,
    ).length;
    const expiredLicensesCount = licenseSummaries.filter(
      (l) => l.effectiveStatus === RightsLicenseStatus.EXPIRED,
    ).length;
    const revokedLicensesCount = licenseSummaries.filter(
      (l) => l.effectiveStatus === RightsLicenseStatus.REVOKED,
    ).length;
    const expiringSoonLicensesCount = profileLicenses.filter((license) => {
      if (license.isPerpetual || !license.expiresAt) return false;
      if (!this.licenseCoverageService.isActiveAt(license, licenseCheckedAt)) return false;
      const daysLeft =
        (license.expiresAt.getTime() - licenseCheckedAt.getTime()) / (24 * 60 * 60 * 1000);
      return daysLeft >= 0 && daysLeft <= 90;
    }).length;
    const attributionRequiredLicensesCount = licenseSummaries.filter(
      (l) => l.attributionRequired,
    ).length;

    // Phase 16: claims filed against this version or against the whole book. The list is one
    // page for display; the counters are computed in the database over every claim (LEGACY-377).
    const [{ items: claims }, claimsSummary] = await Promise.all([
      this.rightsClaimsService.listForVersion(versionId, { page: 1, limit: 50 }),
      this.rightsClaimsService.summarizeForVersion({ id: version.id, bookId: version.bookId }),
    ]);

    // Phase 18: recheck tasks and schedule of this version and its rights profile.
    // Phase 8's `isStale` / `recheckRequired` above stay untouched — they describe content hash.
    const versionRecheck = await this.rightsRecheckService.getVersionRecheck(versionId);

    // Phase 19: legal review state. Wrapped in try/catch like the claims and recheck blocks —
    // a failure of the legal section must not take down the whole dashboard.
    let versionLawyerReview: VersionLawyerReviewDto | null = null;
    try {
      versionLawyerReview = await this.rightsLawyerReviewService.getVersionLawyerReview(versionId);
    } catch {
      versionLawyerReview = null;
    }

    if (currentProfile) {
      // Покрытие на дашборде — по версии, а не по профилю; счётчики стран подменяются вместе
      // с ним, иначе в одном объекте `licenseCoverage` и три счётчика описывали бы разное.
      // `licenses` не подменяется: проекция отдаёт полную `RightsLicenseSummaryDto` по тем же
      // привязкам, а узкая дашбордная форма роняла `LicensesPanel` (нет `languageCodes`).
      currentProfile = {
        ...currentProfile,
        regionalTerritorySummary,
        licenseCoverage,
        licenseRequiredCountriesCount: licenseCoverage.requiredCountryCodes.length,
        licenseCoveredCountriesCount: licenseCoverage.coveredCountryCodes.length,
        licenseUncoveredCountriesCount: licenseCoverage.uncoveredCountryCodes.length,
      };
    }

    const regionCount = regionalTerritorySummary.length;
    const blockedRegionCount = regionalTerritorySummary.filter(
      (r) => r.status === 'BLOCKED',
    ).length;
    const licenseRequiredRegionCount = regionalTerritorySummary.filter(
      (r) => r.status === 'LICENSE_REQUIRED',
    ).length;
    const pendingReviewRegionCount = regionalTerritorySummary.filter(
      (r) => r.status === 'PENDING_REVIEW',
    ).length;
    const mixedRegionCount = regionalTerritorySummary.filter((r) => r.status === 'MIXED').length;
    const notTargetedRegionCount = regionalTerritorySummary.filter(
      (r) => r.status === 'NOT_TARGETED',
    ).length;

    // WP-1.2а. A version whose market restrictions are mandatory is only actually restricted while
    // the upstream proxy keeps sending a country. NO_DATA is left silent on purpose: right after a
    // restart there is nothing to judge by, and a warning that fires on every deploy stops being read.
    const geoCountrySource = this.geoIpCountryService?.getSourceHealth() ?? null;
    const geoCountrySourceWarning =
      version.rightsGeoBlockRequired &&
      (geoCountrySource?.status === GeoCountrySourceStatus.DEGRADED ||
        geoCountrySource?.status === GeoCountrySourceStatus.UNAVAILABLE);

    return {
      book: {
        id: version.book.id,
        slug: version.book.slug,
        rightsIntakeId: version.book.rightsIntakeId,
        currentRightsProfileId: version.book.currentRightsProfileId,
        approvedRightsReviewId: version.book.approvedRightsReviewId,
        rightsCreatedAt: version.book.rightsCreatedAt
          ? version.book.rightsCreatedAt.toISOString()
          : null,
      },
      currentVersion: {
        id: version.id,
        language: version.language,
        type: version.type,
        status: version.status,
        rightsProfileId: version.rightsProfileId,
        approvedRightsReviewId: version.approvedRightsReviewId,
        rightsStatus: version.rightsStatus,
        rightsGeoBlockRequired: version.rightsGeoBlockRequired,
        rightsGeoBlockConfigured: version.rightsGeoBlockConfigured,
        rightsGeoBlockConfiguredAt: version.rightsGeoBlockConfiguredAt
          ? version.rightsGeoBlockConfiguredAt.toISOString()
          : null,
        rightsGeoBlockNotesRu: version.rightsGeoBlockNotesRu,
        rightsGeoBlockVerifiedAt: versionRecord['rightsGeoBlockVerifiedAt']
          ? (versionRecord['rightsGeoBlockVerifiedAt'] as Date).toISOString()
          : null,
        rightsGeoBlockVerifiedByUserId:
          (versionRecord['rightsGeoBlockVerifiedByUserId'] as string | null) ?? null,
        rightsGeoBlockLastGeneratedAt: versionRecord['rightsGeoBlockLastGeneratedAt']
          ? (versionRecord['rightsGeoBlockLastGeneratedAt'] as Date).toISOString()
          : null,
        rightsContentHash: version.rightsContentHash,
        rightsContentHashAlgorithmVersion: version.rightsContentHashAlgorithmVersion,
        rightsContentHashCalculatedAt: version.rightsContentHashCalculatedAt
          ? version.rightsContentHashCalculatedAt.toISOString()
          : null,
        rightsRecheckRequired: version.rightsRecheckRequired,
        rightsStaleDetectedAt: version.rightsStaleDetectedAt
          ? version.rightsStaleDetectedAt.toISOString()
          : null,
        rightsStaleReasonCode: version.rightsStaleReasonCode,
        rightsStaleReasonRu: version.rightsStaleReasonRu,
        rightsLicenseCoverageStatus:
          (versionRecord['rightsLicenseCoverageStatus'] as string | null) ?? null,
        rightsLicenseCheckedAt: versionRecord['rightsLicenseCheckedAt']
          ? (versionRecord['rightsLicenseCheckedAt'] as Date).toISOString()
          : null,
        rightsLicenseIds: Array.isArray(versionRecord['rightsLicenseIds'])
          ? (versionRecord['rightsLicenseIds'] as string[])
          : null,
        rightsClaimBlockActive: versionRecord['rightsClaimBlockActive'] === true,
        rightsClaimBlockAppliedAt: versionRecord['rightsClaimBlockAppliedAt']
          ? (versionRecord['rightsClaimBlockAppliedAt'] as Date).toISOString()
          : null,
      },
      claims,
      versions: bookVersions.map((v) => ({
        id: v.id,
        language: v.language,
        type: v.type,
        status: v.status,
        title: v.title,
        rightsProfileId: v.rightsProfileId,
        approvedRightsReviewId: v.approvedRightsReviewId,
        rightsStatus: v.rightsStatus,
        rightsGeoBlockRequired: v.rightsGeoBlockRequired,
        rightsGeoBlockConfigured: v.rightsGeoBlockConfigured,
        rightsRecheckRequired: v.rightsRecheckRequired,
        rightsStaleDetectedAt: v.rightsStaleDetectedAt
          ? v.rightsStaleDetectedAt.toISOString()
          : null,
        rightsStaleReasonCode: v.rightsStaleReasonCode,
      })),
      intake,
      currentProfile,
      approvedReview,
      reviewHistory,
      approvalHistory,
      publicationGate,
      contentHash,
      recheckTasks: versionRecheck.tasks,
      recheckSchedule: versionRecheck.schedule,
      lawyerReviews: versionLawyerReview?.reviews ?? [],
      pendingLawyerConditions: versionLawyerReview?.pendingConditions ?? [],
      geoCountrySource,
      summary: {
        hasClearance,
        canPublishCurrentVersion,
        publicationGate: canPublishCurrentVersion ? 'ALLOW' : 'BLOCK',
        overallStatus: profileDetail?.overallStatus || null,
        confidence: profileDetail?.confidence || null,
        blockedCountriesCount,
        licenseRequiredCountriesCount,
        pendingCountriesCount,
        geoBlockRequiredCount,
        unresolvedBlockingActionsCount,
        evidenceCount: evidence.length,
        componentsCount: components.length,
        componentTerritoryAssessmentsCount: componentTerritoryAssessments.length,
        blockedComponentTerritoryAssessmentsCount,
        reviewRequiredComponentTerritoryAssessmentsCount,
        expiringComponentTerritoryAssessmentsCount,
        reviewsCount: reviewHistory.length,
        isStale,
        recheckRequired,
        contributorsCount,
        authorsCount,
        translatorsCount,
        narratorsCount,
        contributorsWithoutPersonCount,
        regionCount,
        blockedRegionCount,
        licenseRequiredRegionCount,
        pendingReviewRegionCount,
        mixedRegionCount,
        notTargetedRegionCount,
        licensesCount: licenseSummaries.length,
        activeLicensesCount,
        expiredLicensesCount,
        revokedLicensesCount,
        expiringSoonLicensesCount,
        attributionRequiredLicensesCount,
        licenseCoverageStatus: licenseCoverage.status,
        licenseCoveredCountriesCount: licenseCoverage.coveredCountryCodes.length,
        licenseUncoveredCountriesCount: licenseCoverage.uncoveredCountryCodes.length,
        ...claimsSummary,
        openRecheckTasksCount: versionRecheck.openTasksCount,
        overdueRecheckTasksCount: versionRecheck.overdueTasksCount,
        blockingRecheckTasksCount: versionRecheck.blockingTasksCount,
        nextRecheckDueAt: versionRecheck.nextRecheckDueAt,
        lastRecheckScanAt: versionRecheck.schedule?.lastRecheckScanAt ?? null,
        recheckPolicy: versionRecheck.schedule?.recheckPolicy ?? null,
        riskLevel: versionLawyerReview?.riskLevel ?? null,
        lawyerReviewRequired: versionLawyerReview?.lawyerReviewRequired ?? false,
        lawyerApproved: versionLawyerReview?.lawyerApproved ?? false,
        lawyerApprovedAt: versionLawyerReview?.lawyerApprovedAt ?? null,
        lawyerApprovedLawyerName: versionLawyerReview?.lawyerApprovedLawyerName ?? null,
        lawyerOpinionValidUntil: versionLawyerReview?.lawyerOpinionValidUntil ?? null,
        openLawyerReviewsCount: versionLawyerReview?.openReviewsCount ?? 0,
        pendingLawyerConditionsCount: versionLawyerReview?.pendingConditionsCount ?? 0,
        lawyerReviewsCount: versionLawyerReview?.reviews.length ?? 0,
        geoCountrySourceWarning,
      },
    };
  }

  /**
   * Слаг версии не должен перехватить публичный адрес другой книги (`findVersionSlugConflict`).
   * Своя книга берётся только с сервера: маршрут при создании, строка версии при правке — не из
   * тела запроса. Конфликт внутри языка ловит и `@@unique([language, slug])`; здесь он приходит
   * раньше, но тем же текстом, что и отказ индекса.
   */
  private async assertVersionSlugFree(
    tx: Prisma.TransactionClient,
    slug: string | undefined,
    language: Language,
    owner: { versionId?: string; bookId: string },
    previousSlug?: string | null,
  ): Promise<void> {
    if (!slug) return;
    // Межкнижный и межъязыковой конфликт индекс не держит: очередь до коммита — общим замком слага,
    // его же берут писатели `Book.slug` (`LEGACY-437`). Прежний слаг правки запирается тоже:
    // он становится старым адресом (`SlugRedirect.oldSlug`).
    await lockBookSlugs(tx, slug, previousSlug);
    const conflict = await findVersionSlugConflict(tx, slug, language, owner);
    if (!conflict) return;
    throw new BadRequestException(
      conflict.language === language
        ? BOOK_VERSION_SLUG_TAKEN_MESSAGE
        : BOOK_SLUG_TAKEN_BY_OTHER_BOOK_MESSAGE,
    );
  }

  /**
   * Автор и название в правке (`T220`) — только у изменённого значения: края обрезаются, пустой автор
   * и название короче предела — 400. Хранимое значение, отправленное формой назад как есть, не трогается и
   * не отказ (так же, как слаг), — `namesChanged` не видит ложной смены. Обрезка как у `POST` (`@Trim()`):
   * автор с краевыми пробелами иначе не находил бы `resolveAuthorIdByName` и терял привязку.
   */
  private normalizeChangedNames(
    dto: Pick<UpdateBookVersionDto, 'author' | 'title'>,
    current: { author: string; title: string },
  ): void {
    if (dto.author !== undefined && dto.author !== current.author) {
      dto.author = dto.author.trim();
      if (dto.author === '') throw new BadRequestException(VERSION_AUTHOR_EMPTY_MESSAGE);
    }
    if (dto.title !== undefined && dto.title !== current.title) {
      dto.title = dto.title.trim();
      if (dto.title.length < VERSION_TITLE_MIN_LENGTH) {
        throw new BadRequestException(VERSION_TITLE_TOO_SHORT_MESSAGE);
      }
    }
  }

  /**
   * Какие поля содержимого правка **стирает** — то есть заменяет непустое значение пустым.
   *
   * Именно стирание, а не наполненность вообще: версии с пустым описанием в базе есть (блокер
   * `VERSION_CONTENT_INCOMPLETE` появился позже них и на уже опубликованное не смотрит, ADR-008),
   * и требование наполненности от всякого `PATCH` заперло бы у них правку слага и SEO до тех пор,
   * пока редактор не сочинит описание тем же запросом.
   */
  private collectEmptiedContentFields(
    current: { description: string; coverImageUrl: string },
    dto: UpdateBookVersionDto,
  ): VersionContentField[] {
    return VERSION_CONTENT_FIELDS.filter((field) => {
      const incoming = dto[field];
      // Поля нет в правке — оно остаётся прежним, отнимать нечего.
      if (incoming === undefined) return false;
      // Оно и так пустое: правка ничего не отнимает, а чинить карточку не мешаем.
      if (!isVersionContentFieldFilled(current[field])) return false;
      return !isVersionContentFieldFilled(incoming);
    });
  }

  /**
   * `expected.expectedUpdatedAt` (`T265`) - `updatedAt` строки версии, который видела вкладка: сверка
   * под замком строки, до любой записи. Мета `seoMeta*` лежит в другой строке (`Seo`), её сверка -
   * у `PUT versions/:id/seo`: вместе со сверкой поля меты отказ 400, иначе правка меты шла бы без неё.
   */
  async update(id: string, dto: UpdateBookVersionDto, expected: ExpectedRow = {}) {
    if (
      expected.expectedUpdatedAt !== undefined &&
      (dto.seoMetaTitle !== undefined || dto.seoMetaDescription !== undefined)
    ) {
      throw new BadRequestException(
        'expectedUpdatedAt covers the version row only: write seoMetaTitle and seoMetaDescription with PUT /versions/:id/seo',
      );
    }
    const exists = await this.prisma.bookVersion.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!exists) throw new NotFoundException('BookVersion not found');

    if (dto.previewMediaId) {
      const media = await this.prisma.mediaAsset.findUnique({
        where: { id: dto.previewMediaId },
        select: { id: true, contentType: true, isDeleted: true },
      });
      if (!media || media.isDeleted) {
        throw new BadRequestException('previewMediaId references a non-existent MediaAsset');
      }
      if (!media.contentType || !media.contentType.startsWith('audio/')) {
        throw new BadRequestException('previewMediaId must reference an audio MediaAsset');
      }
    }

    // `language` содержательным полем не считается: сменить его нельзя (`T55c`), а тот же язык
    // ничего не пишет — пересчёт свежести прав по нему был бы пустой работой.
    const hasNonSeoFields = Object.keys(dto).some(
      (k) => k !== 'seoMetaTitle' && k !== 'seoMetaDescription' && k !== 'language',
    );

    // Описание сменилось — ставится в транзакции по прочитанной под замком строке, пересчёт идёт
    // после коммита: до него отдельная транзакция пересчёта видела бы прежнее описание.
    let descriptionChanged = false;
    // Название, альтернативные названия или автор сменились — «найден» у всех разделов ядра считается
    // иначе (слова названия маркером не считаются, решение `F09 | F09-5 круг 7`): пересчёт всех.
    let namesChanged = false;
    try {
      const updated = await this.clearanceLock.runInLockedClearance(id, async (tx) => {
        // Одно чтение строки на всю правку, и оно внутри транзакции: снаружи между проверкой
        // и записью успевает пройти `publish`, и правка, отправленная как черновиковая,
        // дописала бы пустое описание уже в живую карточку.
        //
        // 🔴 `LEGACY-320`: замок группы прав берётся не у каждой версии (только при
        // профиле или ревью), поэтому строка запирается отдельно и до чтения — иначе
        // встречная смена слага, закоммиченная между чтением и записью, оставалась без
        // редиректа. `FOR NO KEY UPDATE` — как у книги (решение арбитра 25.09.2026):
        // FK-вставки глав и связей таксономии не ждут правки.
        //
        // `LEGACY-400`, пачка `T80` (решение арбитра 01.10.2026): сила замка от полей SEO не зависит.
        // Замок клиренса (`lockVersionClearance`) уже держит эту строку `FOR NO KEY UPDATE`, поэтому
        // явный `FOR UPDATE` здесь тоже был бы подъёмом посреди транзакции, только более ранним.
        // Postgres поднимает замок до `FOR UPDATE` сам, в UPDATE ниже, и лишь когда меняется
        // уникальная колонка: `slug` (решение арбитра 25.09.2026) или `seoId` при первом создании `Seo`.
        // Правка уже существующего `Seo` оставляет `seoId` прежним, и замок не поднимается.
        // Окно 40P01 со встречной вставкой глав на этом подъёме остаётся, как у смены слага.
        // Это принято, а не закрыто (остаток LEGACY-400).
        await tx.$queryRaw`SELECT id FROM "BookVersion" WHERE id = ${id} FOR NO KEY UPDATE`;
        const current = await tx.bookVersion.findUnique({
          where: { id },
          select: {
            bookId: true,
            language: true,
            author: true,
            slug: true,
            status: true,
            seoId: true,
            description: true,
            coverImageUrl: true,
            title: true,
            alternativeTitles: true,
            updatedAt: true,
          },
        });
        if (!current) throw new NotFoundException('BookVersion not found');
        assertRowAsExpected(current, expected, 'The version was changed by another editor');

        // `null` с 07.10.2026 отбивает DTO (`LEGACY-437`); здесь он, как и отсутствующее поле, значит
        // «не прислано» — на случай вызова мимо DTO. Тот же язык — не смена. В запись `language` не идёт
        // вовсе (отсекается ниже вместе с полями SEO).
        if (dto.language != null && dto.language !== current.language) {
          throw new BadRequestException(BOOK_VERSION_LANGUAGE_IMMUTABLE_MESSAGE);
        }

        // Предел длины — только у изменённого слага: DTO текущего слага не знает (`LEGACY-437`).
        // До любой записи (`Seo`), чтобы отказ не делал работы под замком.
        assertChangedSlugLength(dto.slug, current.slug);
        // Формат — тоже только у изменённого слага (`T220`): неизменный слаг старой записи не отказ.
        assertChangedSlugFormat(dto.slug, current.slug);
        this.normalizeChangedNames(dto, current);

        // Стереть описание или обложку можно только у черновика: то, что уже видел читатель,
        // не должно опустеть. Гейт стоит на входе в публикацию и правку не смотрит вовсе.
        const emptiedFields = this.collectEmptiedContentFields(current, dto);
        if (emptiedFields.length > 0 && current.status !== 'draft') {
          throw new BadRequestException(
            `A published version cannot be left without ${emptiedFields.join(' and ')}. ` +
              'Fill the field in or unpublish the version first.',
          );
        }

        let seoId = current.seoId;
        if (dto.seoMetaTitle !== undefined || dto.seoMetaDescription !== undefined) {
          if (seoId) {
            await tx.seo.update({
              where: { id: seoId },
              data: {
                metaTitle: dto.seoMetaTitle,
                metaDescription: dto.seoMetaDescription,
              },
            });
          } else {
            const seo = await tx.seo.create({
              data: {
                metaTitle: dto.seoMetaTitle,
                metaDescription: dto.seoMetaDescription,
              },
            });
            seoId = seo.id;
          }
        }
        // Убираем SEO поля из DTO, так как они не существуют в BookVersion schema
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- имена нужны только чтобы отсечь поля от остатка
        const { seoMetaTitle, seoMetaDescription, language, ...withoutSeo } = dto;
        const { characters, quotes, faq, themes, alternativeTitles, symbols, ...updateRest } =
          withoutSeo;
        // `null` здесь не блажь: админка шлёт его при каждом сохранении пустого списка
        // (`books-front/.../BookForm/buildVersionRequest.ts`), пустого массива не отправляет никогда.
        const updateData = {
          ...updateRest,
          ...jsonField('characters', characters),
          ...jsonField('quotes', quotes),
          ...jsonField('faq', faq),
          ...jsonField('themes', themes),
          ...jsonField('alternativeTitles', alternativeTitles),
          ...jsonField('symbols', symbols),
        };

        // Только при смене слага: прежний, уже записанный слаг сохранению не мешает.
        if (updateData.slug && updateData.slug !== current.slug) {
          await this.assertVersionSlugFree(
            tx,
            updateData.slug,
            current.language,
            { versionId: id, bookId: current.bookId },
            current.slug,
          );
        }

        // Смена имени автора обязана вести за собой ключ. Иначе версия осталась бы
        // привязанной к прежнему автору — и это самая тихая форма расхождения:
        // строка на странице показывает одного, счётчик считает другому.
        const resolvedAuthorId =
          updateData.author !== undefined || updateData.authorId !== undefined
            ? await this.authorService.resolveAuthorIdByName(
                tx,
                current?.language,
                updateData.author ?? current?.author,
                updateData.authorId,
              )
            : undefined;

        const updated = await tx.bookVersion.update({
          // Правка, стирающая содержимое, разрешена только пока версия черновик, и проверяет это
          // сама база в момент записи: прочитанный выше статус к этому моменту может устареть —
          // параллельный `publish` под READ COMMITTED строку не держит. Условие не выполнилось —
          // Prisma отдаёт `P2025`, и он разбирается ниже как 400, а не как 500.
          where: { id, ...(emptiedFields.length > 0 ? { status: 'draft' as const } : {}) },
          data: {
            ...updateData,
            ...(resolvedAuthorId !== undefined ? { authorId: resolvedAuthorId } : {}),
            seoId,
          },
          include: { seo: true },
        });

        descriptionChanged =
          dto.description !== undefined && dto.description !== current.description;
        namesChanged =
          (dto.title !== undefined && dto.title !== current.title) ||
          (dto.author !== undefined && dto.author !== current.author) ||
          (dto.alternativeTitles !== undefined &&
            JSON.stringify(dto.alternativeTitles) !== JSON.stringify(current.alternativeTitles));

        // Phase 8: Stale detection - skip if only SEO fields changed
        if (hasNonSeoFields) {
          await this.rightsContentHashService.checkVersionStaleness(
            id,
            'BOOK_VERSION_UPDATED',
            null,
            true,
            tx,
          );
        }

        // Запись истории адресов — последней в транзакции (решение арбитра `T221 | LEGACY-488`):
        // под ней общий замок книжных редиректов, после которого запирать можно только строки
        // `SlugRedirect`. От порядка данные не зависят: `record` и `releaseBookSlug` пишут только
        // `SlugRedirect`, а `propagateBookSlugChange` читает уже записанную версию.
        // Слаг версии — публичный адрес книги в этом языке. Его смена без записи в
        // историю превращает проиндексированный URL в 404 и теряет накопленные
        // сигналы молча — заметно это становится через недели (LEGACY-062).
        // Запись обязана идти в той же транзакции, что и сама смена: порознь
        // существовал бы момент, когда слаг уже новый, а старый адрес ведёт в никуда.
        if (updateData.slug && current.slug && updateData.slug !== current.slug) {
          await this.slugRedirects.record(
            {
              entityType: 'book',
              bookId: current.bookId,
              language: current.language,
              oldSlug: current.slug,
              newSlug: updateData.slug,
            },
            tx,
          );
          // `LEGACY-488`: после `record` и записи версии — живость слагов считается по новым данным.
          await this.slugRedirects.propagateBookSlugChange(
            {
              bookId: current.bookId,
              language: current.language,
              oldSlug: current.slug,
              newSlug: updateData.slug,
            },
            tx,
          );
        } else if (updateData.slug && !current.slug) {
          // Первый слаг версии: старого адреса нет, но остаточный редирект с нового
          // в других языках снимается так же, как при смене (`LEGACY-437`).
          await this.slugRedirects.releaseBookSlug(updateData.slug, tx);
        }

        return updated;
      });

      // Сбой пересчёта сохранённое описание не отменяет: он уходит в лог.
      if (namesChanged) await this.seoUsage.refreshAllSoon(id);
      else {
        const metaChanged = dto.seoMetaTitle !== undefined || dto.seoMetaDescription !== undefined;
        // Вместе, а не по очереди: ответ ждёт пересчёт не дольше одного срока (`LEGACY-511`).
        await Promise.all([
          ...(descriptionChanged ? [this.seoUsage.refreshQuietly(id, 'main_description')] : []),
          ...(metaChanged ? [this.seoUsage.refreshQuietly(id, 'main_meta')] : []),
        ]);
      }
      return updated;
    } catch (e: unknown) {
      const unique = bookVersionUniqueViolation(e);
      if (unique !== e) throw unique;
      if ((e as Prisma.PrismaClientKnownRequestError).code === 'P2025') {
        throw new BadRequestException(
          'The version was published while you were editing it, so its description and cover ' +
            'image can no longer be cleared. Reload the version and try again.',
        );
      }
      throw e;
    }
  }

  async getPreview(id: string, countryCode: string | null = null) {
    const version = await this.prisma.bookVersion.findUnique({
      where: { id },
      select: {
        status: true,
        previewMediaId: true,
        previewMedia: {
          select: { url: true, duration: true, contentType: true, isDeleted: true },
        },
      },
    });
    if (!version || version.status !== 'published') {
      throw new NotFoundException('Version not found');
    }
    if (!version.previewMediaId || !version.previewMedia || version.previewMedia.isDeleted) {
      throw new NotFoundException('Preview not available');
    }
    await this.geoBlockRuleService.assertAccess({
      bookVersionId: id,
      countryCode,
      scope: GeoBlockScope.AUDIO,
    });
    await this.geoBlockRuleService.assertAccess({
      bookVersionId: id,
      countryCode,
      scope: GeoBlockScope.DOWNLOADS,
    });
    return {
      previewUrl: version.previewMedia.url,
      duration: version.previewMedia.duration,
      contentType: version.previewMedia.contentType,
    };
  }

  /**
   * `LEGACY-395`. `BookVersion.slug` живёт в одном языке, преемника у версии
   * нет (родителя-книги в смысле фоллбэка на другой публичный адрес не
   * существует: `getOverview` падает на `Book.slug` только когда ни одна
   * версия не совпала, а не потому что эта версия назначила его преемником).
   *
   * 🔴 Живость адреса проверяется **двумя** запросами, а не одним: `getOverview`
   * перед фоллбэком на `Book.slug` сперва ищет **любую** опубликованную версию
   * с этим слагом без фильтра по языку. `@@unique([language, slug])` исключает
   * только версию в **этом же** языке — версия того же слага в другом языке
   * (у любой книги) свободна держать адрес живым и после удаления этой строки.
   * Предикат общий с удалением книги — `isBookSlugLive`
   * (`src/shared/slug/book-slug-liveness.ts`, `LEGACY-320` пачка `T71`).
   */
  async remove(id: string, actorUserId: string | null) {
    return this.prisma.$transaction(async (tx) => {
      // 🔴 `LEGACY-320`, пачка `T55c`: строка запирается `FOR UPDATE` до чтения — встречная
      // смена слага (`update` держит её `FOR NO KEY UPDATE`) дожидается, и уборка редиректов
      // ниже идёт по живому слагу, а не по снимку до переименования.
      const [existing] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "BookVersion" WHERE id = ${id} FOR UPDATE`;
      if (!existing) throw new NotFoundException('BookVersion not found');

      const removed = await tx.bookVersion.delete({
        where: { id },
        include: { seo: true },
      });

      // 🔴 `LEGACY-400`, пачка `T55c`: `BookVersion.seoId` без каскада — `Seo` удалённой версии
      // оставалось сиротой; убирается, если больше никому не принадлежит.
      await deleteSeoIfUnreferenced(tx, removed.seoId);

      // `LEGACY-015`, пачка `T19`: парное к `VERSION_PUBLISHED` и `VERSION_UNPUBLISHED`
      // выше по файлу. Без него последнее, что журнал знает о стёртой версии, — что она
      // опубликована. Признака `cascade` здесь нет намеренно: это прямой маршрут,
      // а не удаление книги (решение арбитра 20.09.2026).
      await this.adminAudit.record(tx, {
        action: AdminAuditAction.VERSION_DELETED,
        targetType: AdminAuditTargetType.BOOK_VERSION,
        targetId: id,
        actorUserId,
        // Снимок лицензий — тот же состав, что у `VERSION_PUBLISHED` и
        // `VERSION_UNPUBLISHED` выше по файлу: удаление терминально, и после него
        // ответить, на что опиралась публикация, не может уже ничто (`LEGACY-180`,
        // `ADR-009`). Найдено ревью 20.09.2026.
        payload: {
          ...licenseSnapshotPayload(removed),
          bookId: removed.bookId,
          language: removed.language,
          status: removed.status,
        },
      });

      // Живость слага и уборка — последними, под общим замком книжных редиректов
      // (`cleanupDeadBookSlugs`, решение арбитра `T221 | LEGACY-488`): ответ `isBookSlugLive`
      // бинарный и языконезависимый — мёртвый слаг снимает записи во всех пяти языках, а не только
      // в языке удалённой версии, иначе редирект от смены слага СОСЕДНЕЙ версии на этот же слаг
      // остаётся висеть. Встречная смена слага соседней версии читает держателя под тем же замком
      // и с удалением сериализуется (`LEGACY-488`, пачка `T221`). Книга остаётся — строки на мёртвый
      // слаг уходят на её живого преемника из уже записанной строки «мёртвый → b» (`bookId`, решение
      // арбитра `T231 | LEGACY-488`); новых строк `a→b` удаление не пишет — это тема владельца №3.
      if (removed.slug) {
        await this.slugRedirects.cleanupDeadBookSlugs([removed.slug], tx, removed.bookId);
      }

      return removed;
    }, BOOK_VERSION_REMOVE_TX_OPTIONS);
  }

  /**
   * `LEGACY-015`. Публикация пишет парное событие к `VERSION_UNPUBLISHED` **той же
   * транзакцией**, что и сам статус. Без него журнал не молчал, а врал: снятие
   * с публикации записано с 12.09.2026, а самой публикации в журнале не было —
   * по нему выходило, что версию сняли с публикации, которой не случалось.
   *
   * `actorUserId` приходит параметром, а не читается из тела запроса: «кто», а не
   * «кто представился» (тот же приём, что у `unpublish` и у смены ролей).
   */
  async publish(id: string, actorUserId: string | null) {
    const existing = await this.prisma.bookVersion.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('BookVersion not found');

    // WP-H: публикация всегда охраняется полной стадией — послабления стадии подготовки
    // сюда не доходят. Стадия передаётся явно, чтобы это было видно на месте вызова.
    await this.publicationGateService.assertVersionCanPublish(id, 'PUBLICATION');

    // Phase 15: record which licenses justified this publication, so a later revocation
    // or expiry can be traced back to what was relied on at publish time.
    const coverage = await this.licenseCoverageService.evaluateVersionCoverage(id);
    const existingAttribution = (existing as unknown as { rightsLicenseAttributionTextRu?: string })
      .rightsLicenseAttributionTextRu;

    // WP-D.4: жёсткий выход из окна наполнения черновика. Публикация фиксирует слепок контента
    // окончательно и в той же транзакции пишет событие закрытия окна (ADR-009), после которого
    // правка главы только пишется в журнал (решение владельца 27.09.2026), клиренс не аннулирует.
    const published = await this.prisma
      .$transaction(async (tx) => {
        // Прежнее состояние читается под замком строки и внутри транзакции — тем же
        // помощником и в том же порядке, что у парного `unpublish`. Нужен он ровно
        // для одного: событие пишется только тогда, когда состояние действительно
        // изменилось (инвариант модели `AdminAuditEvent`). Повторная публикация уже
        // опубликованной версии проходит как и раньше, но второй строки в журнал
        // не кладёт — иначе на вопрос «когда её опубликовали» журнал отдаёт столько
        // ответов, сколько раз нажали кнопку.
        //
        // Чтение без замка здесь не годится: под READ COMMITTED две встречные
        // публикации одной версии обе прочитали бы `draft` и обе записали бы событие.
        const before = await lockLicenseSnapshot(tx, id);
        // Версию удалили между чтением выше и замком: публиковать нечего.
        if (!before) throw new NotFoundException('BookVersion not found');
        const wasPublished = before.status === 'published';

        // `T184`: отметку «прочитано» гейт видел до транзакции; между его вердиктом и записью
        // успевает лечь новый текст модели. Запись хода берёт замок этой же строки
        // (`lockVersionRow`), поэтому под замком выше сравнение окончательное.
        const marks = await tx.bookVersion.findUnique({
          where: { id },
          select: AUTO_TEXT_MARKS_SELECT,
        });
        const unreadAutoText = marks ? unreadAutoTextKinds(marks) : [];
        if (unreadAutoText.length > 0) {
          throw new BadRequestException({
            message: 'Publication blocked by rights gate',
            code: 'RIGHTS_PUBLICATION_BLOCKED',
            canPublish: false,
            blockingReasons: [autoTextNotReadReason(unreadAutoText)],
          });
        }

        // Условие на содержимое стоит в самой записи, а не только в гейте. Гейт читает версию
        // до транзакции, и между его вердиктом и этой записью проходит чужой `PATCH`, который
        // успевает стереть описание: под READ COMMITTED ни чтение гейта, ни чтение внутри
        // транзакции строку не держат. Условие в `where` проверяется в момент записи самой базой,
        // поэтому опубликованной версия становится только вместе с непустым содержимым.
        const updated = await tx.bookVersion.update({
          where: { id, description: { not: '' }, coverImageUrl: { not: '' } },
          data: {
            status: 'published',
            publishedAt: new Date(),
            rightsLicenseIds: coverage.licenseIds,
            rightsLicenseCoverageStatus: coverage.status,
            rightsLicenseCheckedAt: new Date(),
            rightsLicenseUncoveredCountryCodes: coverage.uncoveredCountryCodes,
            rightsLicenseAttributionTextRu:
              existingAttribution && existingAttribution.trim() !== ''
                ? existingAttribution
                : coverage.attributionTextsRu.join('\n') || null,
          } as unknown as Prisma.BookVersionUpdateInput,
          include: { seo: true },
        });

        await this.rightsContentHashService.finalizeBaselineOnPublish(id, null, tx);

        // F08-1 (решение арбитра `F08 | F08-1` R2): сущности мира книги, которые с этой публикацией
        // впервые на сайте, получают `firstPublishedAt` той же транзакцией, без сдвига `updatedAt`.
        // Запись мира берёт замок этой же строки версии (`lockVersionRow`), поэтому закоммиченный
        // `isListed` здесь окончательный.
        await stampWorldFirstPublished(tx, id);

        // Пишется общим писателем и тем же `tx`, что и статус: событие, пережившее
        // откат своей транзакции, утверждает публикацию, которой не было (`LEGACY-036`).
        // В `payload` — тот же лицензионный снимок, что записан оператором выше, и той
        // же формой, какой его уносит снятие: иначе две половины одной истории версии
        // читаются двумя разными выборками. Ни почты, ни имени (инвариант модели).
        //
        // Условие — то же самое, что у выдачи роли: событие равно изменению состояния.
        // Состояний здесь два, и оба считаются изменением (решение арбитра 20.09.2026):
        // переход в опубликованное и смена самого покрытия. Второе важно потому, что
        // повторная публикация **физически** перезаписывает снимок: отозвали лицензию,
        // купили другую, нажали «Опубликовать» — прежние значения исчезают, и без события
        // на вопрос «на чём стояла выдача до сегодня» не ответит ни строка, ни журнал
        // (`ADR-009`). Обе временные метки в сравнение не входят: они пишутся
        // `new Date()` на каждый вызов, и условие выродилось бы в «писать всегда».
        if (!wasPublished || licenseSnapshotChanged(before, updated)) {
          await this.adminAudit.record(tx, {
            action: AdminAuditAction.VERSION_PUBLISHED,
            targetType: AdminAuditTargetType.BOOK_VERSION,
            targetId: id,
            actorUserId,
            payload: licenseSnapshotPayload(updated),
          });
        }

        return updated;
      }, BOOK_VERSION_VISIBILITY_TX_OPTIONS)
      .catch((e: unknown) => {
        // `P2025` здесь означает ровно одно: условие на непустое содержимое не выполнилось,
        // то есть версию опустошили между вердиктом гейта и записью.
        if ((e as Prisma.PrismaClientKnownRequestError)?.code === 'P2025') {
          throw new BadRequestException({
            message: 'Publication blocked by rights gate',
            code: 'RIGHTS_PUBLICATION_BLOCKED',
            canPublish: false,
            blockingReasons: [
              {
                code: 'VERSION_CONTENT_INCOMPLETE',
                severity: 'BLOCKER',
                messageRu:
                  'Версия не наполнена: нет описания или обложки. Заполните их в разделе «Книги» — публикация пустой карточки запрещена.',
              },
            ],
          });
        }
        throw e;
      });

    // Taxonomy pages open up once a term reaches enough published books.
    await this.taxonomyIndexabilityService?.recomputeForBookVersion(id);

    return published;
  }

  /**
   * LEGACY-180. Снятие с публикации обнуляет лицензионный снимок, который `publish`
   * записывает вместе со статусом (решение владельца процесса, 12.09.2026): иначе
   * черновик продолжает выглядеть опубликованным и залицензированным по этим полям.
   *
   * Обнуление и событие снятия идут **одной транзакцией** (решение арбитра, 12.09.2026):
   * колонки затираются физически, и `git revert` кода значения не вернёт, поэтому снимок
   * целиком уходит в `payload` события — иначе на вопрос «каким покрытием обосновывалась
   * выдача до снятия» не отвечает ничто (ADR-009).
   *
   * Базовый снимок контента (`finalizeBaselineOnPublish`) намеренно не трогается: окно
   * наполнения черновика этим действием не открывается.
   */
  // Тип возврата назван, а не выведен: обе ветки (запись в транзакции и перечитывание
  // версии после `P2025`) дают одну и ту же форму, но вывод складывает их в объединение,
  // и сторож схемы ответа отвечает на объединение `unverifiable` — схема маршрута
  // не сверяется ни с чем (`LEGACY-016`, 14.09.2026). Та же форма уже названа строкой 262.
  async unpublish(id: string, actorUserId: string | null): Promise<BookVersionWithSeo> {
    // Только на отказ 404: содержимое версии здесь не нужно — снимок читается под замком
    // внутри транзакции, а ответ собирает сама запись.
    const existing = await this.prisma.bookVersion.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) throw new NotFoundException('BookVersion not found');

    const updated = await this.prisma
      .$transaction(
        async (tx) => {
          // Снимок читается под замком строки и **внутри** транзакции: между обычным
          // чтением и записью проходит чужой `publish` и перезаписывает те же колонки.
          // Список колонок и форма снимка — общие с блокировкой по претензии.
          const snapshot = await lockLicenseSnapshot(tx, id);
          // Версию удалили между чтением и замком: снимать нечего и писать событие
          // не о чем. Тот же отказ, что и у чтения выше, — маршрут отвечает 404.
          if (!snapshot) throw new NotFoundException('BookVersion not found');

          const written = await tx.bookVersion.update({
            // Те же пять колонок несёт и версия, созданная из утверждённого интейка сразу
            // черновиком (`rights-book-creation.service.ts`): там снимок принадлежит не
            // публикации, а интейку, и снятие с публикации его стирать не должно.
            // Условие стоит в самой записи, а не на прочитанном статусе: приём взят
            // с `publish` (условие на непустое содержимое), и проверяет его сама база.
            where: { id, OR: [{ status: 'published' }, { publishedAt: { not: null } }] },
            data: { status: 'draft', ...CLEAR_LICENSE_SNAPSHOT },
            include: { seo: true },
          });

          // Пишется общим писателем, а не `tx.adminAuditEvent` по месту: копия записи
          // в каждом модуле — это то, что запрещает дополнение к правилу `LEGACY-015`.
          await this.adminAudit.record(tx, {
            action: AdminAuditAction.VERSION_UNPUBLISHED,
            targetType: AdminAuditTargetType.BOOK_VERSION,
            targetId: id,
            actorUserId,
            // Снимок целиком — это и есть смысл события: колонки версии после этой
            // записи пусты. Ни почты, ни имени: журнал выката и выгрузку базы читает
            // кто угодно (инвариант из doc-комментария модели `AdminAuditEvent`).
            payload: licenseSnapshotPayload(snapshot),
          });

          return written;
        },
        // Границы как у соседей по правовому контуру: замок строки без дедлайна держит
        // её до конца пула соединений, если вызывающий повис (`L-019`). Константа общая
        // с публикацией: оба пути стоят в очереди к одному замку.
        BOOK_VERSION_VISIBILITY_TX_OPTIONS,
      )
      // `.catch` висит на самой транзакции, а не `try` вокруг блока — приём взят
      // с `publish` в этом же файле. Так обработчик накрывает **только** транзакцию:
      // отказ шага после неё (пересчёт таксономий, сборка ответа) с кодом `P2025` иначе
      // был бы выдан за «снимать нечего» и вернул бы версию так, будто ничего
      // не произошло, хотя транзакция уже закоммичена.
      //
      // `P2025` из самой транзакции означает ровно одно: версия не опубликована и даты
      // публикации не несёт, то есть снимать нечего — встречное снятие сюда попасть
      // не может, оно ждёт замка. Ответ маршрута не меняется, но версия перечитывается:
      // отдать прочитанное до транзакции значило бы назвать опубликованной строку,
      // состояние которой к этому моменту уже другое.
      .catch(async (e: unknown) => {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
          const current = await this.prisma.bookVersion.findUnique({
            where: { id },
            include: { seo: true },
          });
          if (!current) throw new NotFoundException('BookVersion not found');
          return current;
        }
        throw e;
      });

    // ...and close again when the count drops back to the hysteresis floor.
    await this.taxonomyIndexabilityService?.recomputeForBookVersion(id);

    return updated;
  }

  // Админский листинг без фильтра по статусу
  async listAdmin(
    bookId: string,
    filters: { language?: Language; type?: BookType; isFree?: boolean },
  ) {
    const where: Prisma.BookVersionWhereInput = {
      bookId,
      ...(filters.language ? { language: filters.language } : {}),
      ...(filters.type ? { type: filters.type } : {}),
      ...(filters.isFree !== undefined ? { isFree: filters.isFree } : {}),
    };
    return this.prisma.bookVersion.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: { seo: true },
    });
  }

  public async getVersionContributors(versionId: string) {
    const version = await this.prisma.bookVersion.findUnique({ where: { id: versionId } });
    if (!version) throw new NotFoundException(`BookVersion with ID "${versionId}" not found`);

    return this.prisma.bookVersionContributor.findMany({
      where: { bookVersionId: versionId },
      orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
      include: {
        person: true,
      },
    });
  }

  public async addVersionContributor(versionId: string, dto: CreateBookVersionContributorDto) {
    const version = await this.prisma.bookVersion.findUnique({ where: { id: versionId } });
    if (!version) throw new NotFoundException(`BookVersion with ID "${versionId}" not found`);

    const person = await this.prisma.person.findUnique({ where: { id: dto.personId } });
    if (!person) throw new NotFoundException(`Person with ID "${dto.personId}" not found`);

    // WP-8.1: участник входит в content hash, поэтому смена состава участников проверяется
    // на устаревание клиренса в той же транзакции, что и сама запись.
    return this.clearanceLock.runInLockedClearance(versionId, async (tx) => {
      const created = await tx.bookVersionContributor.create({
        data: {
          bookVersionId: versionId,
          personId: dto.personId,
          role: dto.role,
          roleOtherRu: dto.roleOtherRu || null,
          displayOrder: dto.displayOrder ?? 0,
          isPrimary: dto.isPrimary ?? false,
          creditedName: dto.creditedName || null,
          creditedLanguage: dto.creditedLanguage || null,
          contributionNoteRu: dto.contributionNoteRu || null,
          confidence: dto.confidence || null,
        },
        include: {
          person: true,
        },
      });

      await this.rightsContentHashService.checkVersionStaleness(
        versionId,
        'VERSION_CONTRIBUTOR_CHANGED',
        null,
        true,
        tx,
      );

      return created;
    });
  }

  public async updateVersionContributor(
    versionId: string,
    contributorId: string,
    dto: UpdateBookVersionContributorDto,
  ) {
    const existing = await this.prisma.bookVersionContributor.findFirst({
      where: { id: contributorId, bookVersionId: versionId },
    });
    if (!existing) {
      throw new NotFoundException(
        `BookVersionContributor with ID "${contributorId}" not found for version "${versionId}"`,
      );
    }

    return this.clearanceLock.runInLockedClearance(versionId, async (tx) => {
      const updated = await tx.bookVersionContributor.update({
        where: { id: contributorId },
        data: {
          ...(dto.role !== undefined ? { role: dto.role } : {}),
          ...(dto.roleOtherRu !== undefined ? { roleOtherRu: dto.roleOtherRu || null } : {}),
          ...(dto.displayOrder !== undefined ? { displayOrder: dto.displayOrder } : {}),
          ...(dto.isPrimary !== undefined ? { isPrimary: dto.isPrimary } : {}),
          ...(dto.creditedName !== undefined ? { creditedName: dto.creditedName || null } : {}),
          ...(dto.creditedLanguage !== undefined
            ? { creditedLanguage: dto.creditedLanguage || null }
            : {}),
          ...(dto.contributionNoteRu !== undefined
            ? { contributionNoteRu: dto.contributionNoteRu || null }
            : {}),
          ...(dto.confidence !== undefined ? { confidence: dto.confidence || null } : {}),
        },
        include: {
          person: true,
        },
      });

      await this.rightsContentHashService.checkVersionStaleness(
        versionId,
        'VERSION_CONTRIBUTOR_CHANGED',
        null,
        true,
        tx,
      );

      return updated;
    });
  }

  public async removeVersionContributor(versionId: string, contributorId: string) {
    const existing = await this.prisma.bookVersionContributor.findFirst({
      where: { id: contributorId, bookVersionId: versionId },
    });
    if (!existing) {
      throw new NotFoundException(
        `BookVersionContributor with ID "${contributorId}" not found for version "${versionId}"`,
      );
    }

    await this.clearanceLock.runInLockedClearance(versionId, async (tx) => {
      await tx.bookVersionContributor.delete({
        where: { id: contributorId },
      });

      await this.rightsContentHashService.checkVersionStaleness(
        versionId,
        'VERSION_CONTRIBUTOR_CHANGED',
        null,
        true,
        tx,
      );
    });

    let warning: string | undefined = undefined;
    if (existing.role === ContributorRole.AUTHOR && existing.isPrimary) {
      const remainingAuthors = await this.prisma.bookVersionContributor.count({
        where: { bookVersionId: versionId, role: ContributorRole.AUTHOR },
      });
      if (remainingAuthors === 0) {
        warning =
          'Removed the primary AUTHOR contributor. Note that legacy BookVersion.author string remains unchanged.';
      }
    }

    return { success: true, warning };
  }

  public async reorderVersionContributors(
    versionId: string,
    dto: ReorderBookVersionContributorsDto,
  ) {
    const version = await this.prisma.bookVersion.findUnique({ where: { id: versionId } });
    if (!version) throw new NotFoundException(`BookVersion with ID "${versionId}" not found`);

    // `LEGACY-349`: одна транзакция на всю перестановку, через `tx` — `this.prisma`
    // внутри блока ушёл бы по другому соединению и не откатился бы вместе с
    // остальными обновлениями при отказе на середине списка.
    //
    // Порядок блокировки строк — по `id`, а не по позиции в `dto.contributorIds`
    // (L-019/L-020, ревью): два одновременных вызова с противоположным порядком
    // одних и тех же id иначе берут блокировки крест-накрест и ловят дедлок.
    // `displayOrder` при этом остаётся позицией в исходном списке — сортировка
    // только для порядка блокировки, значение не переставляется.
    const withDisplayOrder = dto.contributorIds
      .map((id, index) => ({ id, index }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    // `LEGACY-433`: под замком группы, как три соседние ручки участников. Замок берёт строку версии
    // раньше строк участников, и каскад удаления версии или книги ждёт её, а не расходится
    // с перестановкой по порядку строк. Пометку stale перестановка не пишет: порядок кредитов
    // в хеш не входит (`serializeVersionContributors`). Дедлайн транзакции — `CLEARANCE_TX_OPTIONS`
    // (L-020): список произвольной длины и ожидание замка не укладываются в дефолт Prisma.
    await this.clearanceLock.runInLockedClearance(versionId, async (tx) => {
      for (const { id, index } of withDisplayOrder) {
        await tx.bookVersionContributor.updateMany({
          where: { id, bookVersionId: versionId },
          data: { displayOrder: index },
        });
      }
    });

    return this.getVersionContributors(versionId);
  }
}
