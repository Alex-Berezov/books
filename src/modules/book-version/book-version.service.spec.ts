import { SLUG_MAX_LENGTH_MESSAGE, SLUG_REGEX_README } from '../../shared/validators/slug';
import {
  VERSION_AUTHOR_EMPTY_MESSAGE,
  VERSION_TITLE_TOO_SHORT_MESSAGE,
} from '../../shared/constants/validation';
import { BookVersionService } from './book-version.service';
import { PublicationGateService } from './publication-gate.service';
import { RightsContentHashService } from '../rights-intake/rights-content-hash.service';
import {
  ClearanceLockFake,
  createClearanceLockFake,
} from '../../common/testing/clearance-lock-fake';
import { TerritoryRegionAggregationService } from '../rights-intake/territory-region-aggregation.service';
import { RightsProfileService } from '../rights-intake/rights-profile.service';
import { AuthorService } from '../author/author.service';
import { GeoBlockRuleService } from '../geo-block/geo-block-rule.service';
import { GeoIpCountryService } from '../geo-block/geo-ip-country.service';
import { RightsLicenseCoverageService } from '../rights-licenses/rights-license-coverage.service';
import { RightsClaimsService } from '../rights-claims/rights-claims.service';
import { RightsRecheckService } from '../rights-recheck/rights-recheck.service';
import { RightsLawyerReviewService } from '../rights-lawyer/rights-lawyer-review.service';
import { SlugRedirectService } from '../slug-redirect/slug-redirect.service';
import { TaxonomyIndexabilityService } from '../seo/indexability/taxonomy-indexability.service';
import { AdminAuditService } from '../../shared/admin-audit/admin-audit.service';
import type { SeoUsageService } from '../seo-core/seo-usage.service';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  Language,
  BookType,
  Prisma,
  BookVersion,
  Seo,
  AdminAuditAction,
  AdminAuditTargetType,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateBookVersionDto } from './dto/create-book-version.dto';
import { CreateFromRunRejectedError } from './create-from-run';
import { UpdateBookVersionDto } from './dto/update-book-version.dto';

type SeoFragment = Pick<Seo, 'metaTitle' | 'metaDescription'>;
type BookVersionWithSeo = BookVersion & { seo?: SeoFragment | null };

interface PrismaStub {
  book: {
    findUnique: (args: { where: { id: string }; select: Record<string, boolean> }) => Promise<{
      id: string;
      rightsIntakeId: string | null;
      currentRightsProfileId: string | null;
      approvedRightsReviewId: string | null;
    } | null>;
    // `remove()` спрашивает, не жив ли слаг умершей версии как `Book.slug`
    // (`LEGACY-395`) — отдельно от `findUnique` выше, который читает по `id`.
    findFirst: (args?: { where?: { slug?: string } }) => Promise<{ id: string } | null>;
  };
  rightsIntake: {
    findUnique: (args: { where: { id: string }; select: Record<string, boolean> }) => Promise<{
      id: string;
      targetLanguages: string[];
    } | null>;
  };
  bookVersion: {
    findMany: (args?: Prisma.BookVersionFindManyArgs) => Promise<BookVersionWithSeo[]>;
    findFirst: (args?: Prisma.BookVersionFindFirstArgs) => Promise<{ id: string } | null>;
    create: (args: Prisma.BookVersionCreateArgs) => Promise<BookVersionWithSeo>;
    findUnique: (args: Prisma.BookVersionFindUniqueArgs) => Promise<BookVersionWithSeo | null>;
    update: (args: Prisma.BookVersionUpdateArgs) => Promise<BookVersionWithSeo>;
    delete: (args: Prisma.BookVersionDeleteArgs) => Promise<BookVersionWithSeo>;
  };
  seo: {
    create: (
      args: Prisma.SeoCreateArgs,
    ) => Promise<{ id: number; metaTitle: string | null; metaDescription: string | null }>;
    update: (args: Prisma.SeoUpdateArgs) => Promise<{ id: number }>;
  };
  bookCategory: {
    createMany: (args: {
      data: Array<{ id: string; bookVersionId: string; categoryId: string }>;
    }) => Promise<{ count: number }>;
    findMany: (args: {
      where: { bookVersionId: string };
      select: { categoryId: boolean };
    }) => Promise<Array<{ categoryId: string }>>;
  };
  bookTag: {
    createMany: (args: {
      data: Array<{ id: string; bookVersionId: string; tagId: string }>;
    }) => Promise<{ count: number }>;
    findMany: (args: {
      where: { bookVersionId: string };
      select: { tagId: boolean };
    }) => Promise<Array<{ tagId: string }>>;
  };
  rightsReviewApproval: {
    findMany: jest.Mock;
  };
  rightsReview: {
    findMany: jest.Mock;
  };
  bookVersionContributor: {
    findFirst: jest.Mock;
    findMany: jest.Mock;
    create: jest.Mock;
    update: jest.Mock;
    updateMany: jest.Mock;
    delete: jest.Mock;
    count: jest.Mock;
  };
  person: {
    findUnique: jest.Mock;
  };
  adminAuditEvent: {
    create: jest.Mock;
  };
  // Версия связывается с автором ключом, а не только строкой: сервис выводит
  // `authorId` из имени автора внутри той же транзакции.
  authorTranslation: {
    findFirst: jest.Mock;
  };
  // Незавершённые запуски перевода на язык (Р23): `create` спрашивает их под замком языка.
  translationRunLanguage: {
    findMany: jest.Mock;
  };
  // F08-1: публикация ставит `firstPublishedAt` сущностям мира книги сырым `UPDATE` той же
  // транзакцией (`stampWorldFirstPublished`).
  $executeRaw: jest.Mock;
  $queryRaw: jest.Mock;
  $transaction: <T>(fn: (tx: PrismaStub) => Promise<T> | T) => Promise<T>;
}

/**
 * `LEGACY-437`: правило слага читает старые адреса и их держателей одним сырым запросом; стенд
 * `$queryRaw` уводит его сюда. По умолчанию держателей нет. Вне объекта `prisma`: имя поля стенда
 * читалось бы `delegate-check` как обращение к несуществующей модели.
 */
const oldAddressHolders = jest.fn();

const createPrismaStub = (): PrismaStub => {
  oldAddressHolders.mockReset().mockResolvedValue([]);
  const stub = {
    book: {
      findUnique: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    rightsIntake: {
      findUnique: jest.fn(),
    },
    rightsReviewApproval: {
      findMany: jest.fn(),
    },
    rightsReview: {
      findMany: jest.fn(),
    },
    bookVersion: {
      findMany: jest.fn<Promise<BookVersionWithSeo[]>, [Prisma.BookVersionFindManyArgs?]>(),
      findFirst: jest.fn<Promise<{ id: string } | null>, [Prisma.BookVersionFindFirstArgs?]>(),
      create: jest.fn<Promise<BookVersionWithSeo>, [Prisma.BookVersionCreateArgs]>(),
      findUnique: jest.fn<Promise<BookVersionWithSeo | null>, [Prisma.BookVersionFindUniqueArgs]>(),
      update: jest.fn<Promise<BookVersionWithSeo>, [Prisma.BookVersionUpdateArgs]>(),
      delete: jest.fn<Promise<BookVersionWithSeo>, [Prisma.BookVersionDeleteArgs]>(),
    },
    seo: {
      create: jest.fn<
        Promise<{ id: number; metaTitle: string | null; metaDescription: string | null }>,
        [Prisma.SeoCreateArgs]
      >(),
      update: jest.fn<Promise<{ id: number }>, [Prisma.SeoUpdateArgs]>(),
    },
    bookCategory: {
      createMany: jest.fn(),
      findMany: jest.fn(),
    },
    bookTag: {
      createMany: jest.fn(),
      findMany: jest.fn(),
    },
    bookVersionContributor: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      delete: jest.fn(),
      count: jest.fn().mockResolvedValue(1),
    },
    person: {
      findUnique: jest.fn(),
    },
    adminAuditEvent: {
      create: jest.fn(),
    },
    authorTranslation: {
      // По умолчанию совпадения нет — тогда ключ остаётся пустым, и поведение
      // прежних тестов не меняется.
      findFirst: jest.fn().mockResolvedValue(null),
    },
    translationRunLanguage: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    $executeRaw: jest.fn().mockResolvedValue(0),
    // Снимок под замком: `unpublish` читает его внутри транзакции сырым запросом.
    // Стенд отдаёт одну строку — иначе метод сочтёт версию удалённой.
    $queryRaw: jest.fn().mockImplementation((parts: readonly string[]) =>
      parts.join('?').includes('"SlugRedirect"')
        ? (oldAddressHolders() as Promise<unknown>)
        : Promise.resolve([
            {
              status: 'published',
              publishedAt: null,
              rightsLicenseIds: null,
              rightsLicenseCoverageStatus: null,
              rightsLicenseCheckedAt: null,
              rightsLicenseUncoveredCountryCodes: null,
            },
          ]),
    ),
    $transaction: async <T>(fn: (tx: PrismaStub) => Promise<T> | T) => fn(stub),
  } as unknown as PrismaStub;
  return stub;
};

/** Отметки автотекста версии под замком публикации (`T184`): текста модели нет - читать нечего. */
const noAutoText = () =>
  jest.fn().mockResolvedValue({
    summaryAutoTextAt: null,
    summaryReadAt: null,
    analysisAutoTextAt: null,
    analysisReadAt: null,
  });

/**
 * `LEGACY-488`, пачка `T221`: удаление зовёт `SlugRedirectService.cleanupDeadBookSlugs`, а живость
 * слага читается уже внутри него. Здесь он настоящий (чтение живости идёт по тому же стабу
 * `prisma`), общий замок — пустышка, уборка — мок `cleanupDeadRedirects`; порядок «замок раньше
 * живости» держит `slug-redirect.service.spec.ts`.
 */
const realCleanupDeadBookSlugs = (cleanupDeadRedirects: jest.Mock): jest.Mock =>
  jest.fn(
    (slugs: Iterable<string>, tx: Prisma.TransactionClient) =>
      SlugRedirectService.prototype.cleanupDeadBookSlugs.call(
        {
          lockBookRedirects: () => Promise.resolve(),
          cleanupDeadRedirects,
        } as unknown as SlugRedirectService,
        slugs,
        tx,
      ) as Promise<void>,
  );

