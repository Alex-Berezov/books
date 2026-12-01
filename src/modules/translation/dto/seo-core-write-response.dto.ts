import { ApiProperty } from '@nestjs/swagger';
import { ContentDraftStatus, Language } from '@prisma/client';
import { LLM_MONEY_PROPERTY } from '../../llm/dto/llm-response.dto';
import { LlmOperationDto } from '../../llm-worker/dto/llm-operation.dto';
import { SEO_WRITE_STEPS } from '../seo-core-write/seo-core-write.data';

/** Оценка хода «Build SEO core» до старта (`F09-3`, `tech.md` §4 «Цена»). */
export class SeoCoreWriteEstimateDto {
  @ApiProperty({
    type: Number,
    description:
      'Up to N queries for the classification: the template seed, up to 300 queries of the model and the unlocked keywords of the core',
  })
  queries!: number;

  @ApiProperty({
    type: Number,
    description: 'Classification calls: the queries in batches of 100',
  })
  batches!: number;

  @ApiProperty({
    ...LLM_MONEY_PROPERTY,
    description:
      'Upper estimate: the expansion call and the classification calls, each × 2 (one retry with a remark); no volume provider (F09-4)',
  })
  stageUsd!: string;

  @ApiProperty({ ...LLM_MONEY_PROPERTY, description: 'Default operation limit: stageUsd × 1.5' })
  suggestedLimitUsd!: string;
}

export class SeoCoreWriteStepDto {
  @ApiProperty({ enum: SEO_WRITE_STEPS })
  name!: (typeof SEO_WRITE_STEPS)[number];

  @ApiProperty({
    enum: ['pending', 'done', 'skipped'],
    description: 'skipped - volume: no provider, the tier comes from the classification',
  })
  status!: 'pending' | 'done' | 'skipped';

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'seed - template queries; expand - queries of the model; clean - queries sent to the classification; classify - classified; write - written',
  })
  count!: number | null;
}

/** Ход «Build SEO core»: шаги, пакеты разметки, траты; ядро — `GET versions/:id/seo-core`. */
export class SeoCoreWriteDto {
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
      'Why the run failed: SEO_WRITE_INVALID_RESPONSE, SEO_WRITE_STEP_UNKNOWN, DRAFT_CANCELLED, STEP_ERROR',
  })
  failedReason!: string | null;

  @ApiProperty({ type: LlmOperationDto })
  operation!: LlmOperationDto;

  @ApiProperty({ type: [SeoCoreWriteStepDto] })
  steps!: SeoCoreWriteStepDto[];

  @ApiProperty({ type: Number, description: 'Classification batches of the run (0 before clean)' })
  batches!: number;

  @ApiProperty({ type: Number })
  batchesDone!: number;

  @ApiProperty({ ...LLM_MONEY_PROPERTY, description: 'Spent by the model calls of the run' })
  costUsd!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: string;
}

export class SeoCoreWriteStateDto {
  @ApiProperty({ type: SeoCoreWriteDto, nullable: true })
  draft!: SeoCoreWriteDto | null;
}
