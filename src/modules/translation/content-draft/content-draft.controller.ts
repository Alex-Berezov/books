import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseEnumPipe,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBody,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiExtraModels,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiServiceUnavailableResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { Prisma } from '@prisma/client';
import { Role, Roles } from '../../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { StartContentDraftDto } from '../dto/content-draft-request.dto';
import {
  AcceptAllItemsDto,
  AcceptSummaryItemDto,
  RegenerateSummaryItemDto,
} from '../dto/summary-write-request.dto';
import {
  SummaryWriteDto,
  SummaryWriteEstimateDto,
  SummaryWriteStateDto,
} from '../dto/summary-write-response.dto';
import { SummaryWriteService } from '../summary-write/summary-write.service';
import {
  AnalysisAcceptAllDto,
  AnalysisWriteDto,
  AnalysisWriteEstimateDto,
  AnalysisWriteStateDto,
  AnalysisWriteValueDto,
} from '../dto/analysis-write-response.dto';
import { AnalysisWriteService } from '../analysis-write/analysis-write.service';
import {
  WorldAcceptAllDto,
  WorldWriteDto,
  WorldWriteEstimateDto,
  WorldWriteStateDto,
  WorldWriteValueDto,
} from '../dto/world-write-response.dto';
import { WorldWriteService } from '../world-write/world-write.service';
import {
  SeoCoreWriteDto,
  SeoCoreWriteEstimateDto,
  SeoCoreWriteStateDto,
} from '../dto/seo-core-write-response.dto';
import { SeoCoreWriteService } from '../seo-core-write/seo-core-write.service';
import {
  SeoMetaWriteResponseDto,
  SeoMetaWriteEstimateResponseDto,
  SeoMetaWriteStateResponseDto,
} from '../dto/seo-meta-write-response.dto';
import { SeoMetaWriteService } from '../seo-meta-write/seo-meta-write.service';
import {
  SeoMetaWriteEstimateQueryDto,
  StartSeoMetaWriteDto,
} from '../dto/seo-meta-write-request.dto';
import {
  FaqWriteEstimateResponseDto,
  FaqWriteResponseDto,
  FaqWriteStateResponseDto,
} from '../dto/faq-write-response.dto';
import { TextReviseRunDto } from '../dto/text-revise-response.dto';
import { TextReviseService } from '../text-revise/text-revise.service';
import { FaqWriteService } from '../faq-write/faq-write.service';
import { isProposalRunKind, type ProposalRunKind, type RunKind } from '../draft-quality/run-regen';
import { MarkAutoTextReadDto } from '../dto/auto-text-read-request.dto';
import { AutoTextReadDto } from '../dto/auto-text-read-response.dto';
import {
  AUTO_TEXT_RUN_KINDS,
  autoTextKindOfRun,
  type AutoTextRunKind,
} from './content-draft.constants';
import { AutoTextReadService } from './auto-text-read.service';
import { ContentDraftService } from './content-draft.service';

interface RequestUser {
  userId: string;
}

/** Общие части описаний отказов: версия без текста, контекст досье и глоссария, цена этапов. */
const NO_CHAPTERS_CONFLICT = 'SOURCE_HAS_NO_CHAPTERS: the version has no chapter text';
const CONTEXT_CONFLICTS =
  'DOSSIER_STALE: the source changed after the dossier, rebuild it; RUN_LANGUAGE_UNFINISHED: the translation run is still writing this version; DRAFT_DOSSIER_MISSING: the run dossier of a translated version is gone';
const SPEND_CONFLICTS =
  'LLM_CEILING_REACHED: the spending ceiling is reached; DOSSIER_TOO_LONG: the dossier is not built and its summary is refused at the start (estimate dossier.refusedTooLong)';
const STAGE_CONFLICTS = 'LLM_NO_PRICE; LLM_STAGE_DISABLED';

const WRITE_START_CONFLICTS = [
  'DRAFT_IN_PROGRESS: a summary run is being built',
  NO_CHAPTERS_CONFLICT,
  CONTEXT_CONFLICTS,
  SPEND_CONFLICTS,
  STAGE_CONFLICTS,
].join('; ');

/**
 * Отказы старта хода анализа - те же, что у хода пересказа (решение арбитра `F07 | F07-1a`, К2):
 * строка собирается из тех же частей, а не копией и не подменой по тексту.
 */
const ANALYSIS_START_CONFLICTS = [
  'DRAFT_IN_PROGRESS: an analysis run is being built',
  NO_CHAPTERS_CONFLICT,
  CONTEXT_CONFLICTS,
  SPEND_CONFLICTS,
  STAGE_CONFLICTS,
  'DRAFT_TOO_LONG is not a start refusal: a step whose input does not fit even as chapter summaries is marked with it and the run goes on',
].join('; ');

/**
 * Отказы оценки хода анализа - только то, что бросает `AnalysisWriteService.estimateOf`: версия
 * без текста глав (или источник досье без них), отказы контекста `draftContext` и оценщиков
 * этапов. Потолка, строящегося хода и отказа сводки досье оценка не бросает: `refusedTooLong` -
 * поле ответа.
 */
const ANALYSIS_ESTIMATE_CONFLICTS = [
  'SOURCE_HAS_NO_CHAPTERS: the version or the dossier source has no chapter text',
  CONTEXT_CONFLICTS,
  STAGE_CONFLICTS,
].join('; ');

