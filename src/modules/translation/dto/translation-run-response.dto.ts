import { ApiProperty } from '@nestjs/swagger';
import { Language, TranslationRunLanguageStatus } from '@prisma/client';
import { LLM_MONEY_PROPERTY } from '../../llm/dto/llm-response.dto';
import { LlmOperationDto } from '../../llm-worker/dto/llm-operation.dto';
import { CompareContextLineDto, DossierContextLineDto } from './translation-compare-response.dto';
import { TranslationRunStageModelsDto } from './translation-run-request.dto';
import { TranslationRunAnalysisDto } from './translation-run-analysis.dto';
import { TranslationRunWorldDto } from './translation-run-world.dto';
import { TranslationRunSummaryDto } from './translation-run-summary.dto';

/**
 * Этап языка (`product.md` §2.3): строится досье, строится глоссарий, перевод кусков (с нарезкой
 * главы), проверка, сборка глав и полей версии (`F05-6`); у закончившего - его статус.
 * `assemble` - всё после закрытия последней главы: сборка глав со стыками моделью, итоговая
 * проверка, поля версии (`metadata`) и запись в черновик; шаг внутри него различает `reason`
 * паузы, а не `stage` (решение арбитра `T176 | F05-6`).
 */
export const TRANSLATION_RUN_STAGES = [
  'dossier',
  'glossary',
  'translate',
  'check',
  'assemble',
  'done',
  'failed',
  'cancelled',
] as const;
export type TranslationRunStage = (typeof TRANSLATION_RUN_STAGES)[number];

/** Response DTO — только Swagger, без `class-validator` (`STYLE_GUIDE.md` §7). */
export class TranslationRunLanguageDto {
  @ApiProperty({ enum: Language, enumName: 'Language' })
  language!: Language;

  @ApiProperty({ enum: TranslationRunLanguageStatus, enumName: 'TranslationRunLanguageStatus' })
  status!: TranslationRunLanguageStatus;

  @ApiProperty({ enum: TRANSLATION_RUN_STAGES })
  stage!: TranslationRunStage;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Code of the last stop of this language: a pause reason or a step failure code (LLM_PROVIDER_ERROR, DOSSIER_STALE, DOSSIER_LIMIT_TOO_LOW - the run limit left is lower than the dossier or glossary limit, amount in reasonUsd...). A failed language: METADATA_INVALID, METADATA_TOO_LONG, VERSION_HAS_TEXT (the existing version of the language got chapter content before the run attached it), VERSION_PUBLISHED (the version was published before the attach or while chapters were written; chapters already written stay), VERSION_EXISTS (runs before 13.11.2026 only), CREATE_REJECTED (text in reasonText), DRAFT_DELETED, NO_CHAPTERS_WRITTEN (no chapter could go to the draft), DOSSIER_STALE (the source changed while another language was writing its draft)',
  })
  reason!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Text of the service that refused to create the draft version (reason CREATE_REJECTED), up to 300 characters; empty otherwise',
  })
  reasonText!: string | null;

  @ApiProperty({
    type: [String],
    description:
      'Models that all refused by the data policy (NO_COMPLIANT_PROVIDER): pick another one in stageModels; empty otherwise',
  })
  reasonModels!: string[];

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    nullable: true,
    description:
      'Reason DOSSIER_LIMIT_TOO_LOW: the run limit with which the dossier or glossary operation fits (spent + reserved + its limit); resume with a run limit not lower than it. Empty otherwise',
  })
  reasonUsd!: string | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Reader chapter being translated' })
  chapterNumber!: number | null;

  @ApiProperty({ type: Number, nullable: true, description: '«Chapter N of M»: N, from 1' })
  chapterPosition!: number | null;

  @ApiProperty({ type: Number, description: '«Chapter N of M»: M' })
  chaptersTotal!: number;

  @ApiProperty({ type: Number, description: 'Closed pieces of the current chapter' })
  chunksDone!: number;

  @ApiProperty({ type: Number, description: 'Pieces of the current chapter; 0 before its split' })
  chunksTotal!: number;

  @ApiProperty({ type: Number })
  flaggedChunks!: number;

  @ApiProperty({
    type: Number,
    description: 'Chapters with a flag (seams, final check, not written): details in the report',
  })
  flaggedChapters!: number;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  glossaryId!: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Paused dossier or glossary operation this language waits for (DOSSIER_PAUSED)',
  })
  blockedByOperationId!: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Draft version this language writes into; empty before its creation or after its deletion. Stage assemble with a draft - chapters go into the draft',
  })
  draftVersionId!: string | null;

  @ApiProperty({
    type: () => TranslationRunSummaryDto,
    nullable: true,
    description:
      'Summary run of this language (Write Summary, F06-5); null - the run has no Write Summary or the language is not done',
  })
  summary!: TranslationRunSummaryDto | null;

  @ApiProperty({
    type: () => TranslationRunAnalysisDto,
    nullable: true,
    description:
      'Analysis run of this language (Write Analysis, F07-3b); null - the run has no Write Analysis or the language is not done',
  })
  analysis!: TranslationRunAnalysisDto | null;

  @ApiProperty({
    type: () => TranslationRunWorldDto,
    nullable: true,
    description:
      'World run of this language (Write World, F08-9b); null - the run has no Write World or the language is not done',
  })
  world!: TranslationRunWorldDto | null;
}

