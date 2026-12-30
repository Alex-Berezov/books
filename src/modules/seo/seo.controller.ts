import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Put,
  UseGuards,
  UseInterceptors,
  Query,
} from '@nestjs/common';
import { PublicCacheInterceptor } from '../../common/interceptors/public-cache.interceptor';
import {
  ApiBearerAuth,
  ApiBody,
  ApiCreatedResponse,
  ApiExtraModels,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Role, Roles } from '../../common/decorators/roles.decorator';
import { SeoService } from './seo.service';
import { ExpectedRowQueryDto } from '../../shared/dto/expected-updated-at-query.dto';
import { TaxonomyIndexabilityService } from './indexability/taxonomy-indexability.service';
import { TaxonomyIndexabilitySchedulerService } from './indexability/taxonomy-indexability-scheduler.service';
import { SystemPagesService } from './system-pages/system-pages.service';
import { UpdateSeoDto } from './dto/update-seo.dto';
import { GeoIpCountryService, GeoRequestHeaders } from '../geo-block/geo-ip-country.service';
import { ResolveSeoType, ResolveSeoTypeValue } from './dto/resolve-seo.dto';
import { SeoResolveResponseDto } from './dto/resolve-seo-response.dto';
import { SeoResponseDto } from './dto/seo-response.dto';
import { SystemPagesStatusResponseDto } from './dto/system-pages-status-response.dto';
import { TaxonomyIndexabilityStatusResponseDto } from './dto/taxonomy-indexability-status-response.dto';
import { RecomputeTaxonomyIndexabilityResponseDto } from './dto/recompute-taxonomy-indexability-response.dto';
import { LangParamPipe } from '../../common/pipes/lang-param.pipe';
import { Language } from '@prisma/client';

/**
 * Единственный список типов страниц, которые принимает `/:lang/seo/resolve`.
 *
 * `LEGACY-319`. До 30.08.2026 он был выписан руками четырежды: по `@ApiQuery`
 * и по массиву `allowed` на каждый из двух обработчиков. Копии разъехались -
 * `@ApiQuery` первого обработчика не знал `collection`, который рантайм
 * принимал, и OpenAPI отдавал перечисление без него. Ничто этого не ловило:
 * оба списка - литералы, компилятору сверять нечего.
 *
 * Источник - enum `ResolveSeoType`, он же валидирует `ResolveSeoQueryDto`.
 * `Object.values` берётся и в документацию, и в проверку, поэтому разойтись
 * им больше негде. Тот же приём уже стоял рядом на `@ApiParam({ enum:
 * Object.values(Language) })`.
 *
 * Словарь видов пути (`CanonicalPathType` в `canonical/getCanonicalUrl.ts`) -
 * другое понятие: там есть `author` и `static`, которых ручка не принимает,
 * и нет `catalog`. Объединять их нельзя, см. решение арбитра от 30.08.2026.
 */
const RESOLVE_SEO_TYPES = Object.values(ResolveSeoType);

const isResolveSeoType = (val: string): val is ResolveSeoTypeValue =>
  (RESOLVE_SEO_TYPES as readonly string[]).includes(val);

/**
 * Приведение ответа `SeoService.resolvePublic` к схеме публичного маршрута.
 *
 * ⚠️ Приведение, а не проверка: рантайм не трогается ни на инструкцию. Сервис
 * объявлен `Promise<Record<string, unknown>>`, потому что диспетчер собирает
 * шесть резолверов в одну таблицу; такой тип для гейта `check:response-schema`
 * нечитаем, и оба маршрута (пока их было два) числились у него `unverifiable` — то есть ни одно
 * поле ответа не стереглось. Конверт при этом общий и зафиксирован спекой
 * `resolvePublic: форма ответа каждой ветки (LEGACY-317)` в `seo.service.spec.ts`:
 * она сверяет набор полей верхнего уровня у каждой из шести веток.
 *
 * Сузить сам сервис нельзя, не переписав `buildTermBundle` и все шесть
 * резолверов, — это отдельная правка. До неё точка расхождения одна и она здесь.
 *
 * ⚠️ Обработчик с 15.09.2026 остался один — безъязыкий `GET /seo/resolve` снят
 * (`LEGACY-387`), — но обёртка не убирается: она и была задумана как единственная
 * точка приведения, а не как способ не повторять каст дважды.
 */
