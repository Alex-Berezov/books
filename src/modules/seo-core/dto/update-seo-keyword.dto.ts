import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { SeoTarget } from '@prisma/client';
import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';

/** Пределы ручек ядра (F09-1). */
export const SEO_CORE_LIMITS = {
  phrase: 200,
  excludeReason: 64,
  entityKey: 120,
  bulkIds: 500,
} as const;

/**
 * Куда положить запрос (F09-1, `tech.md` §3): раздел, сущность мира для `world_entity`, причина
 * для `excluded`. Любая правка редактора закрепляет строку (`editorLocked`, п.12): пересборка её
 * раздел больше не трогает.
 */
export class UpdateSeoKeywordDto {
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