export class TranslationRunDto {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, format: 'uuid', description: 'Translation source version' })
  bookVersionId!: string;

  @ApiProperty({ enum: Language, enumName: 'Language' })
  sourceLanguage!: Language;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  dossierId!: string | null;

  @ApiProperty({
    type: () => TranslationRunStageModelsDto,
    description: 'Stage models of this run over its snapshot',
  })
  stageModels!: TranslationRunStageModelsDto;

  @ApiProperty({
    type: Boolean,
    description:
      'Write Summary (F06-5): the summary run of a language starts by itself when it is done',
  })
  writeSummary!: boolean;

  @ApiProperty({
    type: Boolean,
    description:
      'Write Analysis (F07-3b): the analysis run of a language starts by itself when it is done',
  })
  writeAnalysis!: boolean;

  @ApiProperty({
    type: Boolean,
    description:
      'Write World (F08-9b): the world run of a language starts by itself after its analysis run is ready',
  })
  writeWorld!: boolean;

  @ApiProperty({
    type: () => LlmOperationDto,
    description: 'Progress and pause live here: status, pauseReason, spent and limit',
  })
  operation!: LlmOperationDto;

  @ApiProperty({
    type: () => [LlmOperationDto],
    description:
      'Dossier and glossary operations of this run, and the paused ones its languages wait for (blockedByOperationId): own limit and spent, cancel and resume via /admin/llm/operations/:id; the run operation itself is not here',
  })
  operations!: LlmOperationDto[];

  @ApiProperty({ type: () => [TranslationRunLanguageDto] })
  languages!: TranslationRunLanguageDto[];

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;
}

/** Кто запустил (решение арбитра `F05 | F05-8`, В4): только эти поля пользователя. */
export class TranslationRunAuthorDto {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String })
  email!: string;

  @ApiProperty({ type: String, nullable: true })
  name!: string | null;
}

/** Модели этапа, выбранные у запуска: снимок операции и переопределение запуска. */
export class TranslationRunStageModelDto {
  @ApiProperty({ type: String, example: 'translate' })
  stage!: string;

  @ApiProperty({ type: String, example: 'anthropic/claude-sonnet-5.5' })
  model!: string;

  @ApiProperty({ type: String, isArray: true })
  fallbacks!: string[];
}

/** Чем кончился язык запуска - для истории; денег по языкам нет (F05-6 6c, В8). */
export class TranslationRunLanguageResultDto {
  @ApiProperty({ enum: Language, enumName: 'Language' })
  language!: Language;

