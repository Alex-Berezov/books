import { ApiProperty } from '@nestjs/swagger';
import { ContentDraftStatus, Language, LlmOperationStatus, LlmPauseReason } from '@prisma/client';
import { LLM_MONEY_PROPERTY } from '../../llm/dto/llm-response.dto';
import { SeoCoverageResponseDto } from '../../seo-core/dto/seo-coverage-response.dto';
import { DraftRemarkCode } from '../draft-quality/text-checks';
import { REVIEW_KINDS } from '../summary-write/summary-write.data';
import { REVISE_NOTHING_REASONS } from '../text-revise/text-revise.constants';
import {
  REVISE_BLOCKS,
  REVISE_OUTCOMES,
  REVISE_VERDICTS,
  ReviseOutcome,
  ReviseVerdict,
} from '../text-revise/text-revise.data';
import { TEXT_REVISE_REVIEW_CODES } from '../text-revise/text-revise.prompts';

/**
 * Ход «Revise» (`F10-1`; `features/F10-text-revision/tech.md` §3): ответы оценки, старта и
 * состояния строки. Response DTO - только Swagger, без `class-validator` (`STYLE_GUIDE.md` §7).
 */

/** Коды замечаний правки: проверяющая (`TEXT_REVISE_REVIEW_CODES`) и код (`text-revise.checks.ts`). */
export const TEXT_REVISE_REMARK_CODES = [
  ...TEXT_REVISE_REVIEW_CODES,
  'REVISE_LOST_ELEMENT',
  'REVISE_TOO_WIDE',
  'REVISE_OVERSPAM',
  'LENGTH_OUT',
  'STRUCTURE_BROKEN',
] as const satisfies readonly DraftRemarkCode[];

export class TextReviseTargetResponseDto {
  @ApiProperty({ enum: ['summary', 'analysis'] })
  kind!: 'summary' | 'analysis';

  @ApiProperty({ enum: ['brief', 'full', 'section'], nullable: true, description: 'Summary only' })
  part!: 'brief' | 'full' | 'section' | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Summary section only' })
  number!: number | null;

  @ApiProperty({ enum: REVISE_BLOCKS, nullable: true, description: 'Analysis only' })
  block!: string | null;
}

export class TextReviseKeywordsDto {
  @ApiProperty({ type: [String] })
  primary!: string[];

  @ApiProperty({ type: [String] })
  secondary!: string[];
}

export class TextReviseRemarkDto {
  @ApiProperty({ enum: TEXT_REVISE_REMARK_CODES })
  code!: DraftRemarkCode;

  @ApiProperty({ type: String, description: 'A short fragment of the text' })
  where!: string;

  @ApiProperty({ type: String, description: 'What is wrong, in English' })
  note!: string;

  @ApiProperty({ enum: ['code', 'model'] })
  by!: 'code' | 'model';
}

export class TextReviseReviewDto {
  @ApiProperty({ enum: REVIEW_KINDS })
  kind!: (typeof REVIEW_KINDS)[number];

  @ApiProperty({ type: String, nullable: true, description: 'The reviewer model (answered)' })
  model!: string | null;
}

/**
 * Цель строки правки без покрытия ключей: ответ общих ручек решений `content-drafts/:id/*`
 * (решение арбитра `F10 | F10-1` В11 - oneOf общих ручек не несёт глубоких веток покрытия);
 * покрытие до и после - в `TextReviseItemDto` ручки состояния.
 */
export class TextReviseRunItemDto {
  @ApiProperty({
    type: Number,
    description: 'Index of the target in the run: the address of accept and discard',
  })
  index!: number;

