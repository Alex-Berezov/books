import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { MONEY_DOC, MONEY_PATTERN, notUndefined, toMoneyString } from '../../llm/dto/llm-money';
import { Trim } from '../../../shared/validators/trim.decorator';
import { REGEN_REMARK_MAX } from '../summary-write/summary-write.constants';
import { REVISE_TARGETS_MAX } from '../text-revise/text-revise.constants';
import { REVISE_BLOCKS } from '../text-revise/text-revise.data';

/**
 * Тела и параметры запросов хода «Revise» (`F10-1`; `features/F10-text-revision/tech.md` §3). Вид
 * цели проверяет сервис: не из списка хода - 400 `TEXT_REVISE_TARGET_UNKNOWN` с кодом, а не общий
 * отказ формы.
 */

/** Длина параметра `targets` оценки: 20 целей JSON с запасом. */
const TARGETS_QUERY_MAX = 4000;

export class TextReviseTargetDto {
  @ApiProperty({ enum: ['summary', 'analysis'], description: 'Tab of the text' })
  @IsString()
  kind!: string;

  @ApiPropertyOptional({
    enum: ['brief', 'full', 'section'],
    description: 'Summary: the very short, the full summary or a section',
  })
  @IsOptional()
  @IsString()
  part?: string;

  @ApiPropertyOptional({ type: Number, minimum: 1, description: 'Summary section: its number' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  number?: number;

  @ApiPropertyOptional({
    enum: REVISE_BLOCKS,
    description: 'Analysis: the block of steps 1-4 (a facts subfield - facts.<name>)',
  })
  @IsOptional()
  @IsString()
  block?: string;
}

export class StartTextReviseDto {
  @ApiProperty({ type: [TextReviseTargetDto], minItems: 1, maxItems: REVISE_TARGETS_MAX })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(REVISE_TARGETS_MAX)
  @ValidateNested({ each: true })
  @Type(() => TextReviseTargetDto)
  targets!: TextReviseTargetDto[];

  @ApiPropertyOptional({
    type: String,
    maxLength: REGEN_REMARK_MAX,
    description: 'What the editor asks to change in every target: it goes to the author prompt',
  })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(REGEN_REMARK_MAX)
  remark?: string;

  @ApiPropertyOptional({
    ...MONEY_DOC,
    description:
      'Limit of the whole request: shared between the targets by their estimates (limitUsd × target usd / stageUsd), so the operations together never spend more; below stageUsd of the estimate - 400 DRAFT_LIMIT_TOO_LOW; default - the estimate of each target × 1.5',
  })
  @ValidateIf(notUndefined)
  @Transform(toMoneyString)
  @Matches(MONEY_PATTERN, {
    message: 'limitUsd must be a non-negative amount with up to 8 decimals',
  })
  limitUsd?: string;
}

export class TextReviseEstimateQueryDto {
  @ApiProperty({
    type: String,
    maxLength: TARGETS_QUERY_MAX,
    description: 'The targets as a JSON array, the same form as targets of the start',
    example: '[{"kind":"summary","part":"brief"},{"kind":"analysis","block":"mainIdea"}]',
  })
  @IsString()
  @MaxLength(TARGETS_QUERY_MAX)
  targets!: string;

  @ApiPropertyOptional({
    type: String,
    maxLength: REGEN_REMARK_MAX,
    description: 'The editor remark: without it a section of the summary has nothing to revise',
  })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(REGEN_REMARK_MAX)
  remark?: string;
}
