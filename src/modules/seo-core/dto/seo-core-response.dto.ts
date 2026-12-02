import { ApiProperty } from '@nestjs/swagger';
import { SeoIntent, SeoKeywordOrigin, SeoTarget, SeoVolumeTier } from '@prisma/client';
import type { SeoVolumeSource } from '../providers/seo-providers.config';

/** Сущность мира у запроса `world_entity`. */
export class SeoKeywordEntityDto {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, description: 'World entity key (part of its public address)' })
  key!: string;

  @ApiProperty({ type: String })
  name!: string;
}

/** Запрос ядра для вкладки «SEO» (F09-1, `product.md` §2). Поля статуса нет (п.12). */
export class SeoKeywordDto {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String })
  phrase!: string;

  @ApiProperty({
    enum: SeoTarget,
    enumName: 'SeoTarget',
    description: 'world_entity whose entity was deleted is returned as world',
  })
  target!: SeoTarget;

  @ApiProperty({ type: SeoKeywordEntityDto, nullable: true })
  entity!: SeoKeywordEntityDto | null;

  @ApiProperty({ enum: SeoIntent, enumName: 'SeoIntent' })
  intent!: SeoIntent;

  @ApiProperty({ enum: SeoKeywordOrigin, enumName: 'SeoKeywordOrigin' })
  origin!: SeoKeywordOrigin;

  @ApiProperty({ type: Number, nullable: true, description: 'Measured monthly searches' })
  volume!: number | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  volumeCheckedAt!: Date | null;

  @ApiProperty({
    enum: SeoVolumeTier,
    enumName: 'SeoVolumeTier',
    nullable: true,
    description: 'null: neither a measured volume nor an estimate',
  })
  tier!: SeoVolumeTier | null;

  @ApiProperty({ type: String, nullable: true })
  excludeReason!: string | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Search Console, 28 days' })
  gscImpressions!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  gscClicks!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  gscPosition!: number | null;

  @ApiProperty({ type: Boolean, description: 'Editor decision: a rebuild keeps target and entity' })
  editorLocked!: boolean;

  @ApiProperty({
    type: Boolean,
    description:
      'A query about a character without a public page (F09-3): no world entity or the entity is hidden; target is world',
  })
  noPage!: boolean;
}

/** Раздел ядра: запросы по частоте (числа, затем high → mid → low, затем без оценки). */
export class SeoCoreSectionDto {
  @ApiProperty({ enum: SeoTarget, enumName: 'SeoTarget' })
  target!: SeoTarget;

  @ApiProperty({ type: [SeoKeywordDto] })
  keywords!: SeoKeywordDto[];
}

/** Источники ядра сейчас (`F09-4`, решение `F09 | F09-4` Q1): только факт, без ключей. */
export class SeoProvidersDto {
  @ApiProperty({
    enum: ['dataforseo', 'estimate'],
    description: 'dataforseo: DataForSEO keys are set; estimate: the model estimates the tier',
  })
  volume!: SeoVolumeSource;

  @ApiProperty({ type: Boolean, description: 'Search Console key and property are set' })
  gsc!: boolean;
}

/** Ядро версии (F09-1, `product.md` §5): шапка и разделы в порядке таблицы §1. */
export class SeoCoreResponseDto {
  @ApiProperty({ type: String, format: 'uuid' })
  versionId!: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'null: not built',
  })
  builtAt!: Date | null;

  @ApiProperty({ type: String, nullable: true, description: 'dataforseo | estimate; null: none' })
  volumeSource!: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Cost of the last build, USD: the model and DataForSEO',
  })
  lastCostUsd!: number | null;

  @ApiProperty({ type: SeoProvidersDto, description: 'Volume and GSC sources available now' })
  providers!: SeoProvidersDto;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  gscSyncedAt!: Date | null;

  @ApiProperty({ type: Number })
  total!: number;

  @ApiProperty({ type: [SeoCoreSectionDto], description: 'Every target, in product.md §1 order' })
  sections!: SeoCoreSectionDto[];
}

export class SeoBulkResponseDto {
  @ApiProperty({ type: Number })
  updated!: number;
}