  @ApiProperty({ type: TextReviseTargetResponseDto })
  target!: TextReviseTargetResponseDto;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The bulk run of the target (F10-4); always null for a single revision',
  })
  runId!: null;

  @ApiProperty({ type: String, format: 'uuid', description: 'The operation of this target' })
  operationId!: string;

  @ApiProperty({ enum: LlmOperationStatus, nullable: true, description: 'While building' })
  operationStatus!: LlmOperationStatus | null;

  @ApiProperty({ enum: LlmPauseReason, nullable: true, description: 'While building and paused' })
  pauseReason!: LlmPauseReason | null;

  @ApiProperty({
    type: String,
    description: 'Print of the saved text at the start: accept compares it with the text now',
  })
  basePrint!: string;

  @ApiProperty({
    type: String,
    description:
      'The saved text at the start: summary - its HTML, analysis - the JSON of the block as a string',
  })
  before!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The revision in the same form as before; null - none yet',
  })
  after!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Print of the proposal: expectedPrint of accept; null - no proposal',
  })
  print!: string | null;

  @ApiProperty({ type: String, nullable: true })
  remark!: string | null;

  @ApiProperty({
    type: TextReviseKeywordsDto,
    nullable: true,
    description: 'Keywords of the section the text did not carry at the start; null - none given',
  })
  keywords!: TextReviseKeywordsDto | null;

  @ApiProperty({ type: [TextReviseRemarkDto] })
  remarks!: TextReviseRemarkDto[];

  @ApiProperty({ type: TextReviseReviewDto, nullable: true })
  review!: TextReviseReviewDto | null;

  @ApiProperty({ enum: REVISE_VERDICTS, nullable: true })
  verdict!: ReviseVerdict | null;

  @ApiProperty({ type: String, nullable: true })
  authorModel!: string | null;

  @ApiProperty({ type: Number, enum: [1, 2] })
  attempt!: 1 | 2;

  @ApiProperty({ enum: REVISE_OUTCOMES })
  outcome!: ReviseOutcome;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'failed: a code of the refusal (STYLE_POOR, REVISE_*, LENGTH_OUT, DRAFT_TOO_LONG, DRAFT_INVALID_RESPONSE, DRAFT_CANCELLED)',
  })
  failedReason!: string | null;
}

/** Цель строки правки с покрытием ключей раздела до и после: ответ старта и ручки состояния. */
export class TextReviseItemDto extends TextReviseRunItemDto {
  @ApiProperty({ type: SeoCoverageResponseDto, nullable: true })
  coverageBefore!: SeoCoverageResponseDto | null;

  @ApiProperty({ type: SeoCoverageResponseDto, nullable: true })
  coverageAfter!: SeoCoverageResponseDto | null;
}

/** Шапка строки правки - общая у ответа общих ручек и ответа состояния. */
class TextReviseRowDto {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, format: 'uuid' })
  bookVersionId!: string;

  @ApiProperty({
    enum: ContentDraftStatus,
    description: 'ready while open (targets build inside it); discarded after discard-run',
  })
  status!: ContentDraftStatus;

  @ApiProperty({ enum: Language })
  language!: Language;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: string;
}

/** Строка правки в ответе общих ручек `content-drafts/:id/*`: цели без покрытия (В11). */
export class TextReviseRunDto extends TextReviseRowDto {
  @ApiProperty({ type: [TextReviseRunItemDto] })
  items!: TextReviseRunItemDto[];
}

/** Строка правки в ответе старта и `GET .../revisions/:draftId`: цели с покрытием. */
export class TextReviseDto extends TextReviseRowDto {
  @ApiProperty({ type: [TextReviseItemDto] })
  items!: TextReviseItemDto[];
}

export class TextReviseTargetEstimateDto {
  @ApiProperty({ type: TextReviseTargetResponseDto })
  target!: TextReviseTargetResponseDto;

  @ApiProperty({ ...LLM_MONEY_PROPERTY, description: 'Upper estimate: (author + reviewer) × 2' })
  usd!: string;

  @ApiProperty({ type: Number, description: 'Keywords the revision gets' })
  keywords!: number;
}

export class TextReviseEstimateDto {
  @ApiProperty({ type: [TextReviseTargetEstimateDto] })
  targets!: TextReviseTargetEstimateDto[];

  @ApiProperty({ ...LLM_MONEY_PROPERTY, description: 'Sum of the targets' })
  stageUsd!: string;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    description:
      'Default limit of all operations together: estimate × 1.5; limitUsd of the start is for the whole request and must be at least stageUsd',
  })
  suggestedLimitUsd!: string;
}

/** Причины 400 `TEXT_REVISE_NOTHING_TO_DO` - для описания ручек. */
export const NOTHING_TO_DO_REASONS = REVISE_NOTHING_REASONS.join(', ');