/**
 * Отказы старта хода мира (`F08-4a`): общие части ходов и свои - нет анализа с героем `main`
 * (решение арбитра `F08 | F08-4`, Q4), язык без эталона хода (Q5, `F08 | F08-9` Q2).
 */
const WORLD_CONFLICTS =
  'WORLD_ANALYSIS_MISSING: the version has no analysis or no main character in it; WORLD_LANGUAGE_UNSUPPORTED: no Write World sample for the language of the version';

const WORLD_START_CONFLICTS = [
  'DRAFT_IN_PROGRESS: a world run is being built',
  WORLD_CONFLICTS,
  NO_CHAPTERS_CONFLICT,
  CONTEXT_CONFLICTS,
  SPEND_CONFLICTS,
  STAGE_CONFLICTS,
].join('; ');

const WORLD_ESTIMATE_CONFLICTS = [
  WORLD_CONFLICTS,
  'SOURCE_HAS_NO_CHAPTERS: the version or the dossier source has no chapter text',
  CONTEXT_CONFLICTS,
  STAGE_CONFLICTS,
].join('; ');

const SEO_CORE_START_CONFLICTS = [
  'DRAFT_IN_PROGRESS: an SEO core run is being built',
  'LLM_CEILING_REACHED: the spending ceiling is reached',
  STAGE_CONFLICTS,
].join('; ');

const SEO_META_START_CONFLICTS = [
  'SEO_META_NO_KEYWORDS: the main_meta and main_description sections of the SEO core are empty',
  'SEO_META_NOTHING_TO_WRITE: main_meta is empty and the version has no description or summary',
  'DRAFT_IN_PROGRESS: a meta run is being built',
  'LLM_CEILING_REACHED: the spending ceiling is reached',
  STAGE_CONFLICTS,
].join('; ');

/** Отказы до операции хода «Write FAQ» (решение `F09 | F09-7a` Q7, Q9): оценка и старт. */
const FAQ_SOURCE_CONFLICTS =
  'SEO_FAQ_NO_KEYWORDS: the main_faq section of the SEO core is empty; SEO_FAQ_NO_SOURCE: the version has neither a summary nor an analysis';

const FAQ_START_CONFLICTS = [
  FAQ_SOURCE_CONFLICTS,
  'DRAFT_IN_PROGRESS: an FAQ run is being built',
  'LLM_CEILING_REACHED: the spending ceiling is reached',
  STAGE_CONFLICTS,
].join('; ');

const WORLD_ITEM_CONFLICTS =
  'WORLD_WRITE_NOT_READY: the run is building, failed or discarded; WORLD_REGEN_IN_PROGRESS: this block is being regenerated';

/** Ответ общих ручек решений по ходу: форма зависит от вида строки (`F07-1b`, В6). */
const RUN_RESPONSE = {
  schema: {
    oneOf: [
      { $ref: getSchemaPath(SummaryWriteDto) },
      { $ref: getSchemaPath(AnalysisWriteDto) },
      { $ref: getSchemaPath(WorldWriteDto) },
      { $ref: getSchemaPath(TextReviseRunDto) },
    ],
  },
};

/** Отмена хода: ходы «Build SEO core» (`F09-3`), «Generate meta from core» (`F09-6`) и «Write FAQ» (`F09-7a`) тоже. */
const DISCARD_RUN_RESPONSE = {
  schema: {
    oneOf: [
      { $ref: getSchemaPath(SummaryWriteDto) },
      { $ref: getSchemaPath(AnalysisWriteDto) },
      { $ref: getSchemaPath(WorldWriteDto) },
      { $ref: getSchemaPath(SeoCoreWriteDto) },
      { $ref: getSchemaPath(SeoMetaWriteResponseDto) },
      { $ref: getSchemaPath(FaqWriteResponseDto) },
      { $ref: getSchemaPath(TextReviseRunDto) },
    ],
  },
};

/** Ход после отмены — свой ответ каждого вида. */
type DiscardedRun =
  | SummaryWriteDto
  | AnalysisWriteDto
  | WorldWriteDto
  | SeoCoreWriteDto
  | SeoMetaWriteResponseDto
  | FaqWriteResponseDto
  | TextReviseRunDto;

/** Ответ «Accept all»: ход анализа - со списком пропущенных пунктов (решение арбитра `F07 | F07-3`, п.7). */
const ACCEPT_ALL_RESPONSE = {
  schema: {
    oneOf: [
      { $ref: getSchemaPath(SummaryWriteDto) },
      { $ref: getSchemaPath(AnalysisAcceptAllDto) },
      { $ref: getSchemaPath(WorldAcceptAllDto) },
    ],
  },
};

/** Содержимое предложения: ход анализа или ход мира (`F08-4a`). */
const PROPOSAL_RESPONSE = {
  schema: {
    oneOf: [
      { $ref: getSchemaPath(AnalysisWriteValueDto) },
      { $ref: getSchemaPath(WorldWriteValueDto) },
    ],
  },
};

/** Вид хода в маршруте отметки «прочитано» - вид автотекста версии (`T184`). */
const READ_RUN_KINDS = Object.values(AUTO_TEXT_RUN_KINDS);
const READ_KIND_PIPE = new ParseEnumPipe(
  Object.fromEntries(READ_RUN_KINDS.map((kind) => [kind, kind])),
);