  @ApiProperty({ enum: TranslationRunLanguageStatus, enumName: 'TranslationRunLanguageStatus' })
  status!: TranslationRunLanguageStatus;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Code of the last stop of this language, as `reason` of the run progress',
  })
  reason!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Text of the service that refused to create the draft version (reason CREATE_REJECTED), up to 300 characters; empty otherwise',
  })
  reasonText!: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Draft version of this language; empty before its creation or after its deletion',
  })
  draftVersionId!: string | null;

  @ApiProperty({
    type: () => TranslationRunSummaryDto,
    nullable: true,
    description:
      'Summary run of this language (Write Summary, F06-5); null - the run has no Write Summary or the language is not done',
  })
  summary!: TranslationRunSummaryDto | null;

  @ApiProperty({
    type: () => TranslationRunAnalysisDto,
    nullable: true,
    description:
      'Analysis run of this language (Write Analysis, F07-3b); null - the run has no Write Analysis or the language is not done',
  })
  analysis!: TranslationRunAnalysisDto | null;

  @ApiProperty({
    type: () => TranslationRunWorldDto,
    nullable: true,
    description:
      'World run of this language (Write World, F08-9b); null - the run has no Write World or the language is not done',
  })
  world!: TranslationRunWorldDto | null;
}

/**
 * Строка запуска в списке книги: итог по языкам без хода (глава, куски, этап) - ход в
 * `GET /admin/translation-runs/:id`.
 */
export class TranslationRunListItemDto {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, format: 'uuid', description: 'Translation source version' })
  bookVersionId!: string;

  @ApiProperty({ enum: Language, enumName: 'Language' })
  sourceLanguage!: Language;

  @ApiProperty({ enum: Language, enumName: 'Language', isArray: true })
  languages!: Language[];

  @ApiProperty({
    type: () => TranslationRunStageModelsDto,
    description: 'Stage models of this run over its snapshot',
  })
  stageModels!: TranslationRunStageModelsDto;

  @ApiProperty({
    type: Boolean,
    description:
      'Write Summary (F06-5): the summary run of a language starts by itself when it is done',
  })
  writeSummary!: boolean;

  @ApiProperty({
    type: Boolean,
    description:
      'Write Analysis (F07-3b): the analysis run of a language starts by itself when it is done',
  })
  writeAnalysis!: boolean;

  @ApiProperty({
    type: Boolean,
    description:
      'Write World (F08-9b): the world run of a language starts by itself after its analysis run is ready',
  })
  writeWorld!: boolean;

  @ApiProperty({
    type: () => LlmOperationDto,
    description: 'Status, pause reason, spent and limit of the run',
  })
  operation!: LlmOperationDto;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({
    type: () => TranslationRunAuthorDto,
    nullable: true,
    description: 'Who started the run; empty when the user is deleted',
  })
  createdBy!: TranslationRunAuthorDto | null;

  @ApiProperty({
    type: () => [TranslationRunStageModelDto],
    description:
      'Models chosen for the run by stage, in the pipeline order: the snapshot and the run override of the steps of the run (split to final check); whether a stage runs is read from the live setting at the call; the dossier and glossary run on the live setting; the models actually called are in the report',
  })
  models!: TranslationRunStageModelDto[];

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    description:
      'Spent by all operations of the run (dossier, glossaries, retries, Write Summary, Write Analysis and Write World of its languages): totalUsd of its report',
  })
  costUsd!: string;

  @ApiProperty({ type: () => [TranslationRunLanguageResultDto] })
  results!: TranslationRunLanguageResultDto[];
}

export class TranslationRunLanguageEstimateDto {
  @ApiProperty({ enum: Language, enumName: 'Language' })
  language!: Language;

  @ApiProperty({
    type: () => CompareContextLineDto,
    nullable: true,
    description:
      'The glossary of this language is built first under its own operation; null - ready or building',
  })
  glossary!: CompareContextLineDto | null;

  @ApiProperty({ ...LLM_MONEY_PROPERTY, description: 'Contested joints by the split stage' })
  splitUsd!: string;

