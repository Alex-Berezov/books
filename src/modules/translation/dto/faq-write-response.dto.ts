import { ApiProperty } from '@nestjs/swagger';
import { ContentDraftStatus, Language } from '@prisma/client';
import { LLM_MONEY_PROPERTY } from '../../llm/dto/llm-response.dto';
import { LlmOperationDto } from '../../llm-worker/dto/llm-operation.dto';
import {
  FAQ_ANSWER_SENTENCES_MAX,
  FAQ_CANDIDATES_MAX,
  FAQ_KEYWORDS_MAX,
  FAQ_REMARKS,
} from '../faq-write/faq-write.constants';
import { FAQ_ITEMS_MAX } from '../../../shared/constants/faq';
import {
  FAQ_DROP_REASONS,
  FAQ_STEP_STATUSES,
  FAQ_STEPS,
  type FaqDropReason,
  type FaqStepStatus,
} from '../faq-write/faq-write.data';

/** Оценка хода «Write FAQ» до старта (`F09-7a`, `tech.md` §8). */
export class FaqWriteEstimateResponseDto {
  @ApiProperty({
    type: Number,
    description: `Queries of the main_faq section sent to the model (at most ${FAQ_KEYWORDS_MAX}, by frequency)`,
  })
  keywords!: number;

  @ApiProperty({ type: Number, description: 'Summary chapters sent to the model' })
  summaryChapters!: number;

  @ApiProperty({ type: Number, description: 'Analysis blocks sent to the model' })
  analysisBlocks!: number;

  @ApiProperty({
    type: Number,
    description: 'Model calls: the writer (faq_write) and the reviewer (faq_review)',
  })
  calls!: number;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    description: `Upper estimate of the model: each call × ${FAQ_REMARKS + 1} (a retry with a remark); the review with ${FAQ_CANDIDATES_MAX} pairs and all sources`,
  })
  stageUsd!: string;

  @ApiProperty({ ...LLM_MONEY_PROPERTY, description: 'Default operation limit: stageUsd × 1.5' })
  suggestedLimitUsd!: string;
}

export class FaqWriteStepResponseDto {
  @ApiProperty({ enum: FAQ_STEPS })
  name!: (typeof FAQ_STEPS)[number];

  @ApiProperty({
    enum: FAQ_STEP_STATUSES,
    description:
      'skipped - review: no pair passed the code checks; failed - the model answer kept breaking the shape',
  })
  status!: FaqStepStatus;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'none_passed - no pair passed the checks, the pairs of the version are not touched; on ' +
      'save - no pair kept a main_faq query of the version, the previous draft pairs of the model ' +
      'are removed and nothing is written; ' +
      `limit_full - the ${FAQ_ITEMS_MAX} pairs of the version are taken by read and manual pairs; ` +
      'SEO_FAQ_INVALID_RESPONSE - failed',
  })
  note!: string | null;
}

/** Пара, которую ход не записал, и почему. */
export class FaqWriteDropResponseDto {
  @ApiProperty({ type: String })
  question!: string;

  @ApiProperty({
    enum: FAQ_DROP_REASONS,
    description:
      'NO_SUPPORT, CHAPTER_OUTSIDE, BLOCK_UNKNOWN, QUOTE_NOT_VERBATIM - the support of the answer ' +
      'does not hold; FACT_UNSUPPORTED - a number outside the source and the verified external ' +
      'analysis blocks; NO_KEYWORDS - closes no main_faq query of the version; EMPTY, TOO_LONG - ' +
      `the question or the answer; TOO_MANY_SENTENCES - the answer has more than ${FAQ_ANSWER_SENTENCES_MAX} ` +
      'sentences; WRONG_LANGUAGE - the question or the answer is not in the language of the ' +
      'version; DUPLICATE - the question repeats a read or manual pair of the version or a pair ' +
      'above it; REVIEW_DOUBT - the reviewer doubts it; ' +
      `LIMIT_FULL - over ${FAQ_ITEMS_MAX} pairs`,
  })
  reason!: FaqDropReason;
}

/** Ход «Write FAQ»: шаги, число записанных пар, отброшенные пары, траты. */
export class FaqWriteResponseDto {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, format: 'uuid' })
  bookVersionId!: string;

  @ApiProperty({ enum: ContentDraftStatus })
  status!: ContentDraftStatus;

  @ApiProperty({ enum: Language })
  language!: Language;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Why the run failed: SEO_FAQ_INVALID_RESPONSE, SEO_FAQ_NO_KEYWORDS, SEO_FAQ_NO_SOURCE ' +
      '(the section or the sources were emptied after the start), SEO_FAQ_STEP_UNKNOWN, ' +
      'DRAFT_CANCELLED, STEP_ERROR',
  })
  failedReason!: string | null;

  @ApiProperty({ type: LlmOperationDto })
  operation!: LlmOperationDto;

  @ApiProperty({ type: [FaqWriteStepResponseDto] })
  steps!: FaqWriteStepResponseDto[];

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Draft pairs written by the run; null - not written yet',
  })
  written!: number | null;

  @ApiProperty({ type: [FaqWriteDropResponseDto] })
  dropped!: FaqWriteDropResponseDto[];

  @ApiProperty({ ...LLM_MONEY_PROPERTY, description: 'Spent by the model calls of the run' })
  costUsd!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: string;
}

export class FaqWriteStateResponseDto {
  @ApiProperty({ type: FaqWriteResponseDto, nullable: true })
  draft!: FaqWriteResponseDto | null;
}