/** «Accept» правки `F10-1`: код вида при изменённом тексте (решение арбитра В4). */
const TEXT_REVISE_CONFLICTS =
  'TEXT_REVISE_ITEM_UNKNOWN: the revise run has no such target; TEXT_REVISE_ITEM_NOT_PROPOSED: the revision is not a proposal (or not the one with expectedPrint); a revision of a summary text changed after the start - SUMMARY_FIELD_CHANGED, of an analysis block - ANALYSIS_BLOCK_CHANGED (current - its content; the revision becomes stale); SUMMARY_FULL_UNFINISHED: a revision of the brief while the full summary has no text';

const ITEM_CONFLICTS =
  'SUMMARY_WRITE_NOT_READY: the run is building, failed or discarded; SUMMARY_REGEN_IN_PROGRESS: this text is being regenerated';

/** «Accept» на опубликованной версии (`T196`): пересказ и анализ. */
const READ_CONFLICTS =
  'AUTO_TEXT_READ_REQUIRED: the version is published and readConfirmed or the print is missing; AUTO_TEXT_NOT_READ: the version is published and earlier model text of the tab is not marked read; SUMMARY_PROPOSAL_CHANGED: the summary proposal is not the one with the print';

/** Кто подтвердил «прочитано» в «Accept» (`T196`); без подтверждения - `null`. */
const readerOf = (confirmed: boolean | undefined, req: { user: RequestUser }): string | null =>
  confirmed === true ? req.user.userId : null;

const ANALYSIS_ITEM_CONFLICTS =
  'ANALYSIS_WRITE_NOT_READY: the run is building, failed or discarded; ANALYSIS_REGEN_IN_PROGRESS: this block is being regenerated';

/**
 * Ходы «Write Summary» (`F06-2`), «Write Analysis» (`F07-1a`) и «Write World» (`F08-4a`; «Accept» тоже
 * часть хода - решение арбитра `F08 | F08-4`, Q2) - только `admin` (U6): оценка,
 * старт, ход, предложения, «Accept», «Regenerate», отмена и отметка редактора «прочитано»
 * (`versions/:id/drafts/:kind/read`, `T184`). Заготовки из досье сняты все
 * (Summary `F05-10` в `F06-3`, Analysis `F05-11` в `F07-3a`, решение арбитра `F07 | F07-3`):
 * маршрутов `drafts/:kind` и `content-drafts/:id/discard` больше нет.
 */
@ApiTags('admin')
@ApiBearerAuth()
@ApiExtraModels(
  SummaryWriteDto,
  AnalysisWriteDto,
  AnalysisAcceptAllDto,
  WorldWriteDto,
  WorldAcceptAllDto,
  AnalysisWriteValueDto,
  WorldWriteValueDto,
  SeoCoreWriteDto,
  SeoMetaWriteResponseDto,
  FaqWriteResponseDto,
  TextReviseRunDto,
)
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.Admin)
@Controller('admin')
export class ContentDraftController {
  constructor(
    private readonly drafts: ContentDraftService,
    private readonly summaryWrite: SummaryWriteService,
    private readonly analysisWrite: AnalysisWriteService,
    private readonly worldWrite: WorldWriteService,
    private readonly seoCoreWrite: SeoCoreWriteService,
    private readonly seoMetaWrite: SeoMetaWriteService,
    private readonly autoTextRead: AutoTextReadService,
    private readonly faqWrite: FaqWriteService,
    private readonly textRevise: TextReviseService,
  ) {}

  /**
   * Развилка общих ручек `content-drafts/:id/*` по виду строки хода (`F07-1b`, решение арбитра
   * `F07 | F07-1`, В6): одна выборка вида, дальше - сервис своего вида по таблице (решение арбитра
   * `F08 | F08-4`, Q10: вид без своей записи не собирается); иной вид или нет строки - 404.
   */
  private async byKind<R>(id: string, handlers: Record<RunKind, () => Promise<R>>): Promise<R> {
    return handlers[await this.drafts.runKindOf(id)]();
  }

  /**
   * Развилка ручек предложений (`F09 | F09-3` Q2): вид хода без предложений (`seo_core_write`) - 404,
   * как строка не хода.
   */
  private async byProposalKind<R>(
    id: string,
    handlers: Record<ProposalRunKind, () => Promise<R>>,
  ): Promise<R> {
    const kind = await this.drafts.runKindOf(id);
    if (!isProposalRunKind(kind)) throw new NotFoundException('Run not found');
    return handlers[kind]();
  }

  // Ход «Build SEO core» (`F09-3`, `features/F09-seo-core/tech.md` §4; решение арбитра `F09 | F09-3`
  // Q1): маршруты как у соседних ходов; предложений нет - отмена общей `content-drafts/:id/discard-run`.

  @Get('versions/:id/drafts/seo_core_write/estimate')
  @ApiOperation({
    summary:
      'Upper cost estimate of the SEO core run: the expansion of the template seed by the model and the classification of the queries in batches, each call × 2',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: SeoCoreWriteEstimateDto })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  @ApiConflictResponse({ description: STAGE_CONFLICTS })
  seoCoreEstimate(@Param('id', ParseUUIDPipe) id: string): Promise<SeoCoreWriteEstimateDto> {
    return this.seoCoreWrite.estimate(id);
  }

  @Get('versions/:id/drafts/seo_core_write')
  @ApiOperation({
    summary:
      'The latest SEO core run that is not discarded, in any status: its steps, classification batches and spending; null - none',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: SeoCoreWriteStateDto })
  seoCoreLatest(@Param('id', ParseUUIDPipe) id: string): Promise<SeoCoreWriteStateDto> {
    return this.seoCoreWrite.latest(id);
  }

