import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional } from 'class-validator';
import { StartContentDraftDto } from './content-draft-request.dto';
import { toQueryBoolean } from './translation-run-request.dto';

const META_ONLY_DOC =
  'Only the meta step: the description step is skipped (note meta_only) and the meta is written from the saved version description - e.g. after audio appeared (F09-9 7b, owner rule D9)';

/** Оценка хода «Generate meta from core»: `?metaOnly=true` — только шаг меты. */
export class SeoMetaWriteEstimateQueryDto {
  @ApiPropertyOptional({ description: META_ONLY_DOC, default: false })
  @IsOptional()
  @Transform(toQueryBoolean)
  @IsBoolean()
  metaOnly?: boolean;
}

/** Старт хода «Generate meta from core»: лимит и флаг «только мета». */
export class StartSeoMetaWriteDto extends StartContentDraftDto {
  @ApiPropertyOptional({ description: META_ONLY_DOC, default: false })
  @IsOptional()
  @IsBoolean()
  metaOnly?: boolean;
}