describe('BookVersionService', () => {
  let service: BookVersionService;
  let prisma: PrismaStub;
  let gateService: jest.Mocked<
    Pick<PublicationGateService, 'assertVersionCanPublish' | 'checkVersionCanPublish'>
  >;
  let mockRightsContentHashService: jest.Mocked<RightsContentHashService>;
  let clearanceLock: ClearanceLockFake;
  let finalizeBaselineOnPublish: jest.Mock;
  let licenseCoverageService: {
    loadLicensesForProfile: jest.Mock;
    effectiveStatus: jest.Mock;
    isActiveAt: jest.Mock;
    evaluateVersionCoverage: jest.Mock;
  };
  let rightsClaimsService: { listForVersion: jest.Mock; summarizeForVersion: jest.Mock };
  let adminAudit: { record: jest.Mock };
  let authorService: { resolveAuthorIdByName: jest.Mock };
  let rightsRecheckService: {
    ensureTask: jest.Mock;
    createManual: jest.Mock;
    getRuntimeConfig: jest.Mock;
    getVersionRecheck: jest.Mock;
  };
  let geoIpCountryService: { getSourceHealth: jest.Mock };
  let slugRedirects: {
    record: jest.Mock;
    recordBaseSlugChange: jest.Mock;
    resolve: jest.Mock;
    cleanupDeadRedirects: jest.Mock;
    cleanupDeadBookSlugs: jest.Mock;
    releaseBookSlug: jest.Mock;
    propagateBookSlugChange: jest.Mock;
  };
  // LEGACY-412: дашборд зовёт ту же проекцию, что и ручка профиля (`RightsProfileService.getById`),
  // а не собирает профиль сам — сырых `prisma.rightsProfile.findUnique` в дашборде больше нет.
  let rightsProfileService: { getById: jest.Mock };
  // F09-5 (S9): пересчёт покрытия ключей описания после сохранения версии.
  let seoUsage: { refreshQuietly: jest.Mock; refreshAllSoon: jest.Mock };

  beforeEach(() => {
    prisma = createPrismaStub();
    clearanceLock = createClearanceLockFake(prisma);
    geoIpCountryService = {
      getSourceHealth: jest.fn().mockReturnValue({
        status: 'HEALTHY',
        resolvedCount: 10,
        unknownCount: 0,
        totalCount: 10,
        unknownRatio: 0,
        lastResolvedHeader: 'cf-ipcountry',
        lastResolvedAt: '2026-07-31T12:00:00.000Z',
        lastUnknownAt: null,
        windowStartedAt: '2026-07-31T09:00:00.000Z',
      }),
    };
    rightsClaimsService = {
      listForVersion: jest.fn().mockResolvedValue({ items: [], total: 0, page: 1, limit: 0 }),
      summarizeForVersion: jest.fn().mockResolvedValue({
        claimsCount: 0,
        activeClaimsCount: 0,
        blockingClaimsCount: 0,
        criticalClaimsCount: 0,
        overdueClaimsCount: 0,
        activeClaimBlocksCount: 0,
        claimBlockedCountriesCount: 0,
        hasWorldwideClaimBlock: false,
        worstClaimSeverity: null,
      }),
    };
    licenseCoverageService = {
      loadLicensesForProfile: jest.fn().mockResolvedValue([]),
      effectiveStatus: jest.fn().mockReturnValue('ACTIVE'),
      isActiveAt: jest.fn().mockReturnValue(true),
      evaluateVersionCoverage: jest.fn().mockResolvedValue({
        status: 'NOT_REQUIRED',
        checkedAt: new Date().toISOString(),
        requiredCountryCodes: [],
        coveredCountryCodes: [],
        uncoveredCountryCodes: [],
        countries: [],
        licenseIds: [],
        blockers: [],
        warnings: [],
        attributionTextsRu: [],
      }),
    };
    gateService = {
      assertVersionCanPublish: jest.fn().mockResolvedValue(undefined),
      checkVersionCanPublish: jest.fn(),
    };
    finalizeBaselineOnPublish = jest.fn();
    mockRightsContentHashService = {
      computeVersionHash: jest.fn(),
      initializeVersionBaseline: jest.fn(),
      checkVersionStaleness: jest.fn(),
      markVersionAndClearanceStale: jest.fn(),
      finalizeBaselineOnPublish,
    } as unknown as jest.Mocked<RightsContentHashService>;
    rightsRecheckService = {
      // Шпионы, а не заглушки: создание версии не должно открывать задачу перепроверки ни одним
      // из путей сервиса (решение владельца 27.09.2026).
      ensureTask: jest.fn().mockResolvedValue({ task: { id: 'task-1' }, created: true }),
      createManual: jest.fn(),
      // Настоящая форма конфига, а не пустышка: вернувшийся хук LANGUAGE_ADDED брал срок
      // из `getRuntimeConfig()` — без полной формы он упал бы в своём try/catch раньше
      // `ensureTask`, и тесты ниже остались бы зелёными на старом поведении.
      getRuntimeConfig: jest.fn().mockReturnValue({
        defaultIntervalDays: 365,
        leadDays: [30, 7],
        graceDays: 30,
        manualDueDays: 7,
        batchSize: 500,
      }),
      getVersionRecheck: jest.fn().mockResolvedValue({
        versionId: 'v1',
        blockers: [],
        warnings: [],
        openTasksCount: 0,
        overdueTasksCount: 0,
        blockingTasksCount: 0,
        nextRecheckDueAt: null,
        taskIds: [],
        tasks: [],
        schedule: null,
      }),
    };
    const rightsLawyerReviewService = {
      getVersionLawyerReview: jest.fn().mockResolvedValue({
        versionId: 'v1',
        bookId: 'b1',
        rightsProfileId: null,
        blockers: [],
        warnings: [],
        lawyerReviewRequired: false,
        lawyerApproved: false,
        openReviewsCount: 0,
        pendingConditionsCount: 0,
        riskLevel: null,
        lawyerOpinionValidUntil: null,
        reviewIds: [],
        lawyerApprovedAt: null,
        lawyerApprovedLawyerName: null,
        isExpiringSoon: false,
        reviews: [],
        pendingConditions: [],
      }),
    };
    adminAudit = { record: jest.fn().mockResolvedValue(undefined) };
    // LEGACY-006: резолвинг переехал в AuthorService, поэтому здесь он мок, а не
    // прогон настоящего запроса. Сама логика вывода ключа проверяется в author.service.spec.ts.
    authorService = { resolveAuthorIdByName: jest.fn().mockResolvedValue(null) };
    const cleanupDeadRedirects = jest.fn().mockResolvedValue(undefined);
    slugRedirects = {
      record: jest.fn().mockResolvedValue(undefined),
      recordBaseSlugChange: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(null),
      cleanupDeadRedirects,
      cleanupDeadBookSlugs: realCleanupDeadBookSlugs(cleanupDeadRedirects),
      releaseBookSlug: jest.fn().mockResolvedValue(undefined),
      propagateBookSlugChange: jest.fn().mockResolvedValue(undefined),
    };
    rightsProfileService = { getById: jest.fn().mockResolvedValue(null) };
    seoUsage = {
      refreshQuietly: jest.fn().mockResolvedValue(undefined),
      refreshAllSoon: jest.fn().mockResolvedValue(undefined),
    };
    service = new BookVersionService(
      prisma as unknown as PrismaService,
      gateService as unknown as PublicationGateService,
      mockRightsContentHashService,
      {
        assertAccess: jest.fn(),
      } as unknown as GeoBlockRuleService,
      licenseCoverageService as unknown as RightsLicenseCoverageService,
      rightsClaimsService as unknown as RightsClaimsService,
      rightsRecheckService as unknown as RightsRecheckService,
      rightsLawyerReviewService as unknown as RightsLawyerReviewService,
      geoIpCountryService as unknown as GeoIpCountryService,
      slugRedirects as unknown as SlugRedirectService,
      adminAudit as unknown as AdminAuditService,
      clearanceLock.service,
      authorService as unknown as AuthorService,
      rightsProfileService as unknown as RightsProfileService,
      seoUsage as unknown as SeoUsageService,
      new TerritoryRegionAggregationService(),
    );
  });

  /** Минимальный набор моков, при котором `create` доходит до записи версии. */
  const arrangeUpdateWithJsonColumns = () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      seoId: null,
      status: 'draft',
      description: 'D',
      coverImageUrl: 'https://cdn.example.com/cover.jpg',
      language: Language.en,
      author: 'A',
      slug: 'karamazovy',
    } as unknown as BookVersion);
    (prisma.bookVersion.update as jest.Mock).mockResolvedValue({
      id: 'v1',
      bookId: 'b1',
      language: Language.en,
      title: 'T',
      author: 'A',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
      referralUrl: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      seoId: null,
      seo: null,
    });
  };

  const arrangeSimpleCreate = () => {
    (prisma.book.findUnique as jest.Mock).mockResolvedValue({
      id: 'b1',
      rightsIntakeId: 'intake-1',
      currentRightsProfileId: null,
      approvedRightsReviewId: null,
    });
    (prisma.rightsIntake.findUnique as jest.Mock).mockResolvedValue({
      id: 'intake-1',
      targetLanguages: ['en', 'es'],
    });
    (prisma.bookVersion.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.bookVersion.create as jest.Mock).mockResolvedValue({
      id: 'v1',
      bookId: 'b1',
      language: Language.en,
      title: 'T',
      author: 'A',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
      referralUrl: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      seoId: null,
      seo: null,
    });
  };

  it('creates version with seo', async () => {
    (prisma.book.findUnique as jest.Mock).mockResolvedValue({
      id: 'b1',
      rightsIntakeId: 'intake-1',
      currentRightsProfileId: 'profile-1',
      approvedRightsReviewId: 'review-1',
    });
    (prisma.rightsIntake.findUnique as jest.Mock).mockResolvedValue({
      id: 'intake-1',
      targetLanguages: ['en', 'es'],
    });
    (prisma.bookVersion.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.seo.create as jest.Mock).mockResolvedValue({
      id: 10,
      metaTitle: 'MT',
      metaDescription: 'MD',
    });
    const now = new Date();
    (prisma.bookVersion.create as jest.Mock).mockResolvedValue({
      id: 'v1',
      bookId: 'b1',
      language: Language.en,
      title: 'T',
      author: 'A',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
      referralUrl: null,
      createdAt: now,
      updatedAt: now,
      seoId: 10,
      seo: { metaTitle: 'MT', metaDescription: 'MD' },
    });
    const dto: CreateBookVersionDto = {
      language: Language.en,
      title: 'T',
      author: 'A',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
      seoMetaTitle: 'MT',
      seoMetaDescription: 'MD',
    };
    const res = await service.create('b1', dto);
    expect(res.seo?.metaTitle).toBe('MT');
    expect(prisma.bookVersion.create).toHaveBeenCalled();
  });

  /**
   * 🔴 `BookVersion.authorId` существовал в схеме, принимался в DTO и читался
   * кодом — но его не проставлял никто: на проде он был NULL у **всех 45**
   * версий. Из-за этого список авторов показывал «0 книг» всем десяти, включая
   * тех, чьи книги лежат в каталоге.
   *
   * Ключ выводится в сервисе, а не в форме админки, намеренно: форма — лишь один
   * из писателей, есть ещё импорт и приёмка прав.
   *
   * LEGACY-006: сам вывод ключа переехал в `AuthorService.resolveAuthorIdByName`,
   * потому что второй писатель (приёмка прав) приватный метод этого сервиса
   * не видел. Здесь проверяется **передача** — что форма спрашивает ключ с теми
   * аргументами и кладёт в запись ровно ответ; правила самого вывода (совпадение,
   * промах, приоритет явного ключа) закреплены в `author.service.spec.ts`.
   */
  it('asks the author service for the key and stores its answer', async () => {
    arrangeSimpleCreate();
    authorService.resolveAuthorIdByName.mockResolvedValue('author-1');

    await service.create('b1', {
      language: Language.en,
      title: 'T',
      author: 'Sun Tzu',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
    });

    expect(authorService.resolveAuthorIdByName).toHaveBeenCalledTimes(1);
    expect(authorService.resolveAuthorIdByName).toHaveBeenCalledWith(
      expect.anything(),
      Language.en,
      'Sun Tzu',
      undefined,
    );

    const data = (prisma.bookVersion.create as jest.Mock).mock.calls[0][0].data as {
      authorId?: string | null;
    };
    expect(data.authorId).toBe('author-1');
  });

  // Автора может не быть в справочнике вовсе — это не сбой. Пустой ключ честнее
  // выдуманного, а поштучный резолвинг книг по имени всё равно работает.
  it('leaves the key empty when the author service finds no match', async () => {
    arrangeSimpleCreate();
    authorService.resolveAuthorIdByName.mockResolvedValue(null);

    await service.create('b1', {
      language: Language.en,
      title: 'T',
      author: 'Nobody In The Catalogue',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
    });

    expect(authorService.resolveAuthorIdByName).toHaveBeenCalledTimes(1);
    const data = (prisma.bookVersion.create as jest.Mock).mock.calls[0][0].data as {
      authorId?: string | null;
    };
    expect(data.authorId).toBeNull();
  });

  // У человека может быть причина связать версию с автором, чьё имя записано
  // иначе, — явный ключ передаётся дальше, а не теряется по дороге.
  it('passes an explicitly supplied authorId through to the author service', async () => {
    arrangeSimpleCreate();
    authorService.resolveAuthorIdByName.mockResolvedValue('chosen-by-hand');

    await service.create('b1', {
      language: Language.en,
      title: 'T',
      author: 'Sun Tzu',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
      authorId: 'chosen-by-hand',
    });

    expect(authorService.resolveAuthorIdByName).toHaveBeenCalledTimes(1);
    expect(authorService.resolveAuthorIdByName).toHaveBeenCalledWith(
      expect.anything(),
      Language.en,
      'Sun Tzu',
      'chosen-by-hand',
    );

    const data = (prisma.bookVersion.create as jest.Mock).mock.calls[0][0].data as {
      authorId?: string | null;
    };
    expect(data.authorId).toBe('chosen-by-hand');
  });

  // Phase 18 открывал задачу LANGUAGE_ADDED на каждую новую языковую версию книги с клиренсом.
  // Решение владельца 27.09.2026: автоматических перепроверок нет, остаются только ручные —
  // эти тесты стерегут, чтобы хук не вернулся.
  describe('no automatic LANGUAGE_ADDED recheck (owner decision 27.09.2026)', () => {
    const arrangeCreate = (rightsProfileId: string | null) => {
      (prisma.book.findUnique as jest.Mock).mockResolvedValue({
        id: 'b1',
        rightsIntakeId: 'intake-1',
        currentRightsProfileId: 'profile-1',
        approvedRightsReviewId: 'review-1',
      });
      (prisma.rightsIntake.findUnique as jest.Mock).mockResolvedValue({
        id: 'intake-1',
        targetLanguages: ['en', 'es'],
      });
      (prisma.bookVersion.findFirst as jest.Mock).mockResolvedValue(null);
      const now = new Date();
      (prisma.bookVersion.create as jest.Mock).mockResolvedValue({
        id: 'v-new',
        bookId: 'b1',
        language: Language.es,
        title: 'T',
        author: 'A',
        description: 'D',
        coverImageUrl: 'u',
        type: BookType.text,
        isFree: true,
        referralUrl: null,
        createdAt: now,
        updatedAt: now,
        seoId: null,
        rightsProfileId,
        approvedRightsReviewId: 'review-1',
      });
      return {
        language: Language.es,
        title: 'T',
        author: 'A',
        description: 'D',
        coverImageUrl: 'u',
        type: BookType.text,
        isFree: true,
      } as CreateBookVersionDto;
    };

    it('does not open a recheck task for a new language version with a rights profile', async () => {
      const dto = arrangeCreate('profile-1');

      const res = await service.create('b1', dto);

      expect(res.id).toBe('v-new');
      expect(rightsRecheckService.ensureTask).not.toHaveBeenCalled();
      expect(rightsRecheckService.createManual).not.toHaveBeenCalled();
    });

    it('creates the version without touching the recheck service even when it would fail', async () => {
      const dto = arrangeCreate('profile-1');
      rightsRecheckService.ensureTask.mockRejectedValue(new Error('recheck unavailable'));

      const res = await service.create('b1', dto);

      expect(res.id).toBe('v-new');
      expect(rightsRecheckService.ensureTask).not.toHaveBeenCalled();
    });

    it('does not open a recheck task for a version without a rights profile', async () => {
      const dto = arrangeCreate(null);

      await service.create('b1', dto);

      expect(rightsRecheckService.ensureTask).not.toHaveBeenCalled();
      expect(rightsRecheckService.createManual).not.toHaveBeenCalled();
    });
  });

  /**
   * Режим «от запуска перевода» (`F05-6`, 6b): те же предусловия, но отказ типизирован, свой
   * запуск язык не держит, автор копируется без подбора по имени, ссылка пишется в транзакции.
   */
  describe('creation from a translation run', () => {
    const dto = {
      language: Language.es,
      title: 'T',
      author: 'A',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
      authorId: null,
    } as CreateBookVersionDto;
    const afterCreate = jest.fn();
    const arrange = () => {
      (prisma.book.findUnique as jest.Mock).mockResolvedValue({
        id: 'b1',
        rightsIntakeId: 'intake-1',
        currentRightsProfileId: 'profile-1',
        approvedRightsReviewId: 'review-1',
      });
      (prisma.rightsIntake.findUnique as jest.Mock).mockResolvedValue({
        id: 'intake-1',
        targetLanguages: ['en', 'es'],
      });
      (prisma.bookVersion.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.bookVersion.create as jest.Mock).mockResolvedValue({ id: 'v-new' });
    };

    beforeEach(() => {
      afterCreate.mockReset();
      arrange();
    });

    it('does not guess the author by the translated name and writes the link in the transaction', async () => {
      authorService.resolveAuthorIdByName.mockResolvedValue('guessed');

      // Транзакция отдаёт свой объект-клиент (тот же стенд за прокси): колбэк, получивший
      // корневой клиент сервиса, спека отличит.
      const tx = new Proxy(prisma, {});
      jest
        .spyOn(prisma, '$transaction')
        .mockImplementation(<T>(fn: (client: PrismaStub) => Promise<T> | T) =>
          Promise.resolve(fn(tx)),
        );

      await service.create('b1', dto, Language.es, { runId: 'run-1', afterCreate });

      expect(afterCreate.mock.calls[0][0]).toBe(tx);
      expect(afterCreate.mock.calls[0][0]).not.toBe(prisma);
      expect(authorService.resolveAuthorIdByName).not.toHaveBeenCalled();
      const data = (prisma.bookVersion.create as jest.Mock).mock.calls[0][0].data as {
        authorId?: string | null;
        status: string;
      };
      expect(data).toMatchObject({ authorId: null, status: 'draft' });
      expect(afterCreate).toHaveBeenCalledTimes(1);
      expect(afterCreate).toHaveBeenCalledWith(expect.anything(), { id: 'v-new' });
    });

    it('passes its own run to the check of languages being translated', async () => {
      const find = prisma.translationRunLanguage.findMany;
      find.mockResolvedValue([]);

      await service.create('b1', dto, Language.es, { runId: 'run-1', afterCreate });

      expect(find).toHaveBeenCalledTimes(1);
      expect(find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            run: expect.objectContaining({ id: { not: 'run-1' } }),
          }) as unknown,
        }),
      );
    });

    it('refuses a language that already has a version with VERSION_EXISTS', async () => {
      (prisma.bookVersion.findFirst as jest.Mock).mockResolvedValue({ id: 'existing' });

      const error = await service
        .create('b1', dto, Language.es, { runId: 'run-1', afterCreate })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(CreateFromRunRejectedError);
      expect(error).toMatchObject({ code: 'VERSION_EXISTS' });
      expect(afterCreate).not.toHaveBeenCalled();
    });

    it('turns any other precondition into CREATE_REJECTED with the text of the service', async () => {
      (prisma.rightsIntake.findUnique as jest.Mock).mockResolvedValue({
        id: 'intake-1',
        targetLanguages: ['en'],
      });

      const error = await service
        .create('b1', dto, Language.es, { runId: 'run-1', afterCreate })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(CreateFromRunRejectedError);
      expect(error).toMatchObject({ code: 'CREATE_REJECTED' });
      expect((error as Error).message).toContain('not in approved target languages');
    });

    it('a 409 of a precondition is not CREATE_REJECTED: it passes on as a step error (Н8)', async () => {
      (prisma.rightsIntake.findUnique as jest.Mock).mockRejectedValue(
        new ConflictException({ code: 'RIGHTS_CLEARANCE_GROUP_MOVED', message: 'moved' }),
      );

      const error = await service
        .create('b1', dto, Language.es, { runId: 'run-1', afterCreate })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error).not.toBeInstanceOf(CreateFromRunRejectedError);
    });

    it('a race on the language index (P2002 bookId) is VERSION_EXISTS too', async () => {
      (prisma.bookVersion.create as jest.Mock).mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
          meta: { modelName: 'BookVersion', target: ['bookId', 'language'] },
        }),
      );

      const error = await service
        .create('b1', dto, Language.es, { runId: 'run-1', afterCreate })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(CreateFromRunRejectedError);
      expect(error).toMatchObject({ code: 'VERSION_EXISTS' });
    });

    it('does not retype the refusals of the manual path', async () => {
      (prisma.bookVersion.findFirst as jest.Mock).mockResolvedValue({ id: 'existing' });

      await expect(service.create('b1', dto, Language.es)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  it('rejects duplicate language per book', async () => {
    (prisma.book.findUnique as jest.Mock).mockResolvedValue({
      id: 'b1',
      rightsIntakeId: 'intake-1',
    });
    (prisma.rightsIntake.findUnique as jest.Mock).mockResolvedValue({
      id: 'intake-1',
      targetLanguages: ['en', 'es'],
    });
    (prisma.bookVersion.findFirst as jest.Mock).mockResolvedValue({ id: 'existing' });
    const dto: CreateBookVersionDto = {
      language: Language.en,
      title: 'T',
      author: 'A',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
    };
    await expect(service.create('b1', dto)).rejects.toBeInstanceOf(BadRequestException);
  });

  /**
   * WP-10.6 (R2-02) + WP-10.9 (R2-03). Phase 6 made rights the only entrance for content: a book
   * without an approved intake gets no versions, and a version gets no language the intake did not
   * clear. Both guards existed and neither was covered — the sanctioned path had 27 tests, the
   * forbidden ones none. The language guard was also written fail-open (`intake?.targetLanguages &&
   * !includes(...)`): a missing intake row or a JSON `null` list turned it off silently.
   */
  describe('creation integrity: the forbidden paths stay closed', () => {
    const dto: CreateBookVersionDto = {
      language: Language.fr,
      title: 'T',
      author: 'A',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
    };

    const arrangeBook = (rightsIntakeId: string | null) => {
      (prisma.book.findUnique as jest.Mock).mockResolvedValue({
        id: 'b1',
        rightsIntakeId,
        currentRightsProfileId: 'profile-1',
        approvedRightsReviewId: 'review-1',
      });
      (prisma.bookVersion.findFirst as jest.Mock).mockResolvedValue(null);
    };

    it('refuses a version for a book without an approved rights clearance', async () => {
      arrangeBook(null);

      await expect(service.create('b1', dto)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.bookVersion.create).not.toHaveBeenCalled();
    });

    it('refuses a language the intake did not clear', async () => {
      arrangeBook('intake-1');
      (prisma.rightsIntake.findUnique as jest.Mock).mockResolvedValue({
        id: 'intake-1',
        targetLanguages: ['en', 'es'],
      });

      await expect(service.create('b1', dto)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.bookVersion.create).not.toHaveBeenCalled();
    });

    it('refuses creation when the referenced intake row is gone (R2-03)', async () => {
      arrangeBook('intake-1');
      (prisma.rightsIntake.findUnique as jest.Mock).mockResolvedValue(null);

      await expect(service.create('b1', dto)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.bookVersion.create).not.toHaveBeenCalled();
    });

    it('refuses creation when the intake carries a JSON null instead of a language list (R2-03)', async () => {
      arrangeBook('intake-1');
      (prisma.rightsIntake.findUnique as jest.Mock).mockResolvedValue({
        id: 'intake-1',
        targetLanguages: null,
      });

      await expect(service.create('b1', dto)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.bookVersion.create).not.toHaveBeenCalled();
    });

    it('refuses creation when the intake cleared no language at all (R2-03)', async () => {
      arrangeBook('intake-1');
      (prisma.rightsIntake.findUnique as jest.Mock).mockResolvedValue({
        id: 'intake-1',
        targetLanguages: [],
      });

      await expect(service.create('b1', dto)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.bookVersion.create).not.toHaveBeenCalled();
    });
  });

  /**
   * WP-10.9 (R1-03). Geo-block rules belong to a version, so a freshly created version has none.
   * Copying `rightsGeoBlockConfigured` from a sibling made the version claim a configuration it
   * does not have, and gate block 6.13 answered with a warning instead of a blocker.
   */
  it('does not inherit the geo-block confirmation from the sibling version', async () => {
    (prisma.book.findUnique as jest.Mock).mockResolvedValue({
      id: 'b1',
      rightsIntakeId: 'intake-1',
      currentRightsProfileId: 'profile-1',
      approvedRightsReviewId: 'review-1',
    });
    (prisma.rightsIntake.findUnique as jest.Mock).mockResolvedValue({
      id: 'intake-1',
      targetLanguages: ['en', 'es'],
    });
    (prisma.bookVersion.findFirst as jest.Mock)
      .mockResolvedValueOnce(null) // duplicate-language check
      .mockResolvedValueOnce({
        id: 'sibling-v',
        primaryCategoryId: null,
        rightsProfileId: 'profile-1',
        approvedRightsReviewId: 'review-1',
        rightsStatus: 'APPROVED',
        rightsAllowedCountryCodes: [],
        rightsBlockedCountryCodes: ['GB'],
        rightsLicenseRequiredCountryCodes: [],
        rightsPendingCountryCodes: [],
        rightsRequiredActions: [],
        rightsGeoBlockRequired: true,
        rightsGeoBlockConfigured: true,
        rightsGeoBlockConfiguredAt: new Date('2026-07-26T10:00:00Z'),
        rightsGeoBlockNotesRu: 'Правила проверены редактором',
      });
    (prisma.bookCategory.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.bookTag.findMany as jest.Mock).mockResolvedValue([]);
    const now = new Date();
    (prisma.bookVersion.create as jest.Mock).mockResolvedValue({
      id: 'new-v',
      bookId: 'b1',
      language: Language.es,
      createdAt: now,
      updatedAt: now,
    });

    await service.create('b1', {
      language: Language.es,
      title: 'T',
      author: 'A',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
    } as CreateBookVersionDto);

    const createArgs = (prisma.bookVersion.create as jest.Mock).mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    // The obligation is inherited, the confirmation is not.
    expect(createArgs.data.rightsGeoBlockRequired).toBe(true);
    expect(createArgs.data.rightsGeoBlockConfigured).toBe(false);
    expect(createArgs.data.rightsGeoBlockConfiguredAt).toBeNull();
    expect(createArgs.data.rightsGeoBlockNotesRu).toBeNull();
    expect(createArgs.data.rightsGeoBlockVerifiedAt).toBeNull();
    expect(createArgs.data.rightsGeoBlockVerifiedByUserId).toBeNull();
  });

  // `T265`: сверка строки версии под замком, до любой записи.
  describe('сверка expectedUpdatedAt', () => {
    const stored = new Date('2026-12-30T10:00:00.000Z');
    const arrange = () => {
      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
        id: 'v1',
        seoId: null,
        status: 'draft',
        description: 'D',
        coverImageUrl: 'https://cdn.example.com/cover.jpg',
        language: Language.en,
        author: 'A',
        slug: 'karamazovy',
        updatedAt: stored,
      } as unknown as BookVersion);
      (prisma.bookVersion.update as jest.Mock).mockClear();
    };

    it('updatedAt другой - 409 RECORD_CHANGED, версия не пишется', async () => {
      arrange();
      const run = service.update(
        'v1',
        { description: 'New' },
        { expectedUpdatedAt: '2026-12-30T09:00:00.000Z' },
      );
      await expect(run).rejects.toBeInstanceOf(ConflictException);
      await expect(run).rejects.toMatchObject({ response: { code: 'RECORD_CHANGED' } });
      expect(prisma.bookVersion.update).not.toHaveBeenCalled();
    });

    it('updatedAt совпал - запись идёт', async () => {
      arrange();
      (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1', seo: null });
      await service.update(
        'v1',
        { description: 'New' },
        { expectedUpdatedAt: '2026-12-30T13:00:00+03:00' },
      );
      expect(prisma.bookVersion.update).toHaveBeenCalledTimes(1);
    });

    it('вместе со сверкой поля меты - 400: у меты своя сверка (PUT seo)', async () => {
      arrange();
      await expect(
        service.update(
          'v1',
          { seoMetaDescription: 'D' },
          { expectedUpdatedAt: stored.toISOString() },
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.update('v1', { seoMetaTitle: 'T' }, { expectedUpdatedAt: stored.toISOString() }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.bookVersion.update).not.toHaveBeenCalled();
    });
  });

  it('updates version and updates existing seo', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      seoId: 10,
      status: 'draft',
      description: 'D',
      coverImageUrl: 'https://cdn.example.com/cover.jpg',
      language: Language.en,
      author: 'A',
      slug: 'karamazovy',
    } as unknown as BookVersion);
    (prisma.seo.update as jest.Mock).mockResolvedValue({ id: 10 });
    const now = new Date();
    (prisma.bookVersion.update as jest.Mock).mockResolvedValue({
      id: 'v1',
      bookId: 'b1',
      language: Language.en,
      title: 'T2',
      author: 'A',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
      referralUrl: null,
      createdAt: now,
      updatedAt: now,
      seoId: 10,
      seo: { metaTitle: 'New', metaDescription: null },
    });
    const updateDto: UpdateBookVersionDto = { title: 'T2', seoMetaTitle: 'New' };
    const res = await service.update('v1', updateDto);
    expect(res.title).toBe('T2');
    expect(prisma.seo.update).toHaveBeenCalled();
  });

  /**
   * Json-колонки версии (`characters`, `quotes`, `faq`, `themes`, `alternativeTitles`,
   * `symbols`) идут в базу через узел границы `toJsonInput`: DTO описывает их классами,
   * а Prisma принимает только `InputJsonValue`. Сторож смотрит на аргументы вызова, а не
   * на возврат метода: подстановка там не видна ни по одному полю ответа.
   */
  it('передаёт Json-колонки версии в запись как есть', async () => {
    arrangeUpdateWithJsonColumns();

    await service.update('v1', {
      characters: [{ name: 'Alyosha', description: 'youngest brother' }],
      quotes: [{ text: 'Beauty is a fearful thing', author: 'Dostoevsky' }],
      faq: [{ question: 'Genre?', answer: 'Novel' }],
      themes: ['faith', 'guilt'],
      alternativeTitles: ['The Karamazov Brothers'],
      symbols: [{ title: 'The seed', description: 'rebirth' }],
    });

    const args = (prisma.bookVersion.update as jest.Mock).mock
      .calls[0][0] as Prisma.BookVersionUpdateArgs;
    expect(args.data.characters).toEqual([{ name: 'Alyosha', description: 'youngest brother' }]);
    expect(args.data.quotes).toEqual([{ text: 'Beauty is a fearful thing', author: 'Dostoevsky' }]);
    expect(args.data.faq).toEqual([{ question: 'Genre?', answer: 'Novel' }]);
    expect(args.data.themes).toEqual(['faith', 'guilt']);
    expect(args.data.alternativeTitles).toEqual(['The Karamazov Brothers']);
    expect(args.data.symbols).toEqual([{ title: 'The seed', description: 'rebirth' }]);
  });

  /**
   * `null` в Json-колонке означает «очистить», и очищается она `DbNull` — тем же SQL NULL,
   * что лежит у никогда не заполнявшихся строк. Иначе «очищено» и «не заполняли» разойдутся
   * в фильтрах по Json при неотличимом для читателя ответе. Это не теоретический случай:
   * админка шлёт `null` на каждом сохранении пустого списка
   * (`books-front/.../BookForm/buildVersionRequest.ts`), пустого массива она не шлёт никогда.
   * До типизации DTO (`LEGACY-181`) поля были `any`, и такой запрос падал 500-м.
   */
  it('очищает Json-колонку через DbNull, если в правке пришёл null', async () => {
    arrangeUpdateWithJsonColumns();

    await service.update('v1', {
      characters: null as unknown as undefined,
      themes: ['faith'],
    });

    const args = (prisma.bookVersion.update as jest.Mock).mock
      .calls[0][0] as Prisma.BookVersionUpdateArgs;
    expect(args.data.characters).toBe(Prisma.DbNull);
    expect(args.data.themes).toEqual(['faith']);
  });

  /**
   * Поля нет в правке — колонка не трогается вовсе: ключ в `data` не попадает. Разница с `null`
   * принципиальна, поэтому у неё свой случай: подстановка `undefined` вместо отсутствия ключа
   * работала бы одинаково у Prisma, но стёрла бы границу между «не трогай» и «очисти».
   */
  it('не трогает Json-колонку, которой нет в правке', async () => {
    arrangeUpdateWithJsonColumns();

    await service.update('v1', { themes: ['faith'] });

    const args = (prisma.bookVersion.update as jest.Mock).mock
      .calls[0][0] as Prisma.BookVersionUpdateArgs;
    expect(args.data).not.toHaveProperty('characters');
    expect(args.data.themes).toEqual(['faith']);
  });

  /**
   * Черновик наполняется по частям, и версия заводится с тем, что уже введено: колонки в схеме
   * обязательные, поэтому незаполненное описание и обложка ложатся пустой строкой. Наружу такая
   * оболочка не уходит — версия создаётся черновиком, а публикацию закрывает блокер гейта
   * `VERSION_CONTENT_INCOMPLETE`.
   */
  it('creates a version without description and cover image', async () => {
    arrangeSimpleCreate();

    await service.create('b1', {
      language: Language.en,
      title: 'T',
      author: 'A',
      type: BookType.text,
      isFree: true,
    });

    const createArgs = (prisma.bookVersion.create as jest.Mock).mock
      .calls[0][0] as Prisma.BookVersionCreateArgs;
    expect(createArgs.data.description).toBe('');
    expect(createArgs.data.coverImageUrl).toBe('');
    // LEGACY-267: до 08.09.2026 в схеме у `status` стоял `@default(published)`, и без явного
    // черновика пустая оболочка попала бы в публичную выдачу сразу, минуя гейт. Умолчание
    // схемы починено, но полагаться на него по-прежнему нельзя — отсюда явный `status: 'draft'`.
    expect(createArgs.data.status).toBe('draft');
  });

  /** Послабление касается только черновика: у живой карточки заполненное поле не стирается. */
  it('refuses to empty the description of a published version', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'published',
      description: 'D',
      coverImageUrl: 'https://cdn.example.com/cover.jpg',
      seoId: null,
    } as unknown as BookVersion);

    await expect(service.update('v1', { description: '   ' })).rejects.toThrow(/description/);
    await expect(service.update('v1', { description: '   ' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.bookVersion.update).not.toHaveBeenCalled();
  });

  it('refuses to empty the cover image of a published version', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'published',
      description: 'D',
      coverImageUrl: 'https://cdn.example.com/cover.jpg',
      seoId: null,
    } as unknown as BookVersion);

    await expect(service.update('v1', { coverImageUrl: '' })).rejects.toThrow(/coverImageUrl/);
    expect(prisma.bookVersion.update).not.toHaveBeenCalled();
  });

  /**
   * Запрет — про опустошение, а не про наполненность вообще. Опубликованные версии с пустым
   * описанием в базе возможны (блокер гейта появился позже них, ADR-008), и требование
   * наполненности от всякой правки заперло бы у такой карточки слаг и SEO.
   */
  it('lets an unrelated field be edited on a published version whose description is already empty', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'published',
      description: '',
      coverImageUrl: 'https://cdn.example.com/cover.jpg',
      seoId: null,
    } as unknown as BookVersion);
    const now = new Date();
    (prisma.bookVersion.update as jest.Mock).mockResolvedValue({
      id: 'v1',
      bookId: 'b1',
      language: Language.en,
      title: 'T',
      author: 'A',
      description: '',
      coverImageUrl: 'https://cdn.example.com/cover.jpg',
      type: BookType.text,
      isFree: false,
      referralUrl: null,
      createdAt: now,
      updatedAt: now,
      seoId: null,
      seo: null,
    });

    await service.update('v1', { isFree: false });

    expect(prisma.bookVersion.update).toHaveBeenCalled();
  });

  it('names both fields when the edit clears the description and the cover at once', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'published',
      description: 'D',
      coverImageUrl: 'https://cdn.example.com/cover.jpg',
      seoId: null,
    } as unknown as BookVersion);

    await expect(service.update('v1', { description: '', coverImageUrl: '' })).rejects.toThrow(
      /description and coverImageUrl/,
    );
  });

  /**
   * Описание приходит из визуального редактора: пустой абзац — это пустое описание, хотя строка
   * непустая. Иначе запрет обходится подстановкой `<p></p>`, и читатель видит карточку без текста.
   */
  it('treats an empty paragraph as an empty description', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'published',
      description: '<p>Роман</p>',
      coverImageUrl: 'https://cdn.example.com/cover.jpg',
      seoId: null,
    } as unknown as BookVersion);

    await expect(service.update('v1', { description: '<p>&nbsp;</p>' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.bookVersion.update).not.toHaveBeenCalled();
  });

  it('lets a published version keep a description, replacing it with another one', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'published',
      description: '<p>Роман</p>',
      coverImageUrl: 'https://cdn.example.com/cover.jpg',
      seoId: null,
    } as unknown as BookVersion);
    (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1' } as BookVersion);

    await service.update('v1', { description: '<p>Другой текст</p>' });

    const updateArgs = (prisma.bookVersion.update as jest.Mock).mock
      .calls[0][0] as Prisma.BookVersionUpdateArgs;
    expect(updateArgs.data.description).toBe('<p>Другой текст</p>');
    // Правка ничего не стирает, поэтому условие на статус в запись не добавляется.
    expect(updateArgs.where).toEqual({ id: 'v1' });
  });

  it('sends an empty field to a published version whose field is already empty', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'published',
      description: '',
      coverImageUrl: 'https://cdn.example.com/cover.jpg',
      seoId: null,
    } as unknown as BookVersion);
    (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1' } as BookVersion);

    await service.update('v1', { description: '', title: 'Новое название' });

    expect(prisma.bookVersion.update).toHaveBeenCalled();
    const updateArgs = (prisma.bookVersion.update as jest.Mock).mock
      .calls[0][0] as Prisma.BookVersionUpdateArgs;
    expect(updateArgs.where).toEqual({ id: 'v1' });
  });

  /**
   * Прочитанный статус к моменту записи может устареть: параллельный `publish` строку не держит.
   * Поэтому стирающая правка пишется с условием на статус, а не только после проверки в памяти.
   */
  it('writes a clearing edit only while the version is still a draft', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'draft',
      description: 'D',
      coverImageUrl: 'https://cdn.example.com/cover.jpg',
      seoId: null,
    } as unknown as BookVersion);
    (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1' } as BookVersion);

    await service.update('v1', { description: '' });

    const updateArgs = (prisma.bookVersion.update as jest.Mock).mock
      .calls[0][0] as Prisma.BookVersionUpdateArgs;
    expect(updateArgs.where).toEqual({ id: 'v1', status: 'draft' });
  });

  /**
   * F09-5 (решение `F09 | F09-5 круг 1` S9): отметка `usage` ключей `main_description` считается по
   * принятому описанию — после коммита правки и только когда описание сменилось.
   */
  describe('SEO usage of the description (S9)', () => {
    const stored = {
      id: 'v1',
      status: 'published',
      description: '<p>Роман</p>',
      coverImageUrl: 'https://cdn.example.com/cover.jpg',
      seoId: null,
      title: 'Роман',
      author: 'Автор',
      alternativeTitles: ['Другое'],
    } as unknown as BookVersion;

    beforeEach(() => {
      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue(stored);
      (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1' } as BookVersion);
      (prisma.seo.create as jest.Mock).mockResolvedValue({ id: 9 });
    });

    it('a changed description refreshes once, after the transaction committed', async () => {
      const events: string[] = [];
      const run = clearanceLock.service.runInLockedClearance.bind(clearanceLock.service);
      jest.spyOn(clearanceLock.service, 'runInLockedClearance').mockImplementationOnce((async (
        id: string,
        fn: (tx: unknown) => Promise<unknown>,
      ) => {
        const result: unknown = await run(id, fn as never);
        events.push('commit');
        return result;
      }) as never);
      seoUsage.refreshQuietly.mockImplementation(() => {
        events.push('refresh');
        return Promise.resolve();
      });

      await service.update('v1', { description: '<p>Другой текст</p>' });

      expect(seoUsage.refreshQuietly).toHaveBeenCalledTimes(1);
      expect(seoUsage.refreshQuietly).toHaveBeenCalledWith('v1', 'main_description');
      expect(events).toEqual(['commit', 'refresh']);
    });

    it.each([
      ['the same description', { description: '<p>Роман</p>' }],
      ['the same names', { title: 'Роман', author: 'Автор', alternativeTitles: ['Другое'] }],
      ['no description and no names in the edit', { isFree: true }],
    ])('%s - no refresh', async (_, dto) => {
      await service.update('v1', dto);
      expect(prisma.bookVersion.update).toHaveBeenCalledTimes(1);
      expect(seoUsage.refreshQuietly).toHaveBeenCalledTimes(0);
      expect(seoUsage.refreshAllSoon).toHaveBeenCalledTimes(0);
    });

    // Решение `F09 | F09-5 круг 7`: слова названия и автора в «найден» — пересчёт всех разделов.
    it.each([
      ['title', { title: 'Новое название' }],
      ['author', { author: 'Другой автор' }],
      ['alternative titles', { alternativeTitles: ['Третье'] }],
      ['title and description', { title: 'Новое', description: '<p>Другой текст</p>' }],
    ])('a changed %s refreshes every section once', async (_, dto) => {
      await service.update('v1', dto);
      expect(seoUsage.refreshAllSoon).toHaveBeenCalledTimes(1);
      expect(seoUsage.refreshAllSoon).toHaveBeenCalledWith('v1');
      expect(seoUsage.refreshQuietly).toHaveBeenCalledTimes(0);
    });

    // `F09-9` п.9: мета версии — текст раздела `main_meta`.
    it.each([
      ['title', { seoMetaTitle: 'Роман' }, [['v1', 'main_meta']]],
      ['description', { seoMetaDescription: 'О романе' }, [['v1', 'main_meta']]],
      [
        'title erased with null',
        { seoMetaTitle: null as unknown as string },
        [['v1', 'main_meta']],
      ],
      ['title erased', { seoMetaTitle: '' }, [['v1', 'main_meta']]],
      [
        'title and the version description',
        { seoMetaTitle: 'Роман', description: '<p>Другой текст</p>' },
        [
          ['v1', 'main_description'],
          ['v1', 'main_meta'],
        ],
      ],
    ])('the meta %s refreshes main_meta', async (_, dto, calls) => {
      await service.update('v1', dto);
      expect(seoUsage.refreshQuietly.mock.calls).toEqual(calls);
      expect(seoUsage.refreshAllSoon).toHaveBeenCalledTimes(0);
    });

    it('a write that failed refreshes nothing', async () => {
      (prisma.bookVersion.update as jest.Mock).mockRejectedValue(
        Object.assign(new Error('Record to update not found'), { code: 'P2025' }),
      );
      await expect(
        service.update('v1', { description: '<p>Другой текст</p>' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(seoUsage.refreshQuietly).toHaveBeenCalledTimes(0);
    });
  });

  it('answers 400, not 500, when the version was published mid-edit', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'draft',
      description: 'D',
      coverImageUrl: 'https://cdn.example.com/cover.jpg',
      seoId: null,
    } as unknown as BookVersion);
    (prisma.bookVersion.update as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Record to update not found'), { code: 'P2025' }),
    );

    await expect(service.update('v1', { description: '' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('lets a draft be saved with an empty description', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'draft',
      description: 'D',
      coverImageUrl: 'https://cdn.example.com/cover.jpg',
      seoId: null,
    } as unknown as BookVersion);
    const now = new Date();
    (prisma.bookVersion.update as jest.Mock).mockResolvedValue({
      id: 'v1',
      bookId: 'b1',
      language: Language.en,
      title: 'T',
      author: 'A',
      description: '',
      coverImageUrl: '',
      type: BookType.text,
      isFree: true,
      referralUrl: null,
      createdAt: now,
      updatedAt: now,
      seoId: null,
      seo: null,
    });

    await service.update('v1', { description: '', coverImageUrl: '' });

    const updateArgs = (prisma.bookVersion.update as jest.Mock).mock
      .calls[0][0] as Prisma.BookVersionUpdateArgs;
    expect(updateArgs.data.description).toBe('');
    expect(updateArgs.data.coverImageUrl).toBe('');
  });

  it('throws NotFound on update missing', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue(null);
    const updateDto: UpdateBookVersionDto = { title: 'X' };
    await expect(service.update('missing', updateDto)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('creates version without seo fragment', async () => {
    (prisma.book.findUnique as jest.Mock).mockResolvedValue({
      id: 'b1',
      rightsIntakeId: 'intake-1',
      currentRightsProfileId: 'profile-1',
      approvedRightsReviewId: 'review-1',
    });
    (prisma.rightsIntake.findUnique as jest.Mock).mockResolvedValue({
      id: 'intake-1',
      targetLanguages: ['en', 'es'],
    });
    (prisma.bookVersion.findFirst as jest.Mock).mockResolvedValue(null);
    const now = new Date();
    (prisma.bookVersion.create as jest.Mock).mockResolvedValue({
      id: 'v2',
      bookId: 'b1',
      language: Language.es,
      title: 'R',
      author: 'A',
      description: 'DR',
      coverImageUrl: 'u2',
      type: BookType.text,
      isFree: false,
      referralUrl: null,
      createdAt: now,
      updatedAt: now,
      seoId: undefined,
      seo: null,
    });
    const dto: CreateBookVersionDto = {
      language: Language.es,
      title: 'R',
      author: 'A',
      description: 'DR',
      coverImageUrl: 'u2',
      type: BookType.text,
      isFree: false,
    };
    const res = await service.create('b1', dto);
    expect(res.seo).toBeNull();
    expect(prisma.seo.create).not.toHaveBeenCalled();
  });

  it('removes version and cleans up the dead redirect on its own slug (LEGACY-395)', async () => {
    const now = new Date();
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v3',
      bookId: 'b1',
      language: Language.en,
      title: 'T',
      author: 'A',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
      referralUrl: null,
      createdAt: now,
      updatedAt: now,
      seoId: undefined,
    });
    (prisma.bookVersion.delete as jest.Mock).mockResolvedValue({
      id: 'v3',
      bookId: 'b1',
      language: Language.en,
      slug: 'karamazovy-brothers',
      title: 'T',
      author: 'A',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
      referralUrl: null,
      createdAt: now,
      updatedAt: now,
      seoId: undefined,
      seo: null,
    });
    // Ни другой живой версии с этим слагом, ни чьего-то `Book.slug` — адрес
    // мёртв, уборка идёт.
    (prisma.bookVersion.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.book.findFirst as jest.Mock).mockResolvedValue(null);

    const res = await service.remove('v3', 'admin-1');

    expect(res.id).toBe('v3');
    expect(prisma.bookVersion.delete).toHaveBeenCalled();
    expect(prisma.bookVersion.findFirst).toHaveBeenCalledWith({
      where: {
        slug: 'karamazovy-brothers',
        status: 'published',
        language: { in: Object.values(Language) },
      },
      select: { id: true },
    });
    expect(prisma.book.findFirst).toHaveBeenCalledWith({
      where: { slug: 'karamazovy-brothers' },
      select: { id: true },
    });
    // Мёртв во всех языках сразу — уборка на весь набор, а не только на
    // язык удалённой версии (LEGACY-395, находка второго круга ревью).
    expect(slugRedirects.cleanupDeadRedirects).toHaveBeenCalledWith(
      'book',
      Object.values(Language),
      'karamazovy-brothers',
      prisma,
    );
  });

  /**
   * `LEGACY-015`, пачка `T19`. Парное к `VERSION_PUBLISHED` и `VERSION_UNPUBLISHED`:
   * без него последнее, что журнал знает о стёртой версии, — что она опубликована.
   * Признака `cascade` у прямого маршрута нет — он отличает удаление книги
   * (решение арбитра 20.09.2026).
   */
  it('records VERSION_DELETED without the cascade mark on the direct route', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({ id: 'v1' });
    (prisma.bookVersion.delete as jest.Mock).mockResolvedValue({
      id: 'v1',
      bookId: 'b1',
      language: 'ru',
      status: 'published',
      slug: null,
      seo: null,
      publishedAt: new Date('2026-09-01T00:00:00.000Z'),
      rightsLicenseIds: ['lic-A'],
      rightsLicenseCoverageStatus: 'FULL',
      rightsLicenseCheckedAt: new Date('2026-09-02T00:00:00.000Z'),
      rightsLicenseUncoveredCountryCodes: [],
    });

    await service.remove('v1', 'admin-1');

    expect(adminAudit.record).toHaveBeenCalledTimes(1);
    expect(adminAudit.record.mock.calls[0][1]).toEqual({
      action: 'VERSION_DELETED',
      targetType: 'BOOK_VERSION',
      targetId: 'v1',
      actorUserId: 'admin-1',
      // Состав снимка — тот же, что у `VERSION_PUBLISHED` и `VERSION_UNPUBLISHED`
      // (требование ревью 20.09.2026, `LEGACY-180`). Признака `cascade` нет:
      // это прямой маршрут, а не удаление книги.
      payload: {
        bookId: 'b1',
        language: 'ru',
        status: 'published',
        publishedAt: '2026-09-01T00:00:00.000Z',
        rightsLicenseIds: ['lic-A'],
        rightsLicenseCoverageStatus: 'FULL',
        rightsLicenseCheckedAt: '2026-09-02T00:00:00.000Z',
        rightsLicenseUncoveredCountryCodes: [],
      },
    });
  });

  it('writes nothing to the log when the version does not exist', async () => {
    // Существование читается замком строки (`FOR UPDATE`, `T55c`), а не `findUnique`.
    prisma.$queryRaw.mockResolvedValueOnce([]);

    await expect(service.remove('missing', 'admin-1')).rejects.toThrow(NotFoundException);
    expect(adminAudit.record).not.toHaveBeenCalled();
    expect(prisma.bookVersion.delete).not.toHaveBeenCalled();
  });

  it('does not clean up the redirect when the dying slug is still a live Book.slug (LEGACY-395)', async () => {
    const now = new Date();
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v4',
      bookId: 'b1',
      language: Language.en,
      slug: 'karamazovy-brothers',
      createdAt: now,
      updatedAt: now,
    });
    (prisma.bookVersion.delete as jest.Mock).mockResolvedValue({
      id: 'v4',
      bookId: 'b1',
      language: Language.en,
      slug: 'karamazovy-brothers',
      createdAt: now,
      updatedAt: now,
      seo: null,
    });
    // Ни одной живой версии с этим слагом нигде, но другая книга держит его
    // как базовый — старый редирект на него по-прежнему верен, снимать нельзя.
    (prisma.bookVersion.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.book.findFirst as jest.Mock).mockResolvedValue({ id: 'other-book' });

    await service.remove('v4', 'admin-1');

    expect(slugRedirects.cleanupDeadRedirects).not.toHaveBeenCalled();
  });

  it('does not clean up the redirect when another live published version in a different language still holds the slug (LEGACY-395)', async () => {
    const now = new Date();
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v5',
      bookId: 'b1',
      language: Language.en,
      slug: 'karamazovy-brothers',
      createdAt: now,
      updatedAt: now,
    });
    (prisma.bookVersion.delete as jest.Mock).mockResolvedValue({
      id: 'v5',
      bookId: 'b1',
      language: Language.en,
      slug: 'karamazovy-brothers',
      createdAt: now,
      updatedAt: now,
      seo: null,
    });
    // `@@unique([language, slug])` не мешает версии другой книги на другом
    // языке держать тот же слаг — `getOverview` находит её без фильтра
    // по языку и оживляет адрес и в `en` тоже. `Book.slug` в этом случае
    // проверять уже не нужно.
    (prisma.bookVersion.findFirst as jest.Mock).mockResolvedValue({ id: 'ru-version' });

    await service.remove('v5', 'admin-1');

    expect(prisma.book.findFirst).not.toHaveBeenCalled();
    expect(slugRedirects.cleanupDeadRedirects).not.toHaveBeenCalled();
  });

  it('list applies Accept-Language when language not specified', async () => {
    const now = new Date();
    (prisma.bookVersion.findMany as jest.Mock).mockResolvedValueOnce([
      {
        id: 'v-en',
        bookId: 'b1',
        language: Language.en,
        title: 'T',
        author: 'A',
        description: 'D',
        coverImageUrl: 'u',
        type: BookType.text,
        isFree: true,
        referralUrl: null,
        createdAt: now,
        updatedAt: now,
        seoId: undefined,
        seo: null,
        status: 'published',
        publishedAt: now,
      },
      {
        id: 'v-es',
        bookId: 'b1',
        language: Language.es,
        title: 'T',
        author: 'A',
        description: 'D',
        coverImageUrl: 'u',
        type: BookType.text,
        isFree: true,
        referralUrl: null,
        createdAt: now,
        updatedAt: now,
        seoId: undefined,
        seo: null,
        status: 'published',
        publishedAt: now,
      },
    ]);

    const list = await service.list('b1', {}, 'es, fr;q=0.8');
    expect(list).toHaveLength(1);
    expect(list[0].language).toBe(Language.es);
  });

  it('getPublic throws NotFound for draft', async () => {
    (prisma.bookVersion.findFirst as jest.Mock).mockResolvedValue(null);
    await expect(service.getPublic('v-draft')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('publish calls publication gate and unpublish does not', async () => {
    const now = new Date();
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({ id: 'v1' });
    (prisma.bookVersion.update as jest.Mock)
      .mockResolvedValueOnce({ id: 'v1', status: 'published', publishedAt: now })
      .mockResolvedValueOnce({ id: 'v1', status: 'draft', publishedAt: null });

    const pub = await service.publish('v1', 'admin-7');
    expect(pub.status).toBe('published');
    // WP-H: публикация обязана звать гейт полной стадией — послабления стадии подготовки
    // до этого пути не доходят.
    expect(gateService.assertVersionCanPublish).toHaveBeenCalledWith('v1', 'PUBLICATION');

    const unpub = await service.unpublish('v1', 'admin-1');
    expect(unpub.status).toBe('draft');
    // unpublish should NOT call publication gate
    expect(gateService.assertVersionCanPublish).toHaveBeenCalledTimes(1);
  });

  /**
   * WP-D.4: публикация — жёсткий выход из окна наполнения черновика. Слепок фиксируется
   * в той же транзакции, что и смена статуса, иначе окно осталось бы открытым.
   */
  it('publish fixes the content hash baseline in the same transaction', async () => {
    const now = new Date();
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({ id: 'v1' });
    (prisma.bookVersion.update as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'published',
      publishedAt: now,
    });

    await service.publish('v1', 'admin-7');

    expect(finalizeBaselineOnPublish).toHaveBeenCalledWith('v1', null, prisma);
  });

  // F08-1 (R2): гейт отказал — версия не опубликована, и `firstPublishedAt` мира книги не ставится.
  it('publish не ставит firstPublishedAt миру книги, когда гейт отказал', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({ id: 'v1' });
    gateService.assertVersionCanPublish.mockRejectedValue(new BadRequestException('blocked'));

    await expect(service.publish('v1', 'admin-7')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('publish does not fix the baseline when the gate blocks', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({ id: 'v1' });
    gateService.assertVersionCanPublish.mockRejectedValue(new BadRequestException('blocked'));

    await expect(service.publish('v1', 'admin-7')).rejects.toBeInstanceOf(BadRequestException);
    expect(finalizeBaselineOnPublish).not.toHaveBeenCalled();
  });

  it('unpublish does not reopen the draft fill window', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({ id: 'v1' });
    (prisma.bookVersion.update as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'draft',
      publishedAt: null,
    });

    await service.unpublish('v1', 'admin-1');

    expect(finalizeBaselineOnPublish).not.toHaveBeenCalled();
  });

  /**
   * LEGACY-180. Решение владельца процесса (12.09.2026): снятие с публикации обнуляет
   * лицензионный снимок, который `publish` пишет вместе со статусом. Решение арбитра
   * того же дня: обнуление и событие снятия идут одной транзакцией, снимок уходит
   * в `payload` события (ADR-009), а версия, не несущая ни статуса `published`, ни даты
   * публикации, под правку не попадает вовсе - её снимок принадлежит интейку.
   */
  describe('unpublish clears the rights license snapshot', () => {
    const publishedSnapshot = {
      id: 'v1',
      status: 'published' as const,
      publishedAt: new Date('2026-09-01T10:00:00.000Z'),
      rightsLicenseIds: ['lic-A', 'lic-B'],
      rightsLicenseCoverageStatus: 'COVERED',
      rightsLicenseCheckedAt: new Date('2026-09-01T09:59:00.000Z'),
      rightsLicenseUncoveredCountryCodes: ['BR'],
      rightsLicenseAttributionTextRu: 'Издано по лицензии',
      seo: null,
    };

    it('nulls the five columns and records the audit event through the transaction client', async () => {
      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue(publishedSnapshot);
      const txUpdate = jest
        .fn()
        .mockResolvedValue({ id: 'v1', status: 'draft', publishedAt: null });
      // Чтение под замком отдаёт **другой** снимок, чем чтение до транзакции: ровно так
      // выглядит встречный `publish`, успевший перезаписать пять колонок. Событие обязано
      // назвать то, что эта запись затирает, то есть замкнутый снимок.
      const txQueryRaw = jest.fn().mockResolvedValue([
        {
          status: 'published',
          publishedAt: new Date('2026-09-02T10:00:00.000Z'),
          rightsLicenseIds: ['lic-C'],
          rightsLicenseCoverageStatus: 'PARTIAL',
          rightsLicenseCheckedAt: new Date('2026-09-02T09:59:00.000Z'),
          rightsLicenseUncoveredCountryCodes: ['MX'],
        },
      ]);
      const txClient = {
        bookVersion: { update: txUpdate, findUnique: noAutoText() },
        $executeRaw: jest.fn().mockResolvedValue(0),
        $queryRaw: txQueryRaw,
      };
      let transactionOptions: unknown;
      jest
        .spyOn(prisma, '$transaction')
        .mockImplementationOnce((fn: (tx: unknown) => unknown, options?: unknown) => {
          transactionOptions = options;
          return Promise.resolve(fn(txClient));
        });

      const result = await service.unpublish('v1', 'admin-7');

      expect(result.status).toBe('draft');
      // Счётчик рядом с проверкой аргументов: без него вторая запись, возвращающая
      // поля обратно, оставила бы спеку зелёной (L-005).
      expect(txUpdate).toHaveBeenCalledTimes(1);
      expect(txUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          // Условие стоит в самой записи: снимок версии, которая не публиковалась,
          // принадлежит интейку, и снятие его не касается.
          where: { id: 'v1', OR: [{ status: 'published' }, { publishedAt: { not: null } }] },
          data: expect.objectContaining({
            status: 'draft',
            publishedAt: null,
            rightsLicenseIds: Prisma.DbNull,
            rightsLicenseCoverageStatus: null,
            rightsLicenseCheckedAt: null,
            rightsLicenseUncoveredCountryCodes: Prisma.DbNull,
          }),
        }),
      );
      // Снимок обязан пережить обнуление колонок: после этой записи ответить,
      // на что опиралась публикация, больше нечем (ADR-009).
      // Первым аргументом писателя обязан прийти именно `tx`: запись, ушедшая корневым
      // клиентом, переживёт откат своей операции (`LEGACY-036`).
      expect(adminAudit.record).toHaveBeenCalledTimes(1);
      expect(adminAudit.record).toHaveBeenCalledWith(txClient, {
        action: AdminAuditAction.VERSION_UNPUBLISHED,
        targetType: AdminAuditTargetType.BOOK_VERSION,
        targetId: 'v1',
        actorUserId: 'admin-7',
        payload: {
          publishedAt: '2026-09-02T10:00:00.000Z',
          rightsLicenseIds: ['lic-C'],
          rightsLicenseCoverageStatus: 'PARTIAL',
          rightsLicenseCheckedAt: '2026-09-02T09:59:00.000Z',
          rightsLicenseUncoveredCountryCodes: ['MX'],
        },
      });
      // Замок берётся первым оператором транзакции и именно на этой строке.
      expect(txQueryRaw).toHaveBeenCalledTimes(1);
      const lockSql = (txQueryRaw.mock.calls[0][0] as { strings?: string[] } & string[]).join('');
      expect(lockSql).toContain('FOR UPDATE');
      // Границы транзакции заданы: замок строки без дедлайна держит её до конца пула.
      expect(transactionOptions).toEqual({ timeout: 30_000, maxWait: 10_000 });
      // Обе записи идут клиентом транзакции, а не корневым `this.prisma`:
      // событие, пережившее откат своей операции, - это `LEGACY-036`.
      expect(prisma.bookVersion.update).not.toHaveBeenCalled();
      expect(prisma.adminAuditEvent.create).not.toHaveBeenCalled();
    });

    /**
     * `try` накрывает только транзакцию. Пересчёт таксономий идёт **после** неё, и его отказ
     * обязан выйти наружу, а не быть выданным за «снимать нечего»: транзакция к этому моменту
     * уже закоммичена, версия снята, а ответ `200` с перечитанной версией утверждал бы, что
     * ничего не произошло. Код отказа взят тот же самый — `P2025`, иначе ветка его и не ловит.
     */
    it('does not swallow a post-transaction failure as "nothing to unpublish"', async () => {
      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue(publishedSnapshot);
      const txUpdate = jest
        .fn()
        .mockResolvedValue({ id: 'v1', status: 'draft', publishedAt: null });
      const txQueryRaw = jest.fn().mockResolvedValue([
        {
          status: 'published',
          publishedAt: new Date('2026-09-01T10:00:00.000Z'),
          rightsLicenseIds: ['lic-A'],
          rightsLicenseCoverageStatus: 'COVERED',
          rightsLicenseCheckedAt: new Date('2026-09-01T09:59:00.000Z'),
          rightsLicenseUncoveredCountryCodes: [],
        },
      ]);
      jest.spyOn(prisma, '$transaction').mockImplementationOnce((fn: (tx: unknown) => unknown) =>
        Promise.resolve(
          fn({
            bookVersion: { update: txUpdate, findUnique: noAutoText() },
            $executeRaw: jest.fn().mockResolvedValue(0),
            $queryRaw: txQueryRaw,
          }),
        ),
      );

      const afterCommitFailure = new Prisma.PrismaClientKnownRequestError('gone', {
        code: 'P2025',
        clientVersion: 'test',
      });
      const withTaxonomy = new BookVersionService(
        prisma as unknown as PrismaService,
        gateService as unknown as PublicationGateService,
        mockRightsContentHashService,
        { assertAccess: jest.fn() } as unknown as GeoBlockRuleService,
        licenseCoverageService as unknown as RightsLicenseCoverageService,
        rightsClaimsService as unknown as RightsClaimsService,
        rightsRecheckService as unknown as RightsRecheckService,
        {
          evaluateVersion: jest.fn().mockResolvedValue({ lawyerReviewRequired: false }),
        } as unknown as RightsLawyerReviewService,
        geoIpCountryService as unknown as GeoIpCountryService,
        {
          record: jest.fn().mockResolvedValue(undefined),
          recordBaseSlugChange: jest.fn().mockResolvedValue(undefined),
          resolve: jest.fn().mockResolvedValue(null),
          releaseBookSlug: jest.fn().mockResolvedValue(undefined),
        } as unknown as SlugRedirectService,
        adminAudit as unknown as AdminAuditService,
        clearanceLock.service,
        authorService as unknown as AuthorService,
        rightsProfileService as unknown as RightsProfileService,
        seoUsage as unknown as SeoUsageService,
        new TerritoryRegionAggregationService(),
        {
          // Отказ **однократный**: иначе тест проходил бы и при широком обработчике —
          // проглоченный отказ первого вызова просто повторился бы вторым.
          recomputeForBookVersion: jest
            .fn()
            .mockRejectedValueOnce(afterCommitFailure)
            .mockResolvedValue(undefined),
        } as unknown as TaxonomyIndexabilityService,
      );

      await expect(withTaxonomy.unpublish('v1', 'admin-7')).rejects.toBe(afterCommitFailure);
      // Гашение состоялось: отказ пришёл уже после коммита, и выдавать его за «нечего
      // снимать» нельзя.
      expect(txUpdate).toHaveBeenCalledTimes(1);
      expect(adminAudit.record).toHaveBeenCalledTimes(1);
    });

    /**
     * Краевой случай 1: версия создана из утверждённого интейка сразу черновиком
     * (`rights-book-creation.service.ts`) и никогда не публиковалась. Условие в `where`
     * такую строку не находит, Prisma отдаёт `P2025` - версия возвращается как есть,
     * снимок интейка цел, события нет.
     */
    it('keeps the snapshot of a draft that was never published', async () => {
      const intakeDraft = {
        ...publishedSnapshot,
        status: 'draft' as const,
        publishedAt: null,
      };
      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue(intakeDraft);
      // Настоящая ошибка драйвера, а не объект с полем `code`: ветка распознаёт отказ
      // через `instanceof`, и подделка её бы не прошла (`LEGACY-194`, STYLE_GUIDE §8).
      const notFound = new Prisma.PrismaClientKnownRequestError('Record to update not found.', {
        code: 'P2025',
        clientVersion: 'test',
      });
      const txUpdate = jest.fn().mockRejectedValue(notFound);
      const txQueryRaw = jest.fn().mockResolvedValue([
        {
          status: 'draft',
          publishedAt: null,
          rightsLicenseIds: ['lic-A', 'lic-B'],
          rightsLicenseCoverageStatus: 'COVERED',
          rightsLicenseCheckedAt: new Date('2026-09-01T09:59:00.000Z'),
          rightsLicenseUncoveredCountryCodes: ['BR'],
        },
      ]);
      jest.spyOn(prisma, '$transaction').mockImplementationOnce((fn: (tx: unknown) => unknown) =>
        Promise.resolve(
          fn({
            bookVersion: { update: txUpdate, findUnique: noAutoText() },
            $executeRaw: jest.fn().mockResolvedValue(0),
            $queryRaw: txQueryRaw,
          }),
        ),
      );

      const result = await service.unpublish('v1', 'admin-7');

      // Версия перечитывается: отдать прочитанное до транзакции значило бы назвать
      // опубликованной строку, состояние которой к этому моменту уже другое.
      expect(prisma.bookVersion.findUnique).toHaveBeenCalledTimes(2);
      expect(result.rightsLicenseCoverageStatus).toBe('COVERED');
      expect(adminAudit.record).not.toHaveBeenCalled();
    });

    /**
     * Краевой случай 2: черновик с непустой датой публикации - именно его оставляет
     * второй путь снятия с публикации (`rights-claims.service.ts`, блокировка
     * по претензии: пишет только `status`). Второй дизъюнкт условия впускает такую
     * строку, и снимок у неё обнуляется.
     */
    it('clears the snapshot of a draft that still carries publishedAt', async () => {
      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
        ...publishedSnapshot,
        status: 'draft' as const,
      });
      const txUpdate = jest
        .fn()
        .mockResolvedValue({ id: 'v1', status: 'draft', publishedAt: null });
      const txQueryRaw = jest.fn().mockResolvedValue([
        {
          status: 'draft',
          publishedAt: new Date('2026-09-01T10:00:00.000Z'),
          rightsLicenseIds: ['lic-A'],
          rightsLicenseCoverageStatus: 'COVERED',
          rightsLicenseCheckedAt: new Date('2026-09-01T09:59:00.000Z'),
          rightsLicenseUncoveredCountryCodes: [],
        },
      ]);
      jest.spyOn(prisma, '$transaction').mockImplementationOnce((fn: (tx: unknown) => unknown) =>
        Promise.resolve(
          fn({
            bookVersion: { update: txUpdate, findUnique: noAutoText() },
            $executeRaw: jest.fn().mockResolvedValue(0),
            $queryRaw: txQueryRaw,
          }),
        ),
      );

      await service.unpublish('v1', 'admin-7');

      const where = (txUpdate.mock.calls[0][0] as { where: { OR: unknown[] } }).where;
      expect(where.OR).toContainEqual({ publishedAt: { not: null } });
      expect(adminAudit.record).toHaveBeenCalledTimes(1);
    });

    /**
     * Версию удалили между чтением до транзакции и замком строки: снимать нечего
     * и событие писать не о чем. Отказ тот же, что у чтения выше, - 404.
     */
    it('answers 404 when the version is gone by the time the row is locked', async () => {
      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue(publishedSnapshot);
      const txUpdate = jest.fn();
      jest.spyOn(prisma, '$transaction').mockImplementationOnce((fn: (tx: unknown) => unknown) =>
        Promise.resolve(
          fn({
            bookVersion: { update: txUpdate, findUnique: noAutoText() },
            $executeRaw: jest.fn().mockResolvedValue(0),
            $queryRaw: jest.fn().mockResolvedValue([]),
          }),
        ),
      );

      await expect(service.unpublish('v1', 'admin-7')).rejects.toBeInstanceOf(NotFoundException);
      expect(txUpdate).not.toHaveBeenCalled();
      expect(adminAudit.record).not.toHaveBeenCalled();
    });
  });

  /**
   * Гейт читает версию до транзакции, и между вердиктом и записью её успевает опустошить чужая
   * правка. Поэтому условие на непустое содержимое стоит и в самой записи — его проверяет база.
   */
  it('publishes only while the description and the cover are not empty', async () => {
    const now = new Date();
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'draft',
    } as BookVersion);
    (prisma.bookVersion.update as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'published',
      publishedAt: now,
    } as BookVersion);

    await service.publish('v1', 'admin-7');

    const updateArgs = (prisma.bookVersion.update as jest.Mock).mock
      .calls[0][0] as Prisma.BookVersionUpdateArgs;
    expect(updateArgs.where).toEqual({
      id: 'v1',
      description: { not: '' },
      coverImageUrl: { not: '' },
    });
  });

  it('answers 400, not 500, when the version was emptied between the gate and the write', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'draft',
    } as BookVersion);
    (prisma.bookVersion.update as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Record to update not found'), { code: 'P2025' }),
    );

    await expect(service.publish('v1', 'admin-7')).rejects.toBeInstanceOf(BadRequestException);
  });

  /**
   * `LEGACY-015`. Парное событие к `VERSION_UNPUBLISHED`. До 20.09.2026 журнал не молчал,
   * а врал: снятие с публикации записано, публикации нет, и по журналу версия снята
   * с публикации, которой не случалось.
   *
   * Тест смотрит на клиент, которым событие записано, и на содержимое `payload`:
   * запись корневым клиентом переживает откат своей транзакции (`LEGACY-036`), а payload
   * обязан назвать тот самый снимок, который записан этим же оператором, — иначе две
   * половины истории версии читаются двумя разными выборками.
   */
  it('текст модели лёг после вердикта гейта: под замком публикация отказывает AUTO_TEXT_NOT_READ и не пишет (T184)', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'draft',
    } as BookVersion);
    const txUpdate = jest.fn();
    const txQueryRaw = jest.fn().mockResolvedValue([
      {
        status: 'draft',
        publishedAt: null,
        rightsLicenseIds: null,
        rightsLicenseCoverageStatus: null,
        rightsLicenseCheckedAt: null,
        rightsLicenseUncoveredCountryCodes: null,
      },
    ]);
    const marks = jest.fn().mockResolvedValue({
      summaryAutoTextAt: new Date('2026-11-12T10:00:01.000Z'),
      summaryReadAt: new Date('2026-11-12T10:00:00.000Z'),
      analysisAutoTextAt: null,
      analysisReadAt: null,
    });
    jest
      .spyOn(prisma, '$transaction')
      .mockImplementationOnce((fn: (tx: unknown) => unknown) =>
        Promise.resolve(
          fn({ bookVersion: { update: txUpdate, findUnique: marks }, $queryRaw: txQueryRaw }),
        ),
      );

    const error: unknown = await service.publish('v1', 'admin-7').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toMatchObject({
      code: 'RIGHTS_PUBLICATION_BLOCKED',
      blockingReasons: [{ code: 'AUTO_TEXT_NOT_READ', details: { kinds: ['summary'] } }],
    });
    expect(marks).toHaveBeenCalledTimes(1);
    expect(marks).toHaveBeenCalledWith({
      where: { id: 'v1' },
      select: {
        summaryAutoTextAt: true,
        summaryReadAt: true,
        analysisAutoTextAt: true,
        analysisReadAt: true,
      },
    });
    expect(txUpdate).not.toHaveBeenCalled();
    expect(adminAudit.record).not.toHaveBeenCalled();
  });

  it('публикация пишет VERSION_PUBLISHED клиентом транзакции со снимком лицензий (LEGACY-015)', async () => {
    const publishedAt = new Date('2026-09-20T10:00:00.000Z');
    const checkedAt = new Date('2026-09-20T09:59:00.000Z');
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'draft',
    } as BookVersion);
    licenseCoverageService.evaluateVersionCoverage.mockResolvedValue({
      status: 'PARTIAL',
      checkedAt: checkedAt.toISOString(),
      requiredCountryCodes: ['BR'],
      coveredCountryCodes: [],
      uncoveredCountryCodes: ['BR'],
      countries: [],
      licenseIds: ['lic-A'],
      blockers: [],
      warnings: [],
      attributionTextsRu: [],
    });
    const txUpdate = jest.fn().mockResolvedValue({
      id: 'v1',
      status: 'published',
      publishedAt,
      rightsLicenseIds: ['lic-A'],
      rightsLicenseCoverageStatus: 'PARTIAL',
      rightsLicenseCheckedAt: checkedAt,
      rightsLicenseUncoveredCountryCodes: ['BR'],
      seo: null,
    });
    // Замок отдаёт прежнее состояние: версия была черновиком, значит публикация
    // состояние меняет и событие ей положено.
    const txQueryRaw = jest.fn().mockResolvedValue([
      {
        status: 'draft',
        publishedAt: null,
        rightsLicenseIds: null,
        rightsLicenseCoverageStatus: null,
        rightsLicenseCheckedAt: null,
        rightsLicenseUncoveredCountryCodes: null,
      },
    ]);
    const txExecuteRaw = jest.fn().mockResolvedValue(0);
    const txClient = {
      bookVersion: { update: txUpdate, findUnique: noAutoText() },
      $executeRaw: txExecuteRaw,
      $queryRaw: txQueryRaw,
    };
    let transactionOptions: unknown;
    jest
      .spyOn(prisma, '$transaction')
      .mockImplementationOnce((fn: (tx: unknown) => unknown, options?: unknown) => {
        transactionOptions = options;
        return Promise.resolve(fn(txClient));
      });

    await service.publish('v1', 'admin-7');

    // Замок берётся первым оператором транзакции и именно на этой строке: без него
    // две встречные публикации обе прочитали бы `draft` и обе записали бы событие.
    expect(txQueryRaw).toHaveBeenCalledTimes(1);
    const lockSql = (txQueryRaw.mock.calls[0][0] as { strings?: string[] } & string[]).join('');
    expect(lockSql).toContain('FOR UPDATE');
    // Границы транзакции заданы: замок строки без дедлайна держит её до конца пула,
    // а внутри ещё и пересчёт слепка по всем главам версии (`L-020`).
    expect(transactionOptions).toEqual({ timeout: 30_000, maxWait: 10_000 });

    // Счётчик рядом с проверкой аргументов (`L-005`): вторая запись события оставила бы
    // спеку зелёной, а журнал утверждал бы две публикации подряд.
    expect(adminAudit.record).toHaveBeenCalledTimes(1);
    expect(adminAudit.record).toHaveBeenCalledWith(txClient, {
      action: AdminAuditAction.VERSION_PUBLISHED,
      targetType: AdminAuditTargetType.BOOK_VERSION,
      targetId: 'v1',
      actorUserId: 'admin-7',
      payload: {
        publishedAt: '2026-09-20T10:00:00.000Z',
        rightsLicenseIds: ['lic-A'],
        rightsLicenseCoverageStatus: 'PARTIAL',
        rightsLicenseCheckedAt: '2026-09-20T09:59:00.000Z',
        rightsLicenseUncoveredCountryCodes: ['BR'],
      },
    });
    // Запись идёт клиентом транзакции, а не корневым `this.prisma`.
    expect(prisma.adminAuditEvent.create).not.toHaveBeenCalled();
    expect(prisma.bookVersion.update).not.toHaveBeenCalled();

    // F08-1 (решение арбитра `F08 | F08-1` R2): `firstPublishedAt` сущностям мира книги — сырым
    // `UPDATE` клиентом транзакции (без сдвига `updatedAt`), только публичным и ещё без отметки.
    expect(txExecuteRaw).toHaveBeenCalledTimes(1);
    const [stampSql, ...stampValues] = txExecuteRaw.mock.calls[0] as [string[], ...unknown[]];
    const stampText = stampSql.join('?');
    expect(stampText).toContain('UPDATE "BookWorldEntity" SET "firstPublishedAt"');
    expect(stampText).toContain('"firstPublishedAt" IS NULL');
    expect(stampText).not.toContain('updatedAt');
    expect(stampValues).toContain('v1');
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  /**
   * `LEGACY-015`, инвариант «событие = изменение состояния». Повторная публикация уже
   * опубликованной версии состояние не меняет, и второй строки в журнале быть не должно:
   * иначе на вопрос «когда эту версию опубликовали» журнал отдаёт столько ответов,
   * сколько раз нажали кнопку, — ровно та ложь, ради устранения которой заход и делался.
   */
  it('повторная публикация уже опубликованной версии второго события не пишет (LEGACY-015)', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'published',
    } as BookVersion);
    const txUpdate = jest.fn().mockResolvedValue({
      id: 'v1',
      status: 'published',
      publishedAt: new Date('2026-09-20T11:00:00.000Z'),
      rightsLicenseIds: [],
      rightsLicenseCoverageStatus: 'NOT_REQUIRED',
      rightsLicenseCheckedAt: new Date('2026-09-20T11:00:00.000Z'),
      rightsLicenseUncoveredCountryCodes: [],
      seo: null,
    });
    // Замок отдаёт уже опубликованную версию — то самое состояние, в котором
    // публиковать нечего.
    const txQueryRaw = jest.fn().mockResolvedValue([
      {
        status: 'published',
        publishedAt: new Date('2026-09-20T10:00:00.000Z'),
        rightsLicenseIds: [],
        rightsLicenseCoverageStatus: 'NOT_REQUIRED',
        rightsLicenseCheckedAt: new Date('2026-09-20T09:59:00.000Z'),
        rightsLicenseUncoveredCountryCodes: [],
      },
    ]);
    const txClient = {
      bookVersion: { update: txUpdate, findUnique: noAutoText() },
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: txQueryRaw,
    };
    jest
      .spyOn(prisma, '$transaction')
      .mockImplementationOnce((fn: (tx: unknown) => unknown) => Promise.resolve(fn(txClient)));

    await service.publish('v1', 'admin-7');

    // Сама запись как шла, так и идёт: ответ маршрута этой правкой не менялся.
    expect(txUpdate).toHaveBeenCalledTimes(1);
    expect(adminAudit.record).not.toHaveBeenCalled();
  });

  /**
   * Обратная сторона предыдущего теста и вторая половина решения арбитра 20.09.2026.
   * Повторная публикация переписывает лицензионный снимок **физически**: отозвали лицензию,
   * купили другую, нажали «Опубликовать» — прежние значения исчезают. Без события на этот
   * случай на вопрос «на чём стояла выдача до сегодня» не ответит ни строка версии
   * (значение затёрто), ни журнал (`ADR-009`), а `VERSION_UNPUBLISHED` той же версии
   * назвал бы уже другую лицензию.
   */
  it('повторная публикация со сменой покрытия пишет событие с новым снимком (LEGACY-015)', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
      id: 'v1',
      status: 'published',
    } as BookVersion);
    licenseCoverageService.evaluateVersionCoverage.mockResolvedValue({
      status: 'COVERED',
      checkedAt: new Date('2026-09-25T09:59:00.000Z').toISOString(),
      requiredCountryCodes: ['BR'],
      coveredCountryCodes: ['BR'],
      uncoveredCountryCodes: [],
      countries: [],
      licenseIds: ['lic-B'],
      blockers: [],
      warnings: [],
      attributionTextsRu: [],
    });
    const txUpdate = jest.fn().mockResolvedValue({
      id: 'v1',
      status: 'published',
      publishedAt: new Date('2026-09-25T10:00:00.000Z'),
      rightsLicenseIds: ['lic-B'],
      rightsLicenseCoverageStatus: 'COVERED',
      rightsLicenseCheckedAt: new Date('2026-09-25T09:59:00.000Z'),
      rightsLicenseUncoveredCountryCodes: [],
      seo: null,
    });
    // Под замком лежит прежнее покрытие — та самая отозванная лицензия.
    const txQueryRaw = jest.fn().mockResolvedValue([
      {
        status: 'published',
        publishedAt: new Date('2026-09-20T10:00:00.000Z'),
        rightsLicenseIds: ['lic-A'],
        rightsLicenseCoverageStatus: 'PARTIAL',
        rightsLicenseCheckedAt: new Date('2026-09-20T09:59:00.000Z'),
        rightsLicenseUncoveredCountryCodes: ['BR'],
      },
    ]);
    const txClient = {
      bookVersion: { update: txUpdate, findUnique: noAutoText() },
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: txQueryRaw,
    };
    jest
      .spyOn(prisma, '$transaction')
      .mockImplementationOnce((fn: (tx: unknown) => unknown) => Promise.resolve(fn(txClient)));

    await service.publish('v1', 'admin-7');

    // `payload` называет **новый** снимок: прежний лежит в предыдущей строке журнала,
    // и вместе они дают историю версии целиком.
    expect(adminAudit.record).toHaveBeenCalledTimes(1);
    expect(adminAudit.record).toHaveBeenCalledWith(txClient, {
      action: AdminAuditAction.VERSION_PUBLISHED,
      targetType: AdminAuditTargetType.BOOK_VERSION,
      targetId: 'v1',
      actorUserId: 'admin-7',
      payload: {
        publishedAt: '2026-09-25T10:00:00.000Z',
        rightsLicenseIds: ['lic-B'],
        rightsLicenseCoverageStatus: 'COVERED',
        rightsLicenseCheckedAt: '2026-09-25T09:59:00.000Z',
        rightsLicenseUncoveredCountryCodes: [],
      },
    });
  });

  it('заблокированная гейтом публикация события не пишет (LEGACY-015)', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({ id: 'v1' });
    gateService.assertVersionCanPublish.mockRejectedValue(new BadRequestException('blocked'));

    await expect(service.publish('v1', 'admin-7')).rejects.toBeInstanceOf(BadRequestException);

    // Инвариант «событие = изменение состояния»: публикации не было, значит и строки
    // о ней быть не должно.
    expect(adminAudit.record).not.toHaveBeenCalled();
  });

  it('publish throws if gate blocks', async () => {
    (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({ id: 'v1' });
    gateService.assertVersionCanPublish.mockRejectedValue(
      new BadRequestException({
        message: 'Publication blocked by rights gate',
        code: 'RIGHTS_PUBLICATION_BLOCKED',
        canPublish: false,
        blockingReasons: [
          { code: 'MISSING_RIGHTS_PROFILE', severity: 'BLOCKER', messageRu: 'test' },
        ],
        warnings: [],
      }),
    );

    await expect(service.publish('v1', 'admin-7')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.bookVersion.update).not.toHaveBeenCalled();
  });

  it('listAdmin ignores status filter (returns drafts too)', async () => {
    const now = new Date();
    (prisma.bookVersion.findMany as jest.Mock).mockResolvedValue([
      { id: 'v-pub', status: 'published', createdAt: now, updatedAt: now },
      { id: 'v-draft', status: 'draft', createdAt: now, updatedAt: now },
    ]);
    const res = await service.listAdmin('b1', {});
    expect(res.map((r) => r.id)).toEqual(['v-pub', 'v-draft']);
  });

  it('copies categories and tags from sibling version if exists', async () => {
    (prisma.book.findUnique as jest.Mock).mockResolvedValue({
      id: 'b1',
      rightsIntakeId: 'intake-1',
      currentRightsProfileId: 'profile-1',
      approvedRightsReviewId: 'review-1',
    });
    (prisma.rightsIntake.findUnique as jest.Mock).mockResolvedValue({
      id: 'intake-1',
      targetLanguages: ['en', 'es'],
    });

    const mockFindFirst = prisma.bookVersion.findFirst as jest.Mock;
    mockFindFirst
      .mockResolvedValueOnce(null) // for duplicate check
      .mockResolvedValueOnce({
        id: 'sibling-v',
        primaryCategoryId: 'cat-sibling',
        rightsProfileId: 'profile-1',
        approvedRightsReviewId: 'review-1',
        rightsStatus: 'APPROVED',
        rightsAllowedCountryCodes: ['US'],
        rightsBlockedCountryCodes: [],
        rightsLicenseRequiredCountryCodes: [],
        rightsPendingCountryCodes: [],
        rightsRequiredActions: [],
        rightsGeoBlockRequired: false,
        rightsGeoBlockConfigured: false,
        rightsGeoBlockConfiguredAt: null,
        rightsGeoBlockNotesRu: null,
      });

    (prisma.bookCategory.findMany as jest.Mock).mockResolvedValue([{ categoryId: 'cat1' }]);
    (prisma.bookTag.findMany as jest.Mock).mockResolvedValue([{ tagId: 'tag1' }]);

    const now = new Date();
    (prisma.bookVersion.create as jest.Mock).mockResolvedValue({
      id: 'new-v',
      bookId: 'b1',
      language: Language.es,
      title: 'T',
      author: 'A',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
      createdAt: now,
      updatedAt: now,
      primaryCategoryId: 'cat-sibling',
    });

    const dto: CreateBookVersionDto = {
      language: Language.es,
      title: 'T',
      author: 'A',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
    };

    const res = await service.create('b1', dto);

    expect(res.id).toBe('new-v');
    expect(res.primaryCategoryId).toBe('cat-sibling');
    expect(prisma.bookCategory.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({
            bookVersionId: 'new-v',
            categoryId: 'cat1',
          }),
        ]),
      }),
    );
    expect(prisma.bookTag.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({
            bookVersionId: 'new-v',
            tagId: 'tag1',
          }),
        ]),
      }),
    );
  });

  /**
   * Запись слага версии проверяет то же правило, что подсказка админки
   * (`findVersionSlugConflict`): слаг другой книги — 400, свой — нет. Своя книга берётся
   * с сервера (маршрут при создании, строка версии при правке), проверка идёт под
   * транзакционным замком слага, а при правке — только при смене слага.
   */
  describe('version slug on write: conflict rule, own book, lock', () => {
    // Замок языка книги (`F05-4b`) - тоже `pg_advisory_xact_lock`, но с ключом «книга:язык».
    const slugLocks = () =>
      (prisma.$queryRaw.mock.calls as [readonly string[], ...unknown[]][]).filter(
        ([parts, ...values]) =>
          parts.join('?').includes('pg_advisory_xact_lock') && !values.includes('b1:en'),
      );

    const arrangeCurrentWithBook = (slug: string | null) =>
      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
        id: 'v1',
        bookId: 'b1',
        seoId: null,
        status: 'draft',
        description: 'D',
        coverImageUrl: 'https://cdn.example.com/cover.jpg',
        language: Language.en,
        author: 'A',
        slug,
      } as unknown as BookVersion);

    const createDto = (slug?: string): CreateBookVersionDto => ({
      language: Language.en,
      ...(slug ? { slug } : {}),
      title: 'T',
      author: 'A',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
    });

    it('update: a new slug is checked under the slug lock, own book from the version row', async () => {
      arrangeCurrentWithBook('old');
      (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1', seo: null });
      // Ключи замков (`hashtext`) отдаёт база; здесь их подставляет стенд.
      const baseQueryRaw = prisma.$queryRaw.getMockImplementation() as (
        ...call: unknown[]
      ) => Promise<unknown>;
      prisma.$queryRaw.mockImplementation((parts: readonly string[], ...values: unknown[]) =>
        parts.join('?').includes('unnest')
          ? Promise.resolve([{ key: 5 }, { key: 9 }])
          : baseQueryRaw(parts, ...values),
      );

      await service.update('v1', { slug: 'hamlet' });

      // `LEGACY-437`: запирается и прежний слаг — он становится старым адресом; порядок отсортирован.
      const keyQueries = (
        prisma.$queryRaw.mock.calls as [readonly string[], ...unknown[]][]
      ).filter(([parts]) => parts.join('?').includes('unnest'));
      expect(keyQueries).toHaveLength(1);
      expect(keyQueries[0].slice(1)).toEqual([['hamlet', 'old']]);
      expect(slugLocks().map((call) => call.slice(1))).toEqual([
        [831_427_005, 5],
        [831_427_005, 9],
      ]);
      expect(prisma.bookVersion.findFirst).toHaveBeenCalledWith({
        where: { slug: 'hamlet', language: Language.en, NOT: { id: 'v1' } },
        select: { bookId: true },
      });
      expect(prisma.book.findFirst).toHaveBeenCalledWith({
        where: { slug: 'hamlet', NOT: { id: 'b1' } },
        select: { id: true },
      });
      expect(prisma.bookVersion.update).toHaveBeenCalledTimes(1);
    });

    it('remove: takes no slug lock; liveness and cleanup go last, under the shared redirect lock (LEGACY-488, T221)', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([{ id: 'v1' }]);
      (prisma.bookVersion.delete as jest.Mock).mockResolvedValue({
        id: 'v1',
        bookId: 'b1',
        language: Language.en,
        slug: 'hamlet',
        seo: null,
      });
      (prisma.bookVersion.findFirst as jest.Mock).mockResolvedValue({ id: 'other' });

      await service.remove('v1', 'admin-1');

      // Замок слага после строки версии давал тройной 40P01 с созданием версии и удалением
      // книги (блокер круга 3, решение арбитра `T221 | LEGACY-488`).
      expect(slugLocks()).toHaveLength(0);
      expect(slugRedirects.cleanupDeadBookSlugs).toHaveBeenCalledTimes(1);
      expect(slugRedirects.cleanupDeadBookSlugs).toHaveBeenCalledWith(['hamlet'], prisma, 'b1');
      const cleanupAt = slugRedirects.cleanupDeadBookSlugs.mock.invocationCallOrder[0];
      for (const earlier of [prisma.bookVersion.delete as jest.Mock, adminAudit.record]) {
        expect(earlier.mock.invocationCallOrder[0]).toBeLessThan(cleanupAt);
      }
      // Живость читается внутри уборки, а не до неё.
      expect(
        (prisma.bookVersion.findFirst as jest.Mock).mock.invocationCallOrder[0],
      ).toBeGreaterThan(cleanupAt);
    });

    it('remove: a version without a slug cleans nothing', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([{ id: 'v1' }]);
      (prisma.bookVersion.delete as jest.Mock).mockResolvedValue({
        id: 'v1',
        bookId: 'b1',
        language: Language.en,
        slug: null,
        seo: null,
      });

      await service.remove('v1', 'admin-1');

      expect(slugLocks()).toHaveLength(0);
      expect(slugRedirects.cleanupDeadBookSlugs).not.toHaveBeenCalled();
    });

    it('update: the kept slug is not checked and takes no lock', async () => {
      arrangeCurrentWithBook('hamlet');
      (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1', seo: null });

      await service.update('v1', { slug: 'hamlet', title: 'T2' });

      expect(slugLocks()).toHaveLength(0);
      expect(prisma.book.findFirst).not.toHaveBeenCalled();
      expect(prisma.bookVersion.update).toHaveBeenCalledTimes(1);
    });

    it('update: the kept slug longer than the limit passes, a changed one is refused (LEGACY-437)', async () => {
      const longSlug = 'a'.repeat(101);
      arrangeCurrentWithBook(longSlug);
      (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1', seo: null });

      await service.update('v1', { slug: longSlug, title: 'T2' });
      expect(prisma.bookVersion.update).toHaveBeenCalledTimes(1);

      await expect(
        service.update('v1', { slug: 'b'.repeat(101), seoMetaTitle: 'Meta' }),
      ).rejects.toThrow(SLUG_MAX_LENGTH_MESSAGE);
      expect(prisma.bookVersion.update).toHaveBeenCalledTimes(1);
      // Отказ до любой записи: `Seo` под замком не пишется.
      expect(prisma.seo.create).not.toHaveBeenCalled();
      expect(prisma.seo.update).not.toHaveBeenCalled();
    });

    it('update: the kept slug of any format passes, a changed one off the format is refused (T220)', async () => {
      arrangeCurrentWithBook('Old_Slug');
      (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1', seo: null });

      await service.update('v1', { slug: 'Old_Slug', title: 'T2' });
      expect(prisma.bookVersion.update).toHaveBeenCalledTimes(1);

      await expect(
        service.update('v1', { slug: 'New Slug', seoMetaTitle: 'Meta' }),
      ).rejects.toThrow(SLUG_REGEX_README);
      await expect(service.update('v1', { slug: '', seoMetaTitle: 'Meta' })).rejects.toThrow(
        SLUG_REGEX_README,
      );
      expect(prisma.bookVersion.update).toHaveBeenCalledTimes(1);
      expect(prisma.seo.create).not.toHaveBeenCalled();
      expect(prisma.seo.update).not.toHaveBeenCalled();
    });

    it('update: an empty author or a blank title is refused only when changed (T220)', async () => {
      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
        id: 'v1',
        bookId: 'b1',
        seoId: null,
        status: 'draft',
        description: 'D',
        coverImageUrl: 'https://cdn.example.com/cover.jpg',
        language: Language.en,
        author: '',
        title: '  ',
        slug: 'hamlet',
      } as unknown as BookVersion);
      (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1', seo: null });

      // Хранимые значения, отправленные назад как есть, — не отказ.
      await service.update('v1', { author: '', title: '  ' });
      expect(prisma.bookVersion.update).toHaveBeenCalledTimes(1);

      await expect(service.update('v1', { author: '   ' })).rejects.toThrow(
        VERSION_AUTHOR_EMPTY_MESSAGE,
      );
      await expect(service.update('v1', { title: ' a ' })).rejects.toThrow(
        VERSION_TITLE_TOO_SHORT_MESSAGE,
      );
      expect(prisma.bookVersion.update).toHaveBeenCalledTimes(1);

      // Граница: ровно два символа без краевых пробелов проходят; изменённое значение пишется обрезанным,
      // как в `POST` — автор с краевыми пробелами иначе терял бы привязку.
      await service.update('v1', { title: ' ab ', author: ' J.K. Rowling ' });
      expect(prisma.bookVersion.update).toHaveBeenCalledTimes(2);
      expect((prisma.bookVersion.update as jest.Mock).mock.calls[1][0].data).toMatchObject({
        title: 'ab',
        author: 'J.K. Rowling',
      });
      // Хранимое значение не обрезается: `'  '` ушло в запись как есть.
      expect((prisma.bookVersion.update as jest.Mock).mock.calls[0][0].data).toMatchObject({
        title: '  ',
        author: '',
      });
    });

    it('update: a changed slug is propagated to other languages after the version is written (LEGACY-488)', async () => {
      arrangeCurrentWithBook('old');
      (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1', seo: null });

      await service.update('v1', { slug: 'hamlet' });

      expect(slugRedirects.propagateBookSlugChange).toHaveBeenCalledTimes(1);
      expect(slugRedirects.propagateBookSlugChange).toHaveBeenCalledWith(
        { bookId: 'b1', language: Language.en, oldSlug: 'old', newSlug: 'hamlet' },
        expect.anything(),
      );
      expect((prisma.bookVersion.update as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
        slugRedirects.propagateBookSlugChange.mock.invocationCallOrder[0],
      );
    });

    it('update: the address history is written last, after the version and the staleness check (T221)', async () => {
      arrangeCurrentWithBook('old');
      (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1', seo: null });

      await service.update('v1', { slug: 'hamlet', title: 'Hamlet' });

      // Под записью истории — общий замок книжных редиректов: после него запирать можно только
      // строки `SlugRedirect` (решение арбитра `T221 | LEGACY-488`).
      const staleness = (
        mockRightsContentHashService as unknown as { checkVersionStaleness: jest.Mock }
      ).checkVersionStaleness;
      expect(staleness).toHaveBeenCalledTimes(1);
      expect(slugRedirects.record).toHaveBeenCalledTimes(1);
      expect(slugRedirects.record).toHaveBeenCalledWith(
        expect.objectContaining({
          entityType: 'book',
          bookId: 'b1',
          oldSlug: 'old',
          newSlug: 'hamlet',
        }),
        prisma,
      );
      const recordOrder = slugRedirects.record.mock.invocationCallOrder[0];
      expect((prisma.bookVersion.update as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
        recordOrder,
      );
      expect(staleness.mock.invocationCallOrder[0]).toBeLessThan(recordOrder);
      expect(recordOrder).toBeLessThan(
        slugRedirects.propagateBookSlugChange.mock.invocationCallOrder[0],
      );
    });

    it('update: the first slug of a version is released last, after the version is written (T221)', async () => {
      arrangeCurrentWithBook(null);
      (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1', seo: null });

      await service.update('v1', { slug: 'hamlet', title: 'Hamlet' });

      expect(slugRedirects.releaseBookSlug).toHaveBeenCalledTimes(1);
      const releaseOrder = slugRedirects.releaseBookSlug.mock.invocationCallOrder[0];
      expect((prisma.bookVersion.update as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
        releaseOrder,
      );
      expect(
        (mockRightsContentHashService.checkVersionStaleness as jest.Mock).mock
          .invocationCallOrder[0],
      ).toBeLessThan(releaseOrder);
    });

    it('update: the kept slug is not propagated (LEGACY-488)', async () => {
      arrangeCurrentWithBook('hamlet');
      (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1', seo: null });

      await service.update('v1', { slug: 'hamlet', title: 'T2' });

      expect(slugRedirects.propagateBookSlugChange).not.toHaveBeenCalled();
    });

    it('update: another book is refused with its own text and nothing is written', async () => {
      arrangeCurrentWithBook('old');
      (prisma.book.findFirst as jest.Mock).mockResolvedValueOnce({ id: 'b2' });

      await expect(service.update('v1', { slug: 'hamlet' })).rejects.toThrow('another book');
      expect(prisma.bookVersion.update).not.toHaveBeenCalled();
    });

    /** Сырые запросы к старым адресам (`"SlugRedirect"`) — их держатели одним оператором. */
    const redirectQueries = () =>
      (prisma.$queryRaw.mock.calls as [readonly string[], ...unknown[]][]).filter(([parts]) =>
        parts.join('?').includes('"SlugRedirect"'),
      );

    it('update: an old address of another book in any language is refused as another book (LEGACY-437)', async () => {
      arrangeCurrentWithBook('old');
      oldAddressHolders.mockResolvedValue([{ bookId: 'b2' }]);

      await expect(service.update('v1', { slug: 'hamlet' })).rejects.toThrow('another book');
      expect(redirectQueries()).toHaveLength(1);
      expect(redirectQueries()[0]).toContain('hamlet');
      expect(prisma.bookVersion.update).not.toHaveBeenCalled();
      expect(slugRedirects.record).not.toHaveBeenCalled();
    });

    it('create: an old address of another book is refused too (LEGACY-437)', async () => {
      arrangeSimpleCreate();
      oldAddressHolders.mockResolvedValue([{ bookId: 'b2' }]);

      await expect(service.create('b1', createDto('hamlet'))).rejects.toThrow('another book');
      expect(redirectQueries()).toHaveLength(1);
      expect(prisma.bookVersion.create).not.toHaveBeenCalled();
    });

    it('update: the own book goes into the old-address query as the excluded holder (LEGACY-437)', async () => {
      arrangeCurrentWithBook('old');
      (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1', seo: null });

      await service.update('v1', { slug: 'hamlet' });

      expect(redirectQueries()).toHaveLength(1);
      expect(redirectQueries()[0]).toContain('b1');
      expect(prisma.bookVersion.update).toHaveBeenCalledTimes(1);
    });

    it('update: a version of the same language keeps the old text', async () => {
      arrangeCurrentWithBook('old');
      (prisma.bookVersion.findFirst as jest.Mock).mockResolvedValueOnce({
        bookId: 'b2',
        language: Language.en,
      });

      await expect(service.update('v1', { slug: 'hamlet' })).rejects.toThrow(
        'Slug is already used by another version in this language',
      );
      expect(prisma.bookVersion.update).not.toHaveBeenCalled();
    });

    it('create: the slug is checked for the book of the route, with the explicit deadline', async () => {
      arrangeSimpleCreate();
      const transaction = jest.spyOn(prisma, '$transaction');

      await service.create('b1', createDto('hamlet'));

      expect(slugLocks()).toHaveLength(1);
      expect(prisma.book.findFirst).toHaveBeenCalledWith({
        where: { slug: 'hamlet', NOT: { id: 'b1' } },
        select: { id: true },
      });
      expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
        timeout: 30_000,
        maxWait: 10_000,
      });
    });

    it('create: the leftover redirect is released last, after the version is written (T221)', async () => {
      arrangeSimpleCreate();

      await service.create('b1', createDto('hamlet'));

      expect(slugRedirects.releaseBookSlug).toHaveBeenCalledTimes(1);
      expect(slugRedirects.releaseBookSlug).toHaveBeenCalledWith('hamlet', expect.anything());
      const releaseOrder = slugRedirects.releaseBookSlug.mock.invocationCallOrder[0];
      expect((prisma.bookVersion.create as jest.Mock).mock.invocationCallOrder.at(-1)).toBeLessThan(
        releaseOrder,
      );
      expect(
        (
          mockRightsContentHashService.initializeVersionBaseline as jest.Mock
        ).mock.invocationCallOrder.at(-1),
      ).toBeLessThan(releaseOrder);
    });

    it('create: without a slug there is no check and no lock', async () => {
      arrangeSimpleCreate();

      await service.create('b1', createDto());

      expect(slugLocks()).toHaveLength(0);
      expect(prisma.book.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('getRightsDashboard', () => {
    it('throws NotFoundException when version does not exist', async () => {
      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue(null);
      await expect(service.getRightsDashboard('missing')).rejects.toThrow(NotFoundException);
    });

    it('returns dashboard for version without clearance', async () => {
      const mockVersion = {
        id: 'v1',
        bookId: 'b1',
        language: 'en',
        type: 'text',
        status: 'draft',
        title: 'Title',
        rightsProfileId: null,
        approvedRightsReviewId: null,
        rightsStatus: null,
        rightsGeoBlockRequired: false,
        rightsGeoBlockConfigured: false,
        rightsGeoBlockConfiguredAt: null,
        rightsGeoBlockNotesRu: null,
        rightsContentHash: null,
        rightsContentHashAlgorithmVersion: null,
        rightsContentHashCalculatedAt: null,
        rightsRecheckRequired: false,
        rightsStaleDetectedAt: null,
        rightsStaleReasonCode: null,
        rightsStaleReasonRu: null,
        book: {
          id: 'b1',
          slug: 'slug-b1',
          rightsIntakeId: null,
          currentRightsProfileId: null,
          approvedRightsReviewId: null,
          rightsCreatedAt: null,
        },
      };

      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue(mockVersion);
      (prisma.bookVersion.findMany as jest.Mock).mockResolvedValue([mockVersion]);
      (gateService.checkVersionCanPublish as jest.Mock).mockResolvedValue({
        canPublish: false,
        blockingReasons: [{ code: 'NO_CLEARANCE', messageRu: 'No clearance' }],
        warnings: [],
      });
      (mockRightsContentHashService.checkVersionStaleness as jest.Mock).mockResolvedValue({
        matchesBaseline: false,
        recheckRequired: false,
      });

      const res = await service.getRightsDashboard('v1');
      expect(res.book.id).toBe('b1');
      expect(res.currentVersion.id).toBe('v1');
      expect(res.summary.hasClearance).toBe(false);
      expect(res.summary.canPublishCurrentVersion).toBe(false);
      expect(res.summary.publicationGate).toBe('BLOCK');
      // Phase 16: a version with no claims reports zeroed claim metrics, never undefined.
      expect(res.claims).toEqual([]);
      expect(res.summary.claimsCount).toBe(0);
      expect(res.summary.activeClaimsCount).toBe(0);
      expect(res.summary.hasWorldwideClaimBlock).toBe(false);
      expect(res.currentVersion.rightsClaimBlockActive).toBe(false);
    });

    it('warns in the dashboard when geo-block is mandatory but the country source is gone (WP-1.2а)', async () => {
      const mockVersion = {
        id: 'v1',
        bookId: 'b1',
        language: 'en',
        type: 'text',
        status: 'published',
        title: 'Title',
        rightsProfileId: null,
        approvedRightsReviewId: null,
        rightsStatus: null,
        rightsGeoBlockRequired: true,
        rightsGeoBlockConfigured: true,
        rightsGeoBlockConfiguredAt: null,
        rightsGeoBlockNotesRu: null,
        rightsContentHash: null,
        rightsContentHashAlgorithmVersion: null,
        rightsContentHashCalculatedAt: null,
        rightsRecheckRequired: false,
        rightsStaleDetectedAt: null,
        rightsStaleReasonCode: null,
        rightsStaleReasonRu: null,
        book: {
          id: 'b1',
          slug: 'slug-b1',
          rightsIntakeId: null,
          currentRightsProfileId: null,
          approvedRightsReviewId: null,
          rightsCreatedAt: null,
        },
      };

      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue(mockVersion);
      (prisma.bookVersion.findMany as jest.Mock).mockResolvedValue([mockVersion]);
      (gateService.checkVersionCanPublish as jest.Mock).mockResolvedValue({
        canPublish: true,
        blockingReasons: [],
        warnings: [],
      });
      (mockRightsContentHashService.checkVersionStaleness as jest.Mock).mockResolvedValue({
        matchesBaseline: true,
        recheckRequired: false,
      });
      geoIpCountryService.getSourceHealth.mockReturnValue({
        status: 'UNAVAILABLE',
        resolvedCount: 0,
        unknownCount: 40,
        totalCount: 40,
        unknownRatio: 1,
        lastResolvedHeader: null,
        lastResolvedAt: null,
        lastUnknownAt: '2026-07-31T12:00:00.000Z',
        windowStartedAt: '2026-07-31T09:00:00.000Z',
      });

      const res = await service.getRightsDashboard('v1');

      expect(res.geoCountrySource?.status).toBe('UNAVAILABLE');
      expect(res.summary.geoCountrySourceWarning).toBe(true);
    });

    it('stays silent about the country source when geo-block is not required (WP-1.2а)', async () => {
      const mockVersion = {
        id: 'v1',
        bookId: 'b1',
        language: 'en',
        type: 'text',
        status: 'published',
        title: 'Title',
        rightsProfileId: null,
        approvedRightsReviewId: null,
        rightsStatus: null,
        rightsGeoBlockRequired: false,
        rightsGeoBlockConfigured: false,
        rightsGeoBlockConfiguredAt: null,
        rightsGeoBlockNotesRu: null,
        rightsContentHash: null,
        rightsContentHashAlgorithmVersion: null,
        rightsContentHashCalculatedAt: null,
        rightsRecheckRequired: false,
        rightsStaleDetectedAt: null,
        rightsStaleReasonCode: null,
        rightsStaleReasonRu: null,
        book: {
          id: 'b1',
          slug: 'slug-b1',
          rightsIntakeId: null,
          currentRightsProfileId: null,
          approvedRightsReviewId: null,
          rightsCreatedAt: null,
        },
      };

      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue(mockVersion);
      (prisma.bookVersion.findMany as jest.Mock).mockResolvedValue([mockVersion]);
      (gateService.checkVersionCanPublish as jest.Mock).mockResolvedValue({
        canPublish: true,
        blockingReasons: [],
        warnings: [],
      });
      (mockRightsContentHashService.checkVersionStaleness as jest.Mock).mockResolvedValue({
        matchesBaseline: true,
        recheckRequired: false,
      });
      geoIpCountryService.getSourceHealth.mockReturnValue({
        status: 'UNAVAILABLE',
        resolvedCount: 0,
        unknownCount: 40,
        totalCount: 40,
        unknownRatio: 1,
        lastResolvedHeader: null,
        lastResolvedAt: null,
        lastUnknownAt: '2026-07-31T12:00:00.000Z',
        windowStartedAt: '2026-07-31T09:00:00.000Z',
      });

      const res = await service.getRightsDashboard('v1');

      expect(res.summary.geoCountrySourceWarning).toBe(false);
    });

    it('aggregates claim metrics from the claims service (Phase 16)', async () => {
      const mockVersion = {
        id: 'v1',
        bookId: 'b1',
        language: 'en',
        type: 'text',
        status: 'draft',
        title: 'Title',
        rightsProfileId: null,
        approvedRightsReviewId: null,
        rightsStatus: null,
        rightsGeoBlockRequired: false,
        rightsGeoBlockConfigured: false,
        rightsGeoBlockConfiguredAt: null,
        rightsGeoBlockNotesRu: null,
        rightsContentHash: null,
        rightsContentHashAlgorithmVersion: null,
        rightsContentHashCalculatedAt: null,
        rightsRecheckRequired: false,
        rightsStaleDetectedAt: null,
        rightsStaleReasonCode: null,
        rightsStaleReasonRu: null,
        rightsClaimBlockActive: true,
        rightsClaimBlockAppliedAt: new Date('2026-07-28T10:00:00.000Z'),
        book: {
          id: 'b1',
          slug: 'slug-b1',
          rightsIntakeId: null,
          currentRightsProfileId: null,
          approvedRightsReviewId: null,
          rightsCreatedAt: null,
        },
      };

      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue(mockVersion);
      (prisma.bookVersion.findMany as jest.Mock).mockResolvedValue([mockVersion]);
      (gateService.checkVersionCanPublish as jest.Mock).mockResolvedValue({
        canPublish: false,
        blockingReasons: [],
        warnings: [],
      });
      (mockRightsContentHashService.checkVersionStaleness as jest.Mock).mockResolvedValue({
        matchesBaseline: false,
        recheckRequired: false,
      });
      rightsClaimsService.listForVersion.mockResolvedValue({
        items: [{ id: 'claim-1', claimNumber: 'CLM-2026-000001', severity: 'LOW', isOpen: true }],
        pagination: { page: 1, limit: 50, total: 120, totalPages: 3 },
      });
      // Сводка намеренно расходится со страницей: числа берутся из подсчёта по всем претензиям.
      rightsClaimsService.summarizeForVersion.mockResolvedValue({
        claimsCount: 120,
        activeClaimsCount: 7,
        blockingClaimsCount: 3,
        criticalClaimsCount: 2,
        overdueClaimsCount: 4,
        activeClaimBlocksCount: 9,
        claimBlockedCountriesCount: 5,
        hasWorldwideClaimBlock: true,
        worstClaimSeverity: 'CRITICAL',
      });

      const res = await service.getRightsDashboard('v1');

      // Список - одна страница для показа, счётчики - из базы по всем претензиям (LEGACY-377).
      expect(rightsClaimsService.listForVersion).toHaveBeenCalledTimes(1);
      expect(rightsClaimsService.listForVersion).toHaveBeenCalledWith('v1', { page: 1, limit: 50 });
      expect(rightsClaimsService.summarizeForVersion).toHaveBeenCalledTimes(1);
      expect(rightsClaimsService.summarizeForVersion).toHaveBeenCalledWith({
        id: 'v1',
        bookId: 'b1',
      });

      expect(res.claims).toHaveLength(1);
      expect(res.summary).toEqual(
        expect.objectContaining({
          claimsCount: 120,
          activeClaimsCount: 7,
          blockingClaimsCount: 3,
          criticalClaimsCount: 2,
          overdueClaimsCount: 4,
          activeClaimBlocksCount: 9,
          claimBlockedCountriesCount: 5,
          hasWorldwideClaimBlock: true,
          worstClaimSeverity: 'CRITICAL',
        }),
      );
      expect(res.currentVersion.rightsClaimBlockActive).toBe(true);
      expect(res.currentVersion.rightsClaimBlockAppliedAt).toBe('2026-07-28T10:00:00.000Z');
    });

    it('should return full rights dashboard payload when clearance profile and history exist', async () => {
      const mockVersionWithClearance = {
        id: 'v1',
        bookId: 'b1',
        language: 'en',
        type: 'text',
        status: 'published',
        title: 'Title EN',
        rightsProfileId: 'profile-1',
        approvedRightsReviewId: 'review-1',
        rightsStatus: 'APPROVED',
        rightsGeoBlockRequired: true,
        rightsGeoBlockConfigured: true,
        rightsGeoBlockConfiguredAt: new Date('2026-07-26T10:00:00Z'),
        rightsGeoBlockNotesRu: 'Geo-block configured',
        rightsContentHash: 'hash-v1',
        rightsContentHashAlgorithmVersion: 'v1',
        rightsContentHashCalculatedAt: new Date('2026-07-26T10:00:00Z'),
        rightsRecheckRequired: false,
        rightsStaleDetectedAt: null,
        rightsStaleReasonCode: null,
        rightsStaleReasonRu: null,
        book: {
          id: 'b1',
          slug: 'slug-b1',
          rightsIntakeId: 'intake-1',
          currentRightsProfileId: 'profile-1',
          approvedRightsReviewId: 'review-1',
          rightsCreatedAt: new Date('2026-07-26T10:00:00Z'),
        },
      };

      const mockSiblingVersion = {
        id: 'v2',
        language: 'es',
        type: 'text',
        status: 'draft',
        title: 'Title ES',
        rightsProfileId: 'profile-1',
        approvedRightsReviewId: 'review-1',
        rightsStatus: 'APPROVED',
        rightsGeoBlockRequired: true,
        rightsGeoBlockConfigured: false,
        rightsRecheckRequired: true,
        rightsStaleDetectedAt: new Date('2026-07-26T11:00:00Z'),
      };

      const mockIntake = {
        id: 'intake-1',
        candidateTitle: 'Pride and Prejudice',
        candidateAuthor: 'Jane Austen',
        workflowStatus: 'BOOK_CREATED',
      };
      const expiringComponentRightsAt = new Date();
      expiringComponentRightsAt.setDate(expiringComponentRightsAt.getDate() + 30);

      const mockProfile = {
        id: 'profile-1',
        rightsIntakeId: 'intake-1',
        overallStatus: 'PUBLISHABLE',
        confidence: 'HIGH',
        publicationGate: 'ALLOW',
        sourceEdition: {
          id: 'source-1',
          provider: 'PROJECT_GUTENBERG',
          externalId: '1342',
          sourceTitle: 'Pride and Prejudice',
          sourceLanguage: 'en',
          sourceTextType: 'ORIGINAL_TEXT',
          gutenbergStatus: 'PUBLIC_DOMAIN_US',
          status: 'VERIFIED',
          editionRights: {
            id: 'ed-rights-1',
            status: 'PUBLIC_DOMAIN',
            notesRu: 'Note',
            legalBasisRu: 'US 70 pMA',
          },
        },
        territoryDecisions: [
          {
            countryCode: 'US',
            accessPolicy: 'ALLOW',
            finalStatus: 'ALLOWED',
            geoBlockRequired: false,
          },
          {
            countryCode: 'GB',
            accessPolicy: 'BLOCK',
            finalStatus: 'BLOCKED',
            geoBlockRequired: true,
          },
          {
            countryCode: 'FR',
            accessPolicy: 'REVIEW_REQUIRED',
            finalStatus: 'LICENSE_REQUIRED',
            geoBlockRequired: false,
          },
          {
            countryCode: 'CA',
            accessPolicy: 'REVIEW_REQUIRED',
            finalStatus: 'PENDING_REVIEW',
            geoBlockRequired: false,
          },
          {
            countryCode: 'AU',
            accessPolicy: 'REVIEW_REQUIRED',
            finalStatus: 'NOT_CHECKED',
            geoBlockRequired: false,
          },
          {
            countryCode: 'MX',
            accessPolicy: 'REVIEW_REQUIRED',
            finalStatus: 'PENDING_REVIEW',
            geoBlockRequired: false,
          },
          {
            countryCode: 'BR',
            accessPolicy: 'REVIEW_REQUIRED',
            finalStatus: 'NOT_CHECKED',
            geoBlockRequired: false,
          },
        ],
        components: [
          {
            id: 'comp-1',
            componentType: 'ORIGINAL_TEXT',
            status: 'PUBLIC_DOMAIN',
            territoryAssessments: [
              {
                id: 'assessment-1',
                countryCode: 'GB',
                accessPolicy: 'BLOCK',
                geoBlockRequired: true,
                // Проекция `mapToDetail` отдаёт дату строкой ISO, а не `Date`.
                rightsExpireAt: expiringComponentRightsAt.toISOString(),
              },
              {
                id: 'assessment-2',
                countryCode: 'CA',
                accessPolicy: 'REVIEW_REQUIRED',
                geoBlockRequired: false,
                rightsExpireAt: null,
              },
              {
                id: 'assessment-3',
                countryCode: 'US',
                accessPolicy: 'ALLOW',
                geoBlockRequired: false,
                rightsExpireAt: null,
              },
            ],
          },
        ],
        evidence: [{ id: 'ev-1', evidenceType: 'AUTHORITY_RECORD' }],
        actions: [
          { id: 'act-1', actionType: 'CONFIGURE_GEO_BLOCK', status: 'PENDING', isBlocking: true },
        ],
      };

      const mockReview = {
        id: 'review-1',
        rightsProfileId: 'profile-1',
        overallStatus: 'PUBLISHABLE',
        publicationGate: 'ALLOW',
        confidence: 'HIGH',
        approvedAt: new Date('2026-07-25T09:00:00Z'),
        rejectedAt: null,
        createdAt: new Date('2026-07-25T08:00:00Z'),
        updatedAt: new Date('2026-07-25T09:00:00Z'),
      };

      // Новее одобренной: `approvedReview` обязан найтись по id, а не взяться первым в списке.
      const mockNewerReview = {
        ...mockReview,
        id: 'review-2',
        approvedAt: null,
        createdAt: new Date('2026-07-27T08:00:00Z'),
        updatedAt: new Date('2026-07-27T08:00:00Z'),
      };

      const mockApproval = {
        id: 'approval-1',
        rightsIntakeId: 'intake-1',
        decidedByUser: { id: 'user-1', name: null, email: 'admin@example.com' },
        decision: 'APPROVED',
        createdAt: new Date('2026-07-26T10:00:00Z'),
      };

      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue(mockVersionWithClearance);
      (prisma.bookVersion.findMany as jest.Mock).mockResolvedValue([
        mockVersionWithClearance,
        mockSiblingVersion,
      ]);
      (prisma.rightsIntake.findUnique as jest.Mock).mockResolvedValue(mockIntake);
      prisma.rightsReviewApproval.findMany.mockResolvedValue([mockApproval]);
      // Проекция `mapToDetail` всегда несёт сводку регионов: без неё фикстура гоняла бы
      // запасную ветку дашборда, которой при найденном профиле в проде не бывает.
      rightsProfileService.getById.mockResolvedValue({
        ...mockProfile,
        regionalTerritorySummary:
          new TerritoryRegionAggregationService().aggregateTerritoryDecisions(
            mockProfile.territoryDecisions,
          ),
      });
      prisma.rightsReview.findMany.mockResolvedValue([mockNewerReview, mockReview]);

      (gateService.checkVersionCanPublish as jest.Mock).mockResolvedValue({
        canPublish: true,
        blockingReasons: [],
        warnings: [],
      });
      (mockRightsContentHashService.checkVersionStaleness as jest.Mock).mockResolvedValue({
        matchesBaseline: true,
        isStale: false,
        recheckRequired: false,
      });

      const res = await service.getRightsDashboard('v1');
      expect(res.summary.hasClearance).toBe(true);
      expect(res.summary.canPublishCurrentVersion).toBe(true);
      expect(res.summary.publicationGate).toBe('ALLOW');
      expect(res.summary.blockedCountriesCount).toBe(1);
      expect(res.summary.licenseRequiredCountriesCount).toBe(1);
      expect(res.summary.pendingCountriesCount).toBe(4);
      expect(res.summary.geoBlockRequiredCount).toBe(1);
      expect(res.summary.unresolvedBlockingActionsCount).toBe(1);
      expect(res.summary.evidenceCount).toBe(1);
      expect(res.summary.componentsCount).toBe(1);
      expect(res.summary.componentTerritoryAssessmentsCount).toBe(3);
      expect(res.summary.blockedComponentTerritoryAssessmentsCount).toBe(1);
      expect(res.summary.reviewRequiredComponentTerritoryAssessmentsCount).toBe(1);
      expect(res.summary.expiringComponentTerritoryAssessmentsCount).toBe(1);
      expect(res.summary.regionCount).toBe(7);
      expect(res.summary.blockedRegionCount).toBe(1);
      expect(res.summary.licenseRequiredRegionCount).toBe(1);
      expect(res.versions).toHaveLength(2);
      expect(res.currentProfile).toBeDefined();
      expect(res.currentProfile?.sourceEdition?.editionRights).toBeDefined();
      expect(res.currentProfile?.regionalTerritorySummary).toHaveLength(7);
      expect(res.currentProfile?.components[0].territoryAssessments).toHaveLength(3);
      // LEGACY-412: дашборд зовёт ту же проекцию, что и ручка профиля, вместо своей выборки.
      expect(rightsProfileService.getById).toHaveBeenCalledTimes(1);
      expect(rightsProfileService.getById).toHaveBeenCalledWith('profile-1');
      expect(res.reviewHistory).toHaveLength(2);
      expect(res.approvedReview?.id).toBe('review-1');
      // Интейк — строка `findUnique` по id интейка книги, как у `GET /admin/rights/intakes/:id`.
      expect(prisma.rightsIntake.findUnique).toHaveBeenCalledTimes(1);
      expect(prisma.rightsIntake.findUnique).toHaveBeenCalledWith({ where: { id: 'intake-1' } });
      expect(res.intake).toBe(mockIntake);
      // Контракт `BookRightsDashboardReviewDto`: даты строкой, отчёт импорта в историю не уходит.
      expect(res.reviewHistory[1]).toMatchObject({
        id: 'review-1',
        approvedAt: '2026-07-25T09:00:00.000Z',
        rejectedAt: null,
        createdAt: '2026-07-25T08:00:00.000Z',
      });
      expect(res.reviewHistory[1]).not.toHaveProperty('rightsReviewImport');
      expect(prisma.rightsReview.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.rightsReview.findMany).toHaveBeenCalledWith({
        where: { rightsProfileId: 'profile-1' },
        orderBy: { createdAt: 'desc' },
      });
      // Контракт `RightsReviewApprovalDto`: пользователь решения подгружен, дата строкой.
      expect(prisma.rightsReviewApproval.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.rightsReviewApproval.findMany).toHaveBeenCalledWith({
        where: { rightsIntakeId: 'intake-1' },
        include: { decidedByUser: { select: { id: true, name: true, email: true } } },
        orderBy: { createdAt: 'desc' },
      });
      expect(res.approvalHistory).toHaveLength(1);
      // `User.name = null` уходит `undefined` (в JSON — без ключа): схема объявляет `name?: string`.
      expect(res.approvalHistory[0].decidedByUser?.name).toBeUndefined();
      expect(res.approvalHistory[0]).toMatchObject({
        id: 'approval-1',
        createdAt: '2026-07-26T10:00:00.000Z',
        decidedByUser: { id: 'user-1', email: 'admin@example.com' },
      });
      expect(res.summary.isStale).toBe(false);

      // Решение владельца 27.09.2026: расхождение хеша без пометки на версии — не устаревание.
      (mockRightsContentHashService.checkVersionStaleness as jest.Mock).mockResolvedValue({
        matchesBaseline: false,
        isStale: false,
        recheckRequired: false,
      });
      const afterEdit = await service.getRightsDashboard('v1');
      expect(afterEdit.summary.isStale).toBe(false);
      expect(afterEdit.summary.recheckRequired).toBe(false);
    });
    // Phase 15: license metrics in the dashboard summary
    it('returns license metrics and coverage in the dashboard summary', async () => {
      const licenseRow = {
        id: 'lic-1',
        title: 'Лицензия на перевод',
        licensor: 'Penguin',
        licenseType: 'DIRECT_LICENSE',
        status: 'ACTIVE',
        territoryScope: 'COUNTRY_LIST',
        expiresAt: null,
        isPerpetual: true,
        attributionRequired: true,
      };

      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
        id: 'v1',
        bookId: 'b1',
        language: 'en',
        type: 'text',
        status: 'draft',
        title: 'Title EN',
        rightsProfileId: 'profile-1',
        approvedRightsReviewId: null,
        rightsStatus: 'APPROVED_WITH_LICENSES',
        rightsGeoBlockRequired: false,
        rightsGeoBlockConfigured: false,
        rightsRecheckRequired: false,
        rightsLicenseCoverageStatus: 'COVERED',
        rightsLicenseCheckedAt: new Date('2026-07-28T00:00:00Z'),
        rightsLicenseIds: ['lic-1'],
        book: {
          id: 'b1',
          slug: 'book',
          rightsIntakeId: null,
          currentRightsProfileId: 'profile-1',
          approvedRightsReviewId: null,
          rightsCreatedAt: null,
        },
      });
      (prisma.bookVersion.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.rightsIntake.findUnique as jest.Mock).mockResolvedValue(null);
      prisma.rightsReviewApproval.findMany.mockResolvedValue([]);
      // Полная форма `RightsLicenseSummaryDto`, как её строит `mapSummary` проекции профиля.
      const projectedLicense = {
        ...licenseRow,
        effectiveStatus: 'ACTIVE',
        languageCodes: ['es'],
        mediaFormats: ['EBOOK'],
        countryCodes: ['ES'],
      };
      rightsProfileService.getById.mockResolvedValue({
        id: 'profile-1',
        overallStatus: 'PUBLISHABLE',
        confidence: 'HIGH',
        components: [],
        territoryDecisions: [],
        evidence: [],
        actions: [],
        contributors: [],
        licenses: [projectedLicense],
      });
      prisma.rightsReview.findMany.mockResolvedValue([]);

      (gateService.checkVersionCanPublish as jest.Mock).mockResolvedValue({
        canPublish: true,
        blockingReasons: [],
        warnings: [],
      });
      (mockRightsContentHashService.checkVersionStaleness as jest.Mock).mockResolvedValue({
        matchesBaseline: true,
        isStale: false,
        recheckRequired: false,
      });

      licenseCoverageService.loadLicensesForProfile.mockResolvedValue([licenseRow]);
      licenseCoverageService.evaluateVersionCoverage.mockResolvedValue({
        status: 'COVERED',
        checkedAt: '2026-07-28T00:00:00.000Z',
        requiredCountryCodes: ['ES'],
        coveredCountryCodes: ['ES'],
        uncoveredCountryCodes: [],
        countries: [],
        licenseIds: ['lic-1'],
        blockers: [],
        warnings: [],
        attributionTextsRu: ['© Penguin Random House, 2019'],
      });

      const res = await service.getRightsDashboard('v1');

      expect(res.summary.licensesCount).toBe(1);
      expect(res.summary.activeLicensesCount).toBe(1);
      expect(res.summary.expiredLicensesCount).toBe(0);
      expect(res.summary.revokedLicensesCount).toBe(0);
      expect(res.summary.attributionRequiredLicensesCount).toBe(1);
      expect(res.summary.licenseCoverageStatus).toBe('COVERED');
      expect(res.summary.licenseCoveredCountriesCount).toBe(1);
      expect(res.summary.licenseUncoveredCountriesCount).toBe(0);
      // Лицензии профиля — из проекции целиком: узкая дашбордная форма без `languageCodes`
      // роняла `LicensesPanel` на вкладке «Права» (LEGACY-412, ревью 26.09.2026).
      expect(res.currentProfile?.['licenses']).toEqual([projectedLicense]);
      expect(res.currentVersion.rightsLicenseCoverageStatus).toBe('COVERED');
      expect(res.currentVersion.rightsLicenseIds).toEqual(['lic-1']);
    });
  });

  /**
   * `LEGACY-368`: запись версии и участников идёт внутри транзакции под замком группы клиренса.
   * Строка версии, тронутая мимо обёртки, снова даёт 40P01 со встречной правкой соседней версии.
   */
  describe('writes run under the clearance lock', () => {
    const underLock = (write: jest.Mock, result: unknown): boolean[] => {
      const seen: boolean[] = [];
      write.mockImplementation(() => {
        seen.push(clearanceLock.isLocked());
        return Promise.resolve(result);
      });
      return seen;
    };
    const expectLockedOnce = (seen: boolean[]) => {
      expect(seen).toEqual([true]);
      expect(clearanceLock.lockedVersions).toEqual(['v1']);
    };

    beforeEach(() => {
      prisma.person.findUnique.mockResolvedValue({ id: 'person-1' });
      prisma.bookVersionContributor.findFirst.mockResolvedValue({
        id: 'bvc-1',
        bookVersionId: 'v1',
        role: 'TRANSLATOR',
        isPrimary: false,
      });
    });

    it('update writes the version and marks staleness under the lock', async () => {
      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
        id: 'v1',
        seoId: null,
        status: 'draft',
        description: 'D',
        coverImageUrl: 'https://cdn.example.com/cover.jpg',
        language: Language.en,
        author: 'A',
        slug: 'karamazovy',
      } as unknown as BookVersion);
      const seen = underLock(prisma.bookVersion.update as jest.Mock, { id: 'v1', seo: null });
      const staleness = jest.fn();
      Object.assign(mockRightsContentHashService, { checkVersionStaleness: staleness });
      const stalenessSeen = underLock(staleness, undefined);

      await service.update('v1', { isFree: false });

      expectLockedOnce(seen);
      expect(stalenessSeen).toEqual([true]);
    });

    it('addVersionContributor', async () => {
      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({ id: 'v1' });
      const seen = underLock(prisma.bookVersionContributor.create, { id: 'bvc-1' });

      await service.addVersionContributor('v1', {
        personId: 'person-1',
        role: 'TRANSLATOR',
      } as never);

      expectLockedOnce(seen);
    });

    it('updateVersionContributor', async () => {
      const seen = underLock(prisma.bookVersionContributor.update, { id: 'bvc-1' });

      await service.updateVersionContributor('v1', 'bvc-1', { creditedName: 'Новый' } as never);

      expectLockedOnce(seen);
    });

    it('removeVersionContributor', async () => {
      const seen = underLock(prisma.bookVersionContributor.delete, { id: 'bvc-1' });

      await service.removeVersionContributor('v1', 'bvc-1');

      expectLockedOnce(seen);
    });
  });

  /**
   * WP-8.1 (R1-01). Смена переводчика — правовое событие: год его смерти определяет,
   * в public domain ли перевод. До WP-8 состав участников менялся, не задевая клиренс.
   */
  describe('version contributors trigger the content hash check', () => {
    beforeEach(() => {
      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
        id: 'v1',
      } as unknown as BookVersionWithSeo);
      prisma.person.findUnique.mockResolvedValue({ id: 'person-1' });
      prisma.bookVersionContributor.create.mockResolvedValue({ id: 'bvc-1' });
      prisma.bookVersionContributor.update.mockResolvedValue({ id: 'bvc-1' });
      prisma.bookVersionContributor.delete.mockResolvedValue({ id: 'bvc-1' });
      prisma.bookVersionContributor.findFirst.mockResolvedValue({
        id: 'bvc-1',
        bookVersionId: 'v1',
        role: 'TRANSLATOR',
        isPrimary: false,
      });
    });

    const expectStalenessChecked = () => {
      const calls = (mockRightsContentHashService.checkVersionStaleness as jest.Mock).mock.calls;
      expect(calls).toContainEqual(['v1', 'VERSION_CONTRIBUTOR_CHANGED', null, true, prisma]);
    };

    it('checks the clearance when a contributor is added', async () => {
      await service.addVersionContributor('v1', {
        personId: 'person-1',
        role: 'TRANSLATOR',
      } as never);

      expect(prisma.bookVersionContributor.create).toHaveBeenCalled();
      expectStalenessChecked();
    });

    it('checks the clearance when a contributor is updated', async () => {
      await service.updateVersionContributor('v1', 'bvc-1', { creditedName: 'Новый' } as never);

      expectStalenessChecked();
    });

    it('checks the clearance when a contributor is removed', async () => {
      await service.removeVersionContributor('v1', 'bvc-1');

      expect(prisma.bookVersionContributor.delete).toHaveBeenCalled();
      expectStalenessChecked();
    });
  });

  /**
   * `LEGACY-349`: перестановка шла N независимыми `updateMany` на общем
   * клиенте — отказ на середине списка оставлял часть `displayOrder` новыми,
   * часть старыми, и повторить операцию было нельзя: исходного порядка
   * уже не было.
   */
  describe('reorderVersionContributors', () => {
    beforeEach(() => {
      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
        id: 'v1',
      } as unknown as BookVersionWithSeo);
    });

    it('updates displayOrder for every id inside one locked transaction, in order', async () => {
      await service.reorderVersionContributors('v1', {
        contributorIds: ['bvc-1', 'bvc-2'],
      } as never);

      // `LEGACY-433`: одна транзакция под замком группы версии, а не голая `$transaction`.
      expect(clearanceLock.lockedVersions).toEqual(['v1']);
      expect(prisma.bookVersionContributor.updateMany).toHaveBeenNthCalledWith(1, {
        where: { id: 'bvc-1', bookVersionId: 'v1' },
        data: { displayOrder: 0 },
      });
      expect(prisma.bookVersionContributor.updateMany).toHaveBeenNthCalledWith(2, {
        where: { id: 'bvc-2', bookVersionId: 'v1' },
        data: { displayOrder: 1 },
      });
    });

    /**
     * `LEGACY-349` (ревью): строки блокируются в порядке `id`, а не в порядке
     * из тела запроса — иначе два одновременных вызова с противоположным
     * порядком одних и тех же id берут блокировки крест-накрест и ловят
     * дедлок (`40P01`/`P2034`). `displayOrder` при этом обязан остаться
     * позицией в исходном списке, а не съехать на позицию после сортировки.
     */
    it('locks rows in id order regardless of the requested order, but keeps displayOrder as requested', async () => {
      await service.reorderVersionContributors('v1', {
        contributorIds: ['bvc-3', 'bvc-1', 'bvc-2'],
      } as never);

      expect(prisma.bookVersionContributor.updateMany).toHaveBeenNthCalledWith(1, {
        where: { id: 'bvc-1', bookVersionId: 'v1' },
        data: { displayOrder: 1 },
      });
      expect(prisma.bookVersionContributor.updateMany).toHaveBeenNthCalledWith(2, {
        where: { id: 'bvc-2', bookVersionId: 'v1' },
        data: { displayOrder: 2 },
      });
      expect(prisma.bookVersionContributor.updateMany).toHaveBeenNthCalledWith(3, {
        where: { id: 'bvc-3', bookVersionId: 'v1' },
        data: { displayOrder: 0 },
      });
    });

    /**
     * `LEGACY-433`: запись идёт внутри обёртки замка группы — строка версии берётся раньше строк
     * участников, и каскад удаления версии ждёт её, а не расходится с перестановкой по порядку строк.
     */
    it('writes every update while the clearance lock is held', async () => {
      const seen: boolean[] = [];
      prisma.bookVersionContributor.updateMany.mockImplementation(() => {
        seen.push(clearanceLock.isLocked());
        return Promise.resolve({ count: 1 });
      });

      await service.reorderVersionContributors('v1', {
        contributorIds: ['bvc-1', 'bvc-2'],
      } as never);

      expect(seen).toEqual([true, true]);
      expect(clearanceLock.isLocked()).toBe(false);
    });

    /**
     * `LEGACY-349` (ревью): подмена замка отдаёт колбэку **отдельный** клиент — стенд иначе
     * отдаёт сам `prisma`, и запись мимо `tx` через `this.prisma` была бы неотличима.
     */
    it('writes through the locked transaction client, not this.prisma directly', async () => {
      const txUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
      const txClient = { bookVersionContributor: { updateMany: txUpdateMany } };
      jest
        .spyOn(clearanceLock.service, 'runInLockedClearance')
        .mockImplementationOnce(((_id: string, fn: (tx: unknown) => Promise<unknown>) =>
          fn(txClient)) as never);

      await service.reorderVersionContributors('v1', {
        contributorIds: ['bvc-1'],
      } as never);

      expect(txUpdateMany).toHaveBeenCalledWith({
        where: { id: 'bvc-1', bookVersionId: 'v1' },
        data: { displayOrder: 0 },
      });
      expect(prisma.bookVersionContributor.updateMany).not.toHaveBeenCalled();
    });

    it('rejects the whole reorder and never reads contributors back when a middle update fails', async () => {
      const dbError = new Error('db down');
      prisma.bookVersionContributor.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockRejectedValueOnce(dbError);

      await expect(
        service.reorderVersionContributors('v1', {
          contributorIds: ['bvc-1', 'bvc-2', 'bvc-3'],
        } as never),
      ).rejects.toBe(dbError);

      // Один клиент транзакции держит вызовы последовательными: третий id
      // не тронут вовсе, а не «отправлен параллельно и просто не дождались».
      expect(prisma.bookVersionContributor.updateMany).toHaveBeenCalledTimes(2);
      expect(prisma.bookVersionContributor.findMany).not.toHaveBeenCalled();
    });
  });
  /**
   * 🔴 `T55c` (`LEGACY-320`, тема владельца 3, решение владельца 27.09.2026): язык существующей
   * версии не меняется; `language` в запись не идёт вовсе. `LEGACY-400`: `Seo` удалённой версии
   * убирается, если больше ничьё; удаление запирает строку прямым `SELECT ... FOR UPDATE` (решение арбитра 27.09.2026).
   */
  describe('T55c: язык версии неизменяем, удаление под замком строки', () => {
    const arrangeCurrent = () =>
      (prisma.bookVersion.findUnique as jest.Mock).mockResolvedValue({
        id: 'v1',
        seoId: null,
        status: 'draft',
        description: 'D',
        coverImageUrl: 'https://cdn.example.com/cover.jpg',
        language: Language.en,
        author: 'A',
        slug: 'karamazovy',
      } as unknown as BookVersion);

    it('смена языка — 400, ничего не пишется', async () => {
      arrangeCurrent();

      await expect(service.update('v1', { language: Language.ru })).rejects.toThrow(
        'Book version language cannot be changed after creation; create a new version instead',
      );
      expect(prisma.bookVersion.update).not.toHaveBeenCalled();
    });

    it('language: null и тот же язык в запись не попадают', async () => {
      arrangeCurrent();
      (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1', seo: null });

      await service.update('v1', {
        language: null,
        title: 'T2',
      } as unknown as UpdateBookVersionDto);
      await service.update('v1', { language: Language.en, title: 'T3' });

      expect(prisma.bookVersion.update).toHaveBeenCalledTimes(2);
      for (const [args] of (prisma.bookVersion.update as jest.Mock).mock.calls as [
        { data: object },
      ][]) {
        expect(args.data).not.toHaveProperty('language');
      }
    });

    // `LEGACY-400`, пачка `T80` (решение арбитра 01.10.2026): сила замка строки от полей SEO не
    // зависит — свой замок один, `FOR NO KEY UPDATE`, и `FOR UPDATE` ни разу. Подъём до `FOR UPDATE`
    // при первом создании `Seo` делает сам UPDATE в базе; его проверяет e2e на настоящем замке клиренса
    // (`test/book-version-seo-lock-probe.e2e-spec.ts`): стенд с `createClearanceLockFake` замка клиренса
    // не берёт и о подъёме ничего не скажет (`L-004`).
    const rowLocks = () =>
      (prisma.$queryRaw.mock.calls as [readonly string[]][])
        .map(([parts]) => parts.join('?'))
        .filter((sql) => sql.includes('FROM "BookVersion"'));

    it.each([
      ['seoMetaTitle', { seoMetaTitle: 'MT' }],
      ['seoMetaDescription', { seoMetaDescription: 'MD' }],
      ['пустой seoMetaTitle', { seoMetaTitle: '' }],
      ['полей SEO нет', { title: 'T2' }],
    ])(
      'правка (%s) берёт один собственный замок строки — FOR NO KEY UPDATE',
      async (_name, dto) => {
        arrangeCurrent();
        (prisma.seo.create as jest.Mock).mockResolvedValue({ id: 9 });
        (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1', seo: null });

        await service.update('v1', dto);

        const locks = rowLocks();
        expect(locks).toHaveLength(1);
        expect(locks[0]).toMatch(/FOR NO KEY UPDATE$/);
        expect(locks.filter((sql) => /FOR UPDATE$/.test(sql))).toHaveLength(0);
      },
    );

    it('дубль слага при правке называется слагом, а не языком', async () => {
      arrangeCurrent();
      (prisma.bookVersion.update as jest.Mock).mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', {
          code: 'P2002',
          clientVersion: 'test',
          meta: {
            modelName: 'BookVersion',
            driverAdapterError: { cause: { constraint: { fields: ['language', 'slug'] } } },
          },
        }),
      );

      await expect(service.update('v1', { slug: 'taken' })).rejects.toThrow(
        'Slug is already used by another version in this language',
      );
    });

    // `LEGACY-400`, пачка `T61`: `create` и запасная ветка `update` называли занятый слаг «языком».
    const p2002 = (meta: Record<string, unknown>) =>
      new Prisma.PrismaClientKnownRequestError('dup', {
        code: 'P2002',
        clientVersion: 'test',
        meta,
      });
    const createDto: CreateBookVersionDto = {
      language: Language.en,
      slug: 'taken',
      title: 'T',
      author: 'A',
      description: 'D',
      coverImageUrl: 'u',
      type: BookType.text,
      isFree: true,
    };

    it('create: дубль слага называется слагом, а не языком', async () => {
      arrangeSimpleCreate();
      (prisma.bookVersion.create as jest.Mock).mockRejectedValue(
        p2002({
          modelName: 'BookVersion',
          driverAdapterError: { cause: { constraint: { fields: ['language', 'slug'] } } },
        }),
      );

      await expect(service.create('b1', createDto)).rejects.toThrow(
        'Slug is already used by another version in this language',
      );
    });

    it('create: дубль языка книги — «язык занят»', async () => {
      arrangeSimpleCreate();
      (prisma.bookVersion.create as jest.Mock).mockRejectedValue(
        p2002({ modelName: 'BookVersion', target: ['bookId', 'language'] }),
      );

      await expect(service.create('b1', createDto)).rejects.toThrow(
        'Version for this language already exists for this book',
      );
    });

    it('create: на язык идёт перевод — свой текст и код, а не «язык занят», версия не пишется (Р23)', async () => {
      arrangeSimpleCreate();
      prisma.translationRunLanguage.findMany.mockResolvedValue([{ language: Language.en }]);

      const error = await service.create('b1', createDto).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as BadRequestException).getResponse()).toMatchObject({
        statusCode: 400,
        message: 'Translation to this language is in progress',
        code: 'TRANSLATION_IN_PROGRESS',
      });
      expect(prisma.bookVersion.create).not.toHaveBeenCalled();
    });

    it('create: замок языка — первым оператором транзакции, дубль языка и запуск проверяются под ним (Р6)', async () => {
      arrangeSimpleCreate();
      const order: string[] = [];
      const queryRaw = prisma.$queryRaw.getMockImplementation() as (
        parts: readonly string[],
        ...values: unknown[]
      ) => unknown;
      prisma.$queryRaw.mockImplementation((parts: readonly string[], ...values: unknown[]) => {
        if (values.includes('b1:en')) order.push('lock');
        return queryRaw(parts, ...values);
      });
      (prisma.bookVersion.findFirst as jest.Mock).mockImplementation(() => {
        order.push('findFirst');
        return Promise.resolve(null);
      });
      prisma.translationRunLanguage.findMany.mockImplementation(() => {
        order.push('runs');
        return Promise.resolve([]);
      });
      const transaction = jest.spyOn(prisma, '$transaction').mockImplementation((fn) => {
        order.push('transaction');
        return Promise.resolve(fn(prisma));
      });

      await service.create('b1', createDto);

      expect(order.slice(0, 4)).toEqual(['transaction', 'lock', 'findFirst', 'runs']);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(prisma.translationRunLanguage.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.translationRunLanguage.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            language: { in: [Language.en] },
            run: {
              bookVersion: { bookId: 'b1' },
              operation: { status: { in: ['active', 'paused'] } },
            },
          },
        }),
      );
    });

    it('create: поля не разобрались — общий текст, причину не угадываем (со слагом и без)', async () => {
      arrangeSimpleCreate();
      (prisma.bookVersion.create as jest.Mock).mockRejectedValueOnce(
        p2002({ modelName: 'BookVersion' }),
      );
      await expect(service.create('b1', createDto)).rejects.toThrow(
        'Version conflicts with an existing version (language or slug)',
      );

      arrangeSimpleCreate();
      (prisma.bookVersion.create as jest.Mock).mockRejectedValueOnce(
        p2002({ modelName: 'BookVersion' }),
      );
      const withoutSlug: CreateBookVersionDto = { ...createDto, slug: undefined };
      await expect(service.create('b1', withoutSlug)).rejects.toThrow(
        'Version conflicts with an existing version (language or slug)',
      );
    });

    it('create: свой индекс, но поля не из двух известных (имя ограничения строкой) — 400, а не 500', async () => {
      arrangeSimpleCreate();
      (prisma.bookVersion.create as jest.Mock).mockRejectedValueOnce(
        p2002({ modelName: 'BookVersion', target: 'BookVersion_language_slug_key' }),
      );
      await expect(service.create('b1', createDto)).rejects.toThrow(
        'Version conflicts with an existing version (language or slug)',
      );
    });

    it('update: поля не разобрались — общий текст, чужая таблица — как есть', async () => {
      arrangeCurrent();
      (prisma.bookVersion.update as jest.Mock).mockRejectedValueOnce(
        p2002({ modelName: 'BookVersion' }),
      );
      await expect(service.update('v1', { slug: 'taken' })).rejects.toThrow(
        'Version conflicts with an existing version (language or slug)',
      );

      arrangeCurrent();
      const foreign = p2002({ modelName: 'Page', target: ['language', 'slug'] });
      (prisma.bookVersion.update as jest.Mock).mockRejectedValueOnce(foreign);
      await expect(service.update('v1', { slug: 'taken' })).rejects.toBe(foreign);
    });

    it('тот же язык без других полей не гоняет пересчёт свежести прав', async () => {
      arrangeCurrent();
      (prisma.bookVersion.update as jest.Mock).mockResolvedValue({ id: 'v1', seo: null });
      (mockRightsContentHashService.checkVersionStaleness as jest.Mock).mockClear();

      await service.update('v1', { language: Language.en });

      expect(
        (mockRightsContentHashService.checkVersionStaleness as jest.Mock).mock.calls,
      ).toHaveLength(0);
    });

    it('удаление запирает строку FOR UPDATE и убирает ничьё Seo версии', async () => {
      const now = new Date();
      (prisma.bookVersion.delete as jest.Mock).mockResolvedValue({
        id: 'v6',
        bookId: 'b1',
        language: Language.en,
        slug: null,
        seoId: 7,
        createdAt: now,
        updatedAt: now,
        seo: null,
      });
      const seo = prisma.seo as unknown as Record<string, jest.Mock>;
      seo.findUnique = jest.fn().mockResolvedValue({ bookVersion: null, page: null });
      seo.deleteMany = jest.fn().mockResolvedValue({ count: 1 });

      await service.remove('v6', 'admin-1');

      const sqls = (prisma.$queryRaw.mock.calls as [readonly string[]][]).map(([parts]) =>
        parts.join('?'),
      );
      expect(sqls[0]).toContain('"BookVersion"');
      expect(sqls[0]).toContain('FOR UPDATE');
      expect(seo.deleteMany).toHaveBeenCalledTimes(1);
      expect(seo.deleteMany).toHaveBeenCalledWith({ where: { id: 7 } });
    });
  });
});