  @Post('versions/:id/drafts/seo_core_write')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      '«Build SEO core»: template seed, expansion by the model, cleaning, classification and the write of the SEO core of the version in the background under its own operation; unlocked keywords are placed again, locked ones keep their target; the previous ready or failed run is discarded',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiAcceptedResponse({ type: SeoCoreWriteDto })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  @ApiConflictResponse({ description: SEO_CORE_START_CONFLICTS })
  @ApiServiceUnavailableResponse({ description: 'LLM_DISABLED: no OpenRouter key' })
  seoCoreStart(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StartContentDraftDto,
    @Req() req: { user: RequestUser },
  ): Promise<SeoCoreWriteDto> {
    return this.seoCoreWrite.start(
      id,
      dto.limitUsd != null ? new Prisma.Decimal(dto.limitUsd) : undefined,
      req.user.userId,
    );
  }

  // Ход «Generate meta from core» (`F09-6`, `features/F09-seo-core/tech.md` §7; решение арбитра
  // `F09 | F09-6` Q3): маршруты как у сборки ядра; предложение принимает форма версии (Q2), отмена -
  // общая `content-drafts/:id/discard-run`.

  @Get('versions/:id/drafts/seo_meta_write/estimate')
  @ApiOperation({
    summary:
      'Upper cost estimate of the meta run: one call per non-empty section (main_description, main_meta), each × 3; metaOnly=true - the meta call only',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: SeoMetaWriteEstimateResponseDto })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  @ApiConflictResponse({
    description: `SEO_META_NO_KEYWORDS: both sections are empty; SEO_META_NOTHING_TO_WRITE: main_meta is empty and the version has no description or summary; ${STAGE_CONFLICTS}`,
  })
  seoMetaEstimate(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: SeoMetaWriteEstimateQueryDto,
  ): Promise<SeoMetaWriteEstimateResponseDto> {
    return this.seoMetaWrite.estimate(id, query.metaOnly === true);
  }

  @Get('versions/:id/drafts/seo_meta_write')
  @ApiOperation({
    summary:
      'The latest meta run that is not discarded, in any status: its steps, proposal and spending; null - none',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: SeoMetaWriteStateResponseDto })
  seoMetaLatest(@Param('id', ParseUUIDPipe) id: string): Promise<SeoMetaWriteStateResponseDto> {
    return this.seoMetaWrite.latest(id);
  }

  @Post('versions/:id/drafts/seo_meta_write')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      '«Generate meta from core»: the version description from the main_description keywords, then the title and meta description of the main page from the main_meta keywords and that description, in the background under its own operation; metaOnly - the meta step only, from the saved description; an empty section is skipped; nothing is written to the version - the proposal is taken into the version form by the editor; the previous run is discarded',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiAcceptedResponse({ type: SeoMetaWriteResponseDto })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  @ApiConflictResponse({ description: SEO_META_START_CONFLICTS })
  @ApiServiceUnavailableResponse({ description: 'LLM_DISABLED: no OpenRouter key' })
  seoMetaStart(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StartSeoMetaWriteDto,
    @Req() req: { user: RequestUser },
  ): Promise<SeoMetaWriteResponseDto> {
    return this.seoMetaWrite.start(
      id,
      dto.limitUsd != null ? new Prisma.Decimal(dto.limitUsd) : undefined,
      req.user.userId,
      dto.metaOnly === true,
    );
  }

  // Ход «Write FAQ» (`F09-7a`, `features/F09-seo-core/tech.md` §8; решение арбитра `F09 | F09-7a`
  // Q4): маршруты как у меты, только `admin`; пары ход пишет сам статусом `draft`, отмена - общая
  // `content-drafts/:id/discard-run`.

  @Get('versions/:id/drafts/faq_write/estimate')
  @ApiOperation({
    summary:
      'Upper cost estimate of the FAQ run: the writer and the reviewer calls over the main_faq queries, the summary chapters and the analysis blocks, each × 2',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: FaqWriteEstimateResponseDto })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  @ApiConflictResponse({ description: `${FAQ_SOURCE_CONFLICTS}; ${STAGE_CONFLICTS}` })
  faqEstimate(@Param('id', ParseUUIDPipe) id: string): Promise<FaqWriteEstimateResponseDto> {
    return this.faqWrite.estimate(id);
  }

  @Get('versions/:id/drafts/faq_write')
  @ApiOperation({
    summary:
      'The latest FAQ run that is not discarded, in any status: its steps, written and dropped pairs and spending; null - none',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: FaqWriteStateResponseDto })
  faqLatest(@Param('id', ParseUUIDPipe) id: string): Promise<FaqWriteStateResponseDto> {
    return this.faqWrite.latest(id);
  }

  @Post('versions/:id/drafts/faq_write')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      '«Write FAQ»: question and answer pairs from the main_faq queries, each resting on a summary chapter or an analysis block with a verbatim quote, checked by code and by a reviewer model, in the background under its own operation; the draft pairs written by the previous run are replaced, read and manual pairs stay; at most 12 pairs per version; the previous run is discarded',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiAcceptedResponse({ type: FaqWriteResponseDto })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  @ApiConflictResponse({ description: FAQ_START_CONFLICTS })
  @ApiServiceUnavailableResponse({ description: 'LLM_DISABLED: no OpenRouter key' })
  faqStart(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StartContentDraftDto,
    @Req() req: { user: RequestUser },
  ): Promise<FaqWriteResponseDto> {
    return this.faqWrite.start(
      id,
      dto.limitUsd != null ? new Prisma.Decimal(dto.limitUsd) : undefined,
      req.user.userId,
    );
  }

