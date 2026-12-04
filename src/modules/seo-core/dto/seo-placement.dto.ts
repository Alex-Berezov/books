import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { SeoTarget } from '@prisma/client';
import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';
import { SEO_CORE_LIMITS } from '../seo-core.limits';

/**
 * Место запроса в теле ручек ядра (F09-1, `tech.md` §3): раздел, сущность мира для `world_entity`,
 * причина для `excluded`. Общее у правки, добавления и группового переноса.
 */
export class SeoPlacementDto {
  @ApiProperty({ enum: SeoTarget, enumName: 'SeoTarget' })
  @IsEnum(SeoTarget)
  target!: SeoTarget;

  @ApiPropertyOptional({
    type: String,
    description:
      'World entity key of the same version; required for world_entity, ignored otherwise',
    maxLength: SEO_CORE_LIMITS.entityKey,
  })
  @IsOptional()
  @IsString()
  @MaxLength(SEO_CORE_LIMITS.entityKey)
  entityKey?: string;

  @ApiPropertyOptional({
    type: String,
    description: 'Reason for excluded (default "editor"); ignored for other targets',
    maxLength: SEO_CORE_LIMITS.excludeReason,
  })
  @IsOptional()
  @IsString()
  @MaxLength(SEO_CORE_LIMITS.excludeReason)
  excludeReason?: string;
}
