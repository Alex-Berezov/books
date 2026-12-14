import { ApiProperty } from '@nestjs/swagger';
import { ContentDraftStatus, Language } from '@prisma/client';
import { LLM_MONEY_PROPERTY } from '../../llm/dto/llm-response.dto';
import { LlmOperationDto } from '../../llm-worker/dto/llm-operation.dto';
import {
  SEO_META_DESCRIPTION_MAX,
  SEO_META_TITLE_MAX,
} from '../seo-meta-write/seo-meta-write.constants';
import {
  SEO_META_STEP_STATUSES,
  SEO_META_STEPS,
  type SeoMetaStepStatus,
} from '../seo-meta-write/seo-meta-write.data';

/** Оценка хода «Generate meta from core» до старта (`F09-6`, `tech.md` §7). */
export class SeoMetaWriteEstimateResponseDto {
  @ApiProperty({
    type: Number,
    description:
      'Keywords of the main_meta section sent to the model (at most 5 primary and 20 secondary), not all rows of the section',
  })
  metaKeywords!: number;

  @ApiProperty({
    type: Number,
    description:
      'Keywords of the main_description section sent to the model (at most 5 primary and 20 secondary), not all rows of the section; 0 when the version has no description or summary to write from (an analysis alone is not enough)',
  })
  descriptionKeywords!: number;

  @ApiProperty({
    type: Number,
    description: 'Model calls: one per non-empty section (meta, description)',
  })
  calls!: number;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    description: 'Upper estimate of the model: each call × 3 (two retries with a remark)',
  })
  stageUsd!: string;

  @ApiProperty({ ...LLM_MONEY_PROPERTY, description: 'Default operation limit: stageUsd × 1.5' })
  suggestedLimitUsd!: string;
}

export class SeoMetaWriteStepResponseDto {
  @ApiProperty({ enum: SEO_META_STEPS })
  name!: (typeof SEO_META_STEPS)[number];

  @ApiProperty({
    enum: SEO_META_STEP_STATUSES,
    description:
      'skipped - the section of the core is empty; failed - the model answer kept breaking the shape or length; in both the field of the step stays null in the proposal',
  })
  status!: SeoMetaStepStatus;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'no_keywords - skipped: the main_meta or main_description section is empty; ' +
      'no_source - skipped: the version has no description and no summary to write the description from (an analysis alone is not enough); ' +
      'meta_only - skipped: a meta-only run, the meta is written from the saved description; ' +
      'SEO_META_INVALID_RESPONSE - failed',
  })
  note!: string | null;
}

/**
 * Предложение хода: редактор принимает его в форму версии и сохраняет сам (решение `F09 | F09-6`
 * Q2); ход в версию ничего не пишет.
 */
export class SeoMetaProposalResponseDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description: `At most ${SEO_META_TITLE_MAX} characters`,
  })
  metaTitle!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: `At most ${SEO_META_DESCRIPTION_MAX} characters`,
  })
  metaDescription!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Version description as plain text, paragraphs separated by an empty line',
  })
  description!: string | null;
}

/** Ход «Generate meta from core»: шаги, предложение, траты. */
export class SeoMetaWriteResponseDto {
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
      'Why the run failed: SEO_META_NO_KEYWORDS (every step was skipped), SEO_META_INVALID_RESPONSE ' +
      '(no step is done), SEO_META_STEP_UNKNOWN, DRAFT_CANCELLED, STEP_ERROR',
  })
  failedReason!: string | null;

  @ApiProperty({ type: LlmOperationDto })
  operation!: LlmOperationDto;

  @ApiProperty({ type: [SeoMetaWriteStepResponseDto] })
  steps!: SeoMetaWriteStepResponseDto[];

  @ApiProperty({ type: SeoMetaProposalResponseDto })
  proposal!: SeoMetaProposalResponseDto;

  @ApiProperty({ ...LLM_MONEY_PROPERTY, description: 'Spent by the model calls of the run' })
  costUsd!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: string;
}

export class SeoMetaWriteStateResponseDto {
  @ApiProperty({ type: SeoMetaWriteResponseDto, nullable: true })
  draft!: SeoMetaWriteResponseDto | null;
}