  // Ход мира «Write World» (`F08-4a`, `features/F08-book-wiki/tech.md` §5): свои литеральные
  // маршруты выше `drafts/:kind/read`; предложения, «Accept», «Regenerate» и отмена - общие ручки
  // `content-drafts/:id/*` ниже, вид строки выбирает `byKind`.

  @Get('versions/:id/drafts/world_write/estimate')
  @ApiOperation({
    summary:
      'Upper cost estimate of the world run: the name forms on the whole version text, then per main character of the analysis the page and the external blocks, plus the reviewer of each step, each step × 2 passes',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: WorldWriteEstimateDto })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  @ApiConflictResponse({ description: WORLD_ESTIMATE_CONFLICTS })
  worldEstimate(@Param('id') id: string): Promise<WorldWriteEstimateDto> {
    return this.worldWrite.estimate(id);
  }

  @Get('versions/:id/drafts/world_write')
  @ApiOperation({
    summary:
      'The latest world run that is not discarded, in any status: its characters, steps, flags, dropped quotations and sources, what is written and what is proposed; null - none',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: WorldWriteStateDto })
  worldLatest(@Param('id') id: string): Promise<WorldWriteStateDto> {
    return this.worldWrite.latest(id);
  }

  @Post('versions/:id/drafts/world_write')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      '«Write World»: the pages of the main characters of the analysis (name forms, page, external blocks with checked sources) in the background under its own operation; new entities and empty blocks of an unpublished entity are written through the world import, the rest become proposals; the previous ready or failed run is discarded',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiAcceptedResponse({ type: WorldWriteDto })
  @ApiBadRequestResponse({
    description: 'DRAFT_LIMIT_TOO_LOW: below the limits of the dossier and glossary built first',
  })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  @ApiConflictResponse({ description: WORLD_START_CONFLICTS })
  @ApiServiceUnavailableResponse({ description: 'LLM_DISABLED: no OpenRouter key' })
  worldStart(
    @Param('id') id: string,
    @Body() dto: StartContentDraftDto,
    @Req() req: { user: RequestUser },
  ): Promise<WorldWriteDto> {
    return this.worldWrite.start(
      id,
      dto.limitUsd != null ? new Prisma.Decimal(dto.limitUsd) : undefined,
      req.user.userId,
    );
  }

  // Ход анализа «Write Analysis» (`F07-1a`, `features/F07-analysis-autofill/tech.md` §5-§6):
  // свои литеральные маршруты (решение арбитра `F07 | F07-1`, В6). Предложения, «Accept»,
  // «Regenerate» и отмена хода - общие ручки `content-drafts/:id/*` ниже, вид строки выбирает
  // `byKind`; содержимое предложения хода анализа - `GET content-drafts/:id/items/:index`.

  @Get('versions/:id/drafts/analysis_write/estimate')
  @ApiOperation({
    summary:
      'Upper cost estimate of the analysis run: steps 1-5, each reads the whole version text, plus the reviewer of each step, each step × 2 passes of the author and the reviewer',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: AnalysisWriteEstimateDto })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  @ApiConflictResponse({ description: ANALYSIS_ESTIMATE_CONFLICTS })
  analysisEstimate(@Param('id') id: string): Promise<AnalysisWriteEstimateDto> {
    return this.analysisWrite.estimate(id);
  }

  @Get('versions/:id/drafts/analysis_write')
  @ApiOperation({
    summary:
      'The latest analysis run that is not discarded, in any status: its steps, flags, dropped quotations, what is written and what is proposed; null - none',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: AnalysisWriteStateDto })
  analysisLatest(@Param('id') id: string): Promise<AnalysisWriteStateDto> {
    return this.analysisWrite.latest(id);
  }

  @Post('versions/:id/drafts/analysis_write')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      '«Write Analysis»: steps 1-5 (card and characters, key quotations and style, interpretations, blocks for the reader, external blocks with checked sources) in the background under its own operation; blocks empty at the start of an unpublished version are written through the import, the rest become proposals; the previous ready or failed run is discarded',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiAcceptedResponse({ type: AnalysisWriteDto })
  @ApiBadRequestResponse({
    description: 'DRAFT_LIMIT_TOO_LOW: below the limits of the dossier and glossary built first',
  })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  @ApiConflictResponse({ description: ANALYSIS_START_CONFLICTS })
  @ApiServiceUnavailableResponse({ description: 'LLM_DISABLED: no OpenRouter key' })
  analysisStart(
    @Param('id') id: string,
    @Body() dto: StartContentDraftDto,
    @Req() req: { user: RequestUser },
  ): Promise<AnalysisWriteDto> {
    return this.analysisWrite.start(
      id,
      dto.limitUsd != null ? new Prisma.Decimal(dto.limitUsd) : undefined,
      req.user.userId,
    );
  }

  // Ход пересказа «Write Summary» (`F06-2`, `tech.md` §6): литеральные маршруты выше `:kind`, иначе
  // вид ушёл бы в `KIND_PIPE` и ответил 400.

  @Get('versions/:id/drafts/summary_write/estimate')
  @ApiOperation({
    summary:
      'Upper cost estimate of the summary run: every section of the dossier plan, the full and the very short summary, each text × 2 passes of the author and the reviewer',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: SummaryWriteEstimateDto })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  @ApiConflictResponse({ description: WRITE_START_CONFLICTS })
  writeEstimate(@Param('id') id: string): Promise<SummaryWriteEstimateDto> {
    return this.summaryWrite.estimate(id);
  }

