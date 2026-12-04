import { ApiProperty } from '@nestjs/swagger';
import type { SeoCoverage } from '../seo-coverage';

/** Покрытие одного ключа раздела в тексте хода (`F09-5`, `product.md` §7). */
export class SeoKeywordCoverageResponseDto {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String })
  phrase!: string;

  @ApiProperty({ type: Boolean, description: 'One of the first five keywords of the section' })
  primary!: boolean;

  @ApiProperty({ type: Boolean })
  found!: boolean;

  @ApiProperty({ type: Number, description: 'Exact occurrences (the most on one page)' })
  exact!: number;
}

/**
 * Предупреждение покрытия (`product.md` §7): не блокирует «прочитано». Поля по виду: `overuse` —
 * `phrase` и `exact`; `density` — `page` и `share`; `primary_missing` — `phrase`; остальные `null`.
 */
export class SeoCoverageWarningResponseDto {
  @ApiProperty({
    enum: ['overuse', 'density', 'primary_missing'],
    description:
      'overuse - a keyword repeated verbatim more than twice on a page; density - the words of the keywords are over 3% of a page; primary_missing - a primary keyword is not in the text',
  })
  kind!: 'overuse' | 'density' | 'primary_missing';

  @ApiProperty({ type: String, nullable: true })
  phrase!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  exact!: number | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Page index, 0 - the main page' })
  page!: number | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Share of the words, 0..1' })
  share!: number | null;
}

/** Сводка покрытия и переспама у хода (`F09-6`, `product.md` §7; решение `F09 | F09-5` Q8). */
export class SeoCoverageResponseDto {
  @ApiProperty({ type: Number })
  primaryUsed!: number;

  @ApiProperty({ type: Number })
  primaryTotal!: number;

  @ApiProperty({ type: [SeoKeywordCoverageResponseDto] })
  keywords!: SeoKeywordCoverageResponseDto[];

  @ApiProperty({ type: [SeoCoverageWarningResponseDto] })
  warnings!: SeoCoverageWarningResponseDto[];
}

/**
 * Сводка страницы сущности мира: ход мира пишет страницы нескольких сущностей (решение `F09 | F09-6`
 * Q7). Ключ сущности — рядом с полями сводки, а не обёрткой над ней: вложенность ответа хода мира
 * иначе выходит за глубину, которую читает сторож схемы ответа (`yarn check:response-schema`).
 */
export class SeoEntityCoverageResponseDto extends SeoCoverageResponseDto {
  @ApiProperty({ type: String, description: 'World entity key' })
  entityKey!: string;
}

/** Сводка данных хода в ответ: поля предупреждения — все, недостающие `null`. */
export function seoCoverageDto(c: SeoCoverage): SeoCoverageResponseDto {
  return {
    primaryUsed: c.primaryUsed,
    primaryTotal: c.primaryTotal,
    keywords: c.keywords.map((k) => ({
      id: k.id,
      phrase: k.phrase,
      primary: k.primary,
      found: k.found,
      exact: k.exact,
    })),
    warnings: c.warnings.map((w) => ({
      kind: w.kind,
      phrase: 'phrase' in w ? w.phrase : null,
      exact: 'exact' in w ? w.exact : null,
      page: 'page' in w ? w.page : null,
      share: 'share' in w ? w.share : null,
    })),
  };
}

/** Сводки хода мира списком по сущностям в порядке ключей данных. */
export function seoEntityCoveragesDto(
  byKey: Readonly<Record<string, SeoCoverage>>,
): SeoEntityCoverageResponseDto[] {
  return Object.entries(byKey).map(([entityKey, c]) => ({ entityKey, ...seoCoverageDto(c) }));
}
