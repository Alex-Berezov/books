import { ApiProperty } from '@nestjs/swagger';
import { SeoIntent, SeoKeywordOrigin, SeoTarget, SeoVolumeTier } from '@prisma/client';
import type { SeoVolumeSource } from '../providers/seo-providers.config';

/** Сущность мира у запроса `world_entity`. */
export class SeoKeywordEntityResponseDto {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, description: 'World entity key (part of its public address)' })
  key!: string;

  @ApiProperty({ type: String })
  name!: string;
}

/**
 * Использование запроса в принятом тексте раздела (`SeoKeyword.usage`, `F09-5`; колонка «Usage»
 * вкладки «SEO», `F09-6`, решение `F09 | F09-5` Q8, круг 2 A): найден / нет, дословно N, главный.
 */
export class SeoKeywordUsageResponseDto {
  @ApiProperty({ type: Boolean, description: 'Found in the accepted text of its section' })
  found!: boolean;

  @ApiProperty({ type: Number, description: 'Exact occurrences of the phrase' })
  exact!: number;

  @ApiProperty({ type: Boolean, description: 'One of the first five keywords of the section' })
  primary!: boolean;

  @ApiProperty({ type: String, format: 'date-time', description: 'When the text was checked' })
  checkedAt!: string;
}

/** Запрос ядра для вкладки «SEO» (F09-1, `product.md` §2). Поля статуса нет (п.12). */
export class SeoKeywordResponseDto {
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

  @ApiProperty({ type: SeoKeywordEntityResponseDto, nullable: true })
  entity!: SeoKeywordEntityResponseDto | null;

  @ApiProperty({ enum: SeoIntent, enumName: 'SeoIntent' })
  intent!: SeoIntent;

  @ApiProperty({ enum: SeoKeywordOrigin, enumName: 'SeoKeywordOrigin' })
  origin!: SeoKeywordOrigin;

  @ApiProperty({ type: Number, nullable: true, description: 'Measured monthly searches' })
  volume!: number | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'null: not measured, or the sum lacks a region that refused',
  })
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

  @ApiProperty({
    type: SeoKeywordUsageResponseDto,
    nullable: true,
    description: 'null: the section has no checked text (world, excluded, or not written yet)',
  })
  usage!: SeoKeywordUsageResponseDto | null;
}

/** Раздел ядра: запросы по частоте (числа, затем high → mid → low, затем без оценки). */
export class SeoCoreSectionResponseDto {
  @ApiProperty({ enum: SeoTarget, enumName: 'SeoTarget' })
  target!: SeoTarget;

  @ApiProperty({ type: [SeoKeywordResponseDto] })
  keywords!: SeoKeywordResponseDto[];
}

/** Источники ядра сейчас (`F09-4`, решение `F09 | F09-4` Q1): только факт, без ключей. */
export class SeoProvidersResponseDto {
  @ApiProperty({
    enum: ['dataforseo', 'estimate'],
    description:
      'dataforseo: DataForSEO keys are set and the language of the version has a DataForSEO region; estimate: the model estimates the tier (no keys, or no region: ru)',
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

  @ApiProperty({
    type: SeoProvidersResponseDto,
    description: 'Volume and GSC sources available now',
  })
  providers!: SeoProvidersResponseDto;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  gscSyncedAt!: Date | null;

  @ApiProperty({ type: Number })
  total!: number;

  @ApiProperty({
    type: [SeoCoreSectionResponseDto],
    description: 'Every target, in product.md §1 order',
  })
  sections!: SeoCoreSectionResponseDto[];
}

export class SeoBulkResponseDto {
  @ApiProperty({ type: Number })
  updated!: number;
}