  @Get('versions/:id/drafts/summary_write')
  @ApiOperation({
    summary:
      'The latest summary run that is not discarded, in any status: its texts, flags, what is written and what is proposed; null - none',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: SummaryWriteStateDto })
  writeLatest(@Param('id') id: string): Promise<SummaryWriteStateDto> {
    return this.summaryWrite.latest(id);
  }

  @Post('versions/:id/drafts/summary_write')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      '«Write Summary»: the sections of the dossier plan, then the full and the very short summary, in the background under its own operation; empty fields of an unpublished version are written, the rest become proposals; the previous ready or failed run is discarded',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiAcceptedResponse({ type: SummaryWriteDto })
  @ApiBadRequestResponse({
    description: 'DRAFT_LIMIT_TOO_LOW: below the limits of the dossier and glossary built first',
  })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  @ApiConflictResponse({ description: WRITE_START_CONFLICTS })
  @ApiServiceUnavailableResponse({ description: 'LLM_DISABLED: no OpenRouter key' })
  writeStart(
    @Param('id') id: string,
    @Body() dto: StartContentDraftDto,
    @Req() req: { user: RequestUser },
  ): Promise<SummaryWriteDto> {
    return this.summaryWrite.start(
      id,
      dto.limitUsd != null ? new Prisma.Decimal(dto.limitUsd) : undefined,
      req.user.userId,
    );
  }

  // Отметка редактора «прочитано» (`T184`; решение арбитра 12.11.2026 `T184 | LEGACY-493 |
  // LEGACY-495`): без неё публикация версии с текстом модели в полях вкладки отказывает
  // `AUTO_TEXT_NOT_READ`. Текст модели, легший после отметки, снимает её сам.