const asResolvedBundle = (
  bundle: Promise<Record<string, unknown>>,
): Promise<SeoResolveResponseDto> => bundle as unknown as Promise<SeoResolveResponseDto>;

@ApiTags('seo')
@Controller()
export class SeoController {
  constructor(
    private readonly service: SeoService,
    private readonly taxonomyIndexability: TaxonomyIndexabilityService,
    private readonly scheduler: TaxonomyIndexabilitySchedulerService,
    private readonly systemPages: SystemPagesService,
    // `LEGACY-400`, пачка `T86`: страна запроса для гео-проверки `GET /versions/:id/seo`.
    private readonly geoIpCountryService: GeoIpCountryService,
  ) {}

  @Post('admin/seo/taxonomy-indexability/recompute')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.Admin, Role.ContentManager)
  @ApiOperation({
    summary:
      'Recompute bookCount / autoIndexable for every taxonomy translation (hysteresis: close <=2, open >=5)',
  })
  @ApiCreatedResponse({
    type: RecomputeTaxonomyIndexabilityResponseDto,
    description: 'Counters recomputed',
  })
  @ApiQuery({
    name: 'cold',
    required: false,
    enum: ['all', 'tags', 'categories'],
    description:
      'Reset autoIndexable to false before recomputing, so the 3-4 book hysteresis band resolves downwards instead of inheriting the schema default. Erases real state history — use deliberately, not routinely.',
  })
  recomputeTaxonomyIndexability(@Query('cold') cold?: string) {
    const coldOption =
      cold === 'all'
        ? { categories: true, tags: true }
        : cold === 'tags'
          ? { tags: true }
          : cold === 'categories'
            ? { categories: true }
            : undefined;
    return this.taxonomyIndexability.recomputeAll(coldOption);
  }

  @Get('admin/seo/taxonomy-indexability/status')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.Admin, Role.ContentManager)
  @ApiOperation({
    summary: 'Last run of the daily taxonomy indexability sweep',
    description:
      'The sweep is the safety net that catches a counter no targeted hook updated. It runs in-process, so this is the only way to confirm from outside that it actually ran.',
  })
  @ApiOkResponse({
    type: TaxonomyIndexabilityStatusResponseDto,
    description: 'Scheduler state and last run result',
  })
  taxonomyIndexabilityStatus() {
    return this.scheduler.getStatus();
  }

  @Get('admin/seo/system-pages/status')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.Admin, Role.ContentManager)
  @ApiOperation({
    summary: 'Do the keys the public site resolves by still land on a published page?',
    description:
      'The homepage and the four taxonomy hubs are found by an immutable systemKey. When one no longer resolves — unpublished, deleted, or a language added after the backfill — nothing errors: the page falls back to dictionary strings and silently loses its meta, H1, SEO text and FAQ. This names the pages that no longer resolve, per language, with their current public slug. Also logged at startup.',
  })
  @ApiOkResponse({
    type: SystemPagesStatusResponseDto,
    description: 'State of every system page, plus the problems only',
  })
  systemPagesStatus() {
    return this.systemPages.check();
  }

  @Get('versions/:bookVersionId/seo')
  @ApiOperation({ summary: 'Get SEO meta for a book version' })
  // Тело ответа может отсутствовать: у версии без `seoId` сервис отдаёт `null`
  // (`seo.service.ts`, `getByVersion`). `type: SeoResponseDto` обещал бы объект всегда,
  // и сгенерированный по схеме клиент разбирал бы `null` как запись.
  @ApiExtraModels(SeoResponseDto)
  @ApiOkResponse({
    schema: { allOf: [{ $ref: getSchemaPath(SeoResponseDto) }], nullable: true },
    description: 'SEO meta, or null when the version has no SEO record',
  })
  // `LEGACY-400`, пачка `T80`: черновик отвечает тем же 404, что и несуществующая версия.
  @ApiResponse({ status: 404, description: 'BookVersion not found or not published' })
  @ApiResponse({ status: 451, description: 'Version is closed in the visitor country' })
  @ApiParam({ name: 'bookVersionId' })
  get(@Param('bookVersionId') bookVersionId: string, @Headers() headers: GeoRequestHeaders) {
    return this.service.getByVersion(
      bookVersionId,
      this.geoIpCountryService.resolveCountry(headers),
    );
  }

  @Put('versions/:bookVersionId/seo')
  @ApiOperation({
    summary:
      'Create or update SEO meta for a book version (upsert); 409 RECORD_CHANGED when the meta is not what the tab saw (expectedUpdatedAt, expectedAbsent)',
  })
  @ApiOkResponse({ type: SeoResponseDto })
  @ApiParam({ name: 'bookVersionId' })
  @ApiBody({
    description: 'Partial SEO fields to upsert',
    schema: {
      type: 'object',
      properties: {
        metaTitle: { type: 'string', example: 'My SEO title' },
        metaDescription: { type: 'string', example: 'Concise description' },
        canonicalUrl: { type: 'string', example: 'https://example.com/books/1' },
        ogImageUrl: { type: 'string', example: 'https://cdn.example.com/og.jpg' },
        eventStartDate: { type: 'string', example: '2025-08-17T12:00:00Z' },
      },
    },
  })
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.Admin, Role.ContentManager)
  upsert(
    @Param('bookVersionId') bookVersionId: string,
    @Query() query: ExpectedRowQueryDto,
    @Body() dto: UpdateSeoDto,
  ) {
    return this.service.upsertForVersion(bookVersionId, dto, query);
  }

  // Language-prefixed public resolver (prefix has higher priority than query)
  @Get(':lang/seo/resolve')
  @UseInterceptors(PublicCacheInterceptor)
  @ApiOperation({ summary: 'Resolve SEO bundle (public) for specific language (by path prefix)' })
  @ApiParam({ name: 'lang', enum: Object.values(Language) })
  @ApiQuery({ name: 'type', enum: RESOLVE_SEO_TYPES })
  @ApiQuery({
    name: 'id',
    description: 'Entity identifier or slug (book/page). For version: id only.',
  })
  @ApiQuery({
    name: 'slug',
    required: false,
    description: 'Translation slug (for category/genre/tag)',
  })
  @ApiResponse({
    status: 200,
    description: 'Resolved SEO bundle',
    type: SeoResolveResponseDto,
  })
  // 🔴 `LEGACY-104`. Заголовок `Accept-Language` не читается, `@ApiHeader` про него
  // снят вместе с параметром. Маршрут объявлен `public, s-maxage=300`, а общий кэш
  // ключует по URL: Cloudflare расщепляет ключ только по `Accept-Encoding` и прочие
  // поля `Vary` игнорирует без custom cache key (Enterprise), которого на нашем тарифе
  // нет. Здесь это било больнее всего — ответ несёт `title`, `description`, `canonical`
  // и OG-разметку, то есть в чужом языке оказывалась вся видимая поисковику разметка.
  //
  // ⚠️ Разбор перенесён сюда 15.09.2026 целиком. Прежде эта строка отсылала «к причине
  // у `resolve` выше», а тот обработчик снят вместе с безъязыким маршрутом
  // (`LEGACY-387`) — ссылка повисла бы в никуда, и первый, кто решит вернуть
  // `@Headers('accept-language')`, не нашёл бы в файле ни слова о том, почему нельзя.
  //
  // ⚠️ Язык пути сам по себе гарантией не был: `pickEffectiveLanguage`
  // (`seo.service.ts:439-453`) берёт `pathLang`, только если сущность реально
  // есть на этом языке, иначе уходил в резолвер и оттуда к заголовку. Теперь
  // этот фолбэк кончается на `?lang=` и `DEFAULT_LANGUAGE` — оба входят
  // в ключ кэша. Сам фильтр по доступным языкам не тронут: `/es/...` у книги
  // без испанской версии по-прежнему отдаёт не пустую страницу, а фолбэк.
  resolveWithLang(
    @Param('lang', LangParamPipe) pathLang: Language,
    @Query('type') typeRaw: string,
    @Query('id') idRaw: string,
    @Query('slug') slug?: string,
    @Query('lang') queryLang?: string,
  ): Promise<SeoResolveResponseDto> {
    const t = String(typeRaw);
    const id = String(idRaw);
    if (!isResolveSeoType(t)) {
      throw new BadRequestException('Invalid type');
    }
    return asResolvedBundle(this.service.resolvePublic(t, id, { pathLang, queryLang, slug }));
  }
}