  @ApiProperty({ ...LLM_MONEY_PROPERTY, description: 'Upper estimate: one call per piece' })
  translateUsd!: string;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    description:
      'Upper estimate: one meaning check per piece and one per joint of pieces by a model of another family than the translator (no such model - 409 CHECK_MODEL_SAME_FAMILY), plus one Jev call per piece while the stage is on and priced',
  })
  checkUsd!: string;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    description:
      'Upper estimate: one final check call per chapter by a model of another family than the translator (no such model - 409 CHECK_MODEL_SAME_FAMILY)',
  })
  finalCheckUsd!: string;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    description:
      'Upper estimate: one call of the metadata stage (title, description, author, chapter titles)',
  })
  metadataUsd!: string;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    nullable: true,
    description:
      'Write Summary (F06-5), upper estimate by the source chapters: sections, full and very short, author and check twice each. Its own operation and limit - not in minLimitUsd; null without writeSummary',
  })
  summaryUsd!: string | null;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    nullable: true,
    description:
      'Write Analysis (F07-3b), upper estimate by the source chapters: five steps over empty blocks, author and check twice each - the function of the manual start. Its own operation and limit - not in minLimitUsd; null without writeAnalysis',
  })
  analysisUsd!: string | null;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    nullable: true,
    description:
      'Write World (F08-9b), upper estimate by the source chapters: as many main characters as an analysis allows and the upper bound of pairs, the function of the manual start. Its own operation and limit - not in minLimitUsd; null without writeWorld',
  })
  worldUsd!: string | null;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    nullable: true,
    description:
      'SEO core build before the sections (F09-8), upper estimate: LLM plus DataForSEO. Its own operation and limit - not in minLimitUsd; null without sections or when its stage is off',
  })
  seoCoreUsd!: string | null;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    description:
      'Split, translate, check, final check and metadata of this language, plus summaryUsd, analysisUsd, worldUsd and seoCoreUsd when they are set',
  })
  totalUsd!: string;
}

export class TranslationRunEstimateDto {
  @ApiProperty({ type: String, description: 'Translate model of the estimate' })
  translateModel!: string;

  @ApiProperty({ type: Number, description: 'Source chapters with text to translate' })
  chapters!: number;

  @ApiProperty({ type: Number, description: 'Pieces by code boundaries, per language' })
  chunks!: number;

  @ApiProperty({
    type: () => DossierContextLineDto,
    nullable: true,
    description:
      'The dossier is built first under its own operation (also a stale one); null - fresh and ready, or building',
  })
  dossier!: DossierContextLineDto | null;

  @ApiProperty({ type: () => [TranslationRunLanguageEstimateDto] })
  languages!: TranslationRunLanguageEstimateDto[];

  @ApiProperty({
    type: Boolean,
    description:
      'Translation estimates include an upper bound for a dossier and glossary not built yet',
  })
  upperBound!: boolean;

  @ApiProperty({ ...LLM_MONEY_PROPERTY, description: 'All languages: split, translate and check' })
  translationsUsd!: string;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    nullable: true,
    description:
      'All languages: Write Summary (F06-5), shown apart - its own operations and limits, not in minLimitUsd; null without writeSummary',
  })
  summaryUsd!: string | null;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    nullable: true,
    description:
      'All languages: Write Analysis (F07-3b), shown apart - its own operations and limits, not in minLimitUsd; null without writeAnalysis',
  })
  analysisUsd!: string | null;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    nullable: true,
    description:
      'All languages: Write World (F08-9b), upper estimate, shown apart - its own operations and limits, not in minLimitUsd; null without writeWorld',
  })
  worldUsd!: string | null;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    nullable: true,
    description:
      'All languages: SEO core builds before the sections (F09-8), LLM plus DataForSEO, shown apart - not in minLimitUsd; null without sections or when its stage is off',
  })
  seoCoreUsd!: string | null;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    description:
      'Translations plus the dossier and glossaries built first, plus summaryUsd, analysisUsd, worldUsd and seoCoreUsd',
  })
  totalUsd!: string;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    description:
      'The run limit cannot be lower: suggested limits of the dossier and glossaries built first',
  })
  minLimitUsd!: string;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    description: 'Default run limit (LlmBudget.defaultRunLimitUsd)',
  })
  defaultLimitUsd!: string;

  @ApiProperty({
    type: [Number],
    description:
      'Source chapters at 80% of the chapter length limit or longer (R8): a translation may not fit',
  })
  nearLimitChapters!: number[];
}