  @Get('versions/:id/drafts/:kind/read')
  @ApiOperation({
    summary:
      'The editor «read» mark of the Summary or Analysis tab: when model text last landed in its fields and when the editor marked it read',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiParam({ name: 'kind', enum: READ_RUN_KINDS })
  @ApiOkResponse({ type: AutoTextReadDto })
  @ApiBadRequestResponse({ description: 'Not a UUID or not a run kind' })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  readState(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('kind', READ_KIND_PIPE) kind: AutoTextRunKind,
  ): Promise<AutoTextReadDto> {
    return this.autoTextRead.state(id, autoTextKindOfRun(kind));
  }

  @Post('versions/:id/drafts/:kind/read')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Mark the model text of the Summary or Analysis tab read: publication of the version stops refusing AUTO_TEXT_NOT_READ for this tab until model text lands again',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiParam({ name: 'kind', enum: READ_RUN_KINDS })
  @ApiOkResponse({ type: AutoTextReadDto })
  @ApiBadRequestResponse({ description: 'Not a UUID, not a run kind or autoTextAt is not a date' })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  @ApiConflictResponse({
    description:
      'AUTO_TEXT_RUN_BUILDING: a run of this kind is still writing; AUTO_TEXT_NONE: no model text has landed in these fields; AUTO_TEXT_CHANGED: newer model text landed than the autoTextAt the editor saw (current - the state now)',
  })
  markRead(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('kind', READ_KIND_PIPE) kind: AutoTextRunKind,
    @Body() dto: MarkAutoTextReadDto,
    @Req() req: { user: RequestUser },
  ): Promise<AutoTextReadDto> {
    return this.autoTextRead.mark(id, autoTextKindOfRun(kind), req.user.userId, dto.autoTextAt);
  }

  @Delete('versions/:id/drafts/:kind/read')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Remove the «read» mark of the Summary or Analysis tab' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiParam({ name: 'kind', enum: READ_RUN_KINDS })
  @ApiNoContentResponse({ description: 'The mark is removed' })
  @ApiBadRequestResponse({ description: 'Not a UUID or not a run kind' })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  unmarkRead(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('kind', READ_KIND_PIPE) kind: AutoTextRunKind,
  ): Promise<void> {
    return this.autoTextRead.unmark(id, autoTextKindOfRun(kind));
  }

  @Get('content-drafts/:id/items/:index')
  @ApiOperation({
    summary:
      'The content of a proposal of a ready analysis or world run: one field by the kind of the block, the others null; the run answer does not carry it',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiParam({ name: 'index', type: Number })
  @ApiOkResponse(PROPOSAL_RESPONSE)
  @ApiBadRequestResponse({
    description: 'ANALYSIS_ITEM_UNKNOWN, WORLD_ITEM_UNKNOWN: the run has no such block',
  })
  @ApiNotFoundResponse({
    description: 'Run not found (a summary run and a draft of another kind too)',
  })
  @ApiConflictResponse({
    description:
      'ANALYSIS_WRITE_NOT_READY, WORLD_WRITE_NOT_READY: the run is building, failed or discarded; ANALYSIS_ITEM_NOT_PROPOSED, WORLD_ITEM_NOT_PROPOSED: the block is not a proposal',
  })
  async proposal(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('index', ParseIntPipe) index: number,
  ): Promise<AnalysisWriteValueDto | WorldWriteValueDto> {
    // У хода пересказа содержимого предложения нет (текст - в его ответе): 404 сразу после выборки
    // вида. Анализ и мир читают строку ещё раз в своём сервисе (вид нужен до него).
    return this.byProposalKind<AnalysisWriteValueDto | WorldWriteValueDto>(id, {
      summary_write: () => Promise.reject(new NotFoundException('Run not found')),
      analysis_write: () => this.analysisWrite.proposal(id, index),
      world_write: () => this.worldWrite.proposal(id, index),
      // Предложение правки - в ответе строки (`before`/`after`): отдельной ручки нет.
      text_revise: () => Promise.reject(new NotFoundException('Run not found')),
    });
  }

  @Post('content-drafts/:id/items/:index/regenerate')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      'Regenerate one text of a ready summary run (the first text of a section also builds the full and the very short summary) or one block of a ready analysis run (sources of a step 5 block are opened again and added to the sources), under its own operation, with the editor remark in the author prompt; the kind of the run is taken from its row',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiParam({ name: 'index', type: Number })
  @ApiAcceptedResponse(RUN_RESPONSE)
  @ApiBadRequestResponse({
    description: 'SUMMARY_ITEM_UNKNOWN, ANALYSIS_ITEM_UNKNOWN: the run has no such text or block',
  })
  @ApiNotFoundResponse({ description: 'Run not found (a draft of another kind too)' })
  @ApiConflictResponse({
    description: `${ITEM_CONFLICTS}; SUMMARY_SECTIONS_UNFINISHED: not every section has a text (full); SUMMARY_FULL_UNFINISHED: no full summary with a text (brief); ${ANALYSIS_ITEM_CONFLICTS}; ANALYSIS_ITEM_NOT_REGENERABLE: theme links and sources are not regenerated on their own; ${WORLD_ITEM_CONFLICTS}; WORLD_ITEM_NOT_REGENERABLE: name forms are not regenerated on their own; LLM_CEILING_REACHED`,
  })
  @ApiServiceUnavailableResponse({ description: 'LLM_DISABLED: no OpenRouter key' })
  async regenerate(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('index', ParseIntPipe) index: number,
    @Body() dto: RegenerateSummaryItemDto,
    @Req() req: { user: RequestUser },
  ): Promise<SummaryWriteDto | AnalysisWriteDto | WorldWriteDto | TextReviseRunDto> {
    const remark = dto.remark || null;
    return this.byProposalKind<
      SummaryWriteDto | AnalysisWriteDto | WorldWriteDto | TextReviseRunDto
    >(id, {
      summary_write: () => this.summaryWrite.regenerate(id, index, remark, req.user.userId),
      analysis_write: () => this.analysisWrite.regenerate(id, index, remark, req.user.userId),
      world_write: () => this.worldWrite.regenerate(id, index, remark, req.user.userId),
      // Правку не перегенерируют: новая правка - новый старт (задание `F10-1` п.11).
      text_revise: () => Promise.reject(new NotFoundException('Run not found')),
    });
  }

  @Post('content-drafts/:id/items/:index/accept')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Accept a proposal of the summary run into its field when the field has not changed since (a section replaces the section of the same number, numbering never changes; beyond the last section - added at the end), or a proposal of the analysis run into its block when the content of the block has not changed since; the kind of the run is taken from its row',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiParam({ name: 'index', type: Number })
  @ApiOkResponse(RUN_RESPONSE)
  @ApiBadRequestResponse({
    description: 'SUMMARY_ITEM_UNKNOWN, ANALYSIS_ITEM_UNKNOWN: the run has no such text or block',
  })
  @ApiNotFoundResponse({ description: 'Run not found (a draft of another kind too)' })
  @ApiConflictResponse({
    description: `${READ_CONFLICTS}; ${ITEM_CONFLICTS}; SUMMARY_ITEM_NOT_PROPOSED: not a proposal; SUMMARY_FIELD_CHANGED: the field changed after the proposal (current - its content); SUMMARY_CHAPTER_CHANGE: the section moves to other reader chapters, repeat with confirmChapterChange; ${ANALYSIS_ITEM_CONFLICTS}; ANALYSIS_ITEM_NOT_PROPOSED: not a proposal; ANALYSIS_BLOCK_CHANGED: the block changed after the proposal (current - its content); ANALYSIS_PROPOSAL_CHANGED: the proposal is not the one with expectedPrint (it was regenerated); ANALYSIS_WRITE_REFUSED: the analysis refused the write, the references do not fit (errors); ${WORLD_ITEM_CONFLICTS}; WORLD_ITEM_NOT_PROPOSED: not a proposal; WORLD_BLOCK_CHANGED: the block of the entity changed after the proposal (current - its content); WORLD_PROPOSAL_CHANGED: the proposal is not the one with expectedPrint; WORLD_WRITE_REFUSED: the world import refused the write (errors); ${TEXT_REVISE_CONFLICTS}`,
  })
  async accept(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('index', ParseIntPipe) index: number,
    @Body() dto: AcceptSummaryItemDto,
    @Req() req: { user: RequestUser },
  ): Promise<SummaryWriteDto | AnalysisWriteDto | WorldWriteDto | TextReviseRunDto> {
    const confirm = {
      expectedPrint: dto.expectedPrint,
      readerId: readerOf(dto.readConfirmed, req),
    };
    return this.byProposalKind<
      SummaryWriteDto | AnalysisWriteDto | WorldWriteDto | TextReviseRunDto
    >(id, {
      summary_write: () =>
        this.summaryWrite.accept(id, index, dto.confirmChapterChange === true, confirm),
      analysis_write: () => this.analysisWrite.accept(id, index, confirm),
      world_write: () => this.worldWrite.accept(id, index, dto.expectedPrint),
      text_revise: () => this.textRevise.accept(id, index, confirm),
    });
  }

  @Post('content-drafts/:id/items/:index/discard')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Discard a proposal of a summary or analysis run: the field or the block is not touched',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiParam({ name: 'index', type: Number })
  @ApiOkResponse(RUN_RESPONSE)
  @ApiBadRequestResponse({
    description: 'SUMMARY_ITEM_UNKNOWN, ANALYSIS_ITEM_UNKNOWN: the run has no such text or block',
  })
  @ApiNotFoundResponse({ description: 'Run not found (a draft of another kind too)' })
  @ApiConflictResponse({
    description: `${ITEM_CONFLICTS}; SUMMARY_ITEM_NOT_PROPOSED: not a proposal; ${ANALYSIS_ITEM_CONFLICTS}; ANALYSIS_ITEM_NOT_PROPOSED: not a proposal; ${WORLD_ITEM_CONFLICTS}; WORLD_ITEM_NOT_PROPOSED: not a proposal`,
  })
  async discardItem(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('index', ParseIntPipe) index: number,
  ): Promise<SummaryWriteDto | AnalysisWriteDto | WorldWriteDto | TextReviseRunDto> {
    return this.byProposalKind<
      SummaryWriteDto | AnalysisWriteDto | WorldWriteDto | TextReviseRunDto
    >(id, {
      summary_write: () => this.summaryWrite.discardItem(id, index),
      analysis_write: () => this.analysisWrite.discardItem(id, index),
      world_write: () => this.worldWrite.discardItem(id, index),
      text_revise: () => this.textRevise.discardItem(id, index),
    });
  }

  @Post('content-drafts/:id/discard-run')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Discard a summary, analysis, world, SEO core, meta or FAQ run: one being built cancels its operation; the regenerations of its texts or blocks are cancelled; the fields, the blocks, the SEO core and the FAQ pairs already written are not touched',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse(DISCARD_RUN_RESPONSE)
  @ApiNotFoundResponse({ description: 'Run not found (a draft of another kind too)' })
  @ApiConflictResponse({
    description:
      'ANALYSIS_REGEN_IN_PROGRESS, WORLD_REGEN_IN_PROGRESS: an analysis or world run - a regeneration of its blocks keeps starting while the run is discarded, discard again',
  })
  async discardRun(@Param('id', ParseUUIDPipe) id: string): Promise<DiscardedRun> {
    return this.byKind<DiscardedRun>(id, {
      summary_write: () => this.summaryWrite.discard(id),
      analysis_write: () => this.analysisWrite.discard(id),
      world_write: () => this.worldWrite.discard(id),
      seo_core_write: () => this.seoCoreWrite.discard(id),
      seo_meta_write: () => this.seoMetaWrite.discard(id),
      faq_write: () => this.faqWrite.discard(id),
      text_revise: () => this.textRevise.discard(id),
    });
  }

  @Post('content-drafts/:id/accept-all')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Accept all proposals of the run one by one: a summary run - sections by number, then the full and the very short summary; an analysis run - interpretations, characters, key quotations, then the theme links',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: AcceptAllItemsDto, required: false })
  @ApiOkResponse(ACCEPT_ALL_RESPONSE)
  @ApiBadRequestResponse({
    description:
      'WORLD_ACCEPT_ALL_ITEMS: the body of a world run carries items - the run accepts all, nothing is written',
  })
  @ApiNotFoundResponse({ description: 'Run not found (a draft of another kind too)' })
  @ApiConflictResponse({
    description: `${READ_CONFLICTS}; ${ITEM_CONFLICTS}; ACCEPT_ALL_CHAPTER_CHANGE: a section moves to other reader chapters, accept it alone; SUMMARY_FIELD_CHANGED: a field changed after its proposal; a refusal in the middle of the pass carries acceptedIndexes and stoppedIndex (the item the pass stopped on); ANALYSIS_WRITE_NOT_READY: the analysis run is not ready (skipped - the items left as proposals before the stop). An analysis proposal refused on its own (ANALYSIS_WRITE_REFUSED, ANALYSIS_BLOCK_CHANGED, ANALYSIS_REGEN_IN_PROGRESS, ANALYSIS_PROPOSAL_CHANGED) is skipped: it stays a proposal, the answer is 200 and lists it in skipped with its code; a world proposal the same way (WORLD_WRITE_REFUSED, WORLD_BLOCK_CHANGED, WORLD_REGEN_IN_PROGRESS), WORLD_WRITE_NOT_READY stops the pass; TEXT_REVISE_ONE_BY_ONE: a revise run - every proposal is accepted on its own`,
  })
  async acceptAll(
    @Param('id', ParseUUIDPipe) id: string,
    // Тела может не быть вовсе. Умолчание, а не `| undefined`: с объединением тело не проверялось.
    @Body() dto: AcceptAllItemsDto = {},
    @Req() req: { user: RequestUser },
  ): Promise<SummaryWriteDto | AnalysisAcceptAllDto | WorldAcceptAllDto> {
    const confirm = { items: dto.items, readerId: readerOf(dto.readConfirmed, req) };
    return this.byProposalKind<SummaryWriteDto | AnalysisAcceptAllDto | WorldAcceptAllDto>(id, {
      summary_write: () => this.summaryWrite.acceptAll(id, confirm),
      analysis_write: () => this.analysisWrite.acceptAll(id, confirm),
      world_write: () => this.worldWrite.acceptAll(id, dto.items),
      // Правки принимаются по одной (решение арбитра `F10 | F10-1` В2).
      text_revise: () => Promise.resolve(this.textRevise.acceptAll()),
    });
  }
}
