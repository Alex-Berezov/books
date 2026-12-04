import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsUUID } from 'class-validator';
import { SEO_CORE_LIMITS } from '../seo-core.limits';
import { SeoPlacementDto } from './seo-placement.dto';

/** Групповой перенос или исключение запросов одной версии. */
export class BulkSeoKeywordsDto extends SeoPlacementDto {
  @ApiProperty({ type: [String], format: 'uuid', maxItems: SEO_CORE_LIMITS.bulkIds })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(SEO_CORE_LIMITS.bulkIds)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  ids!: string[];
}
