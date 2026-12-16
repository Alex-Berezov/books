import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { SEARCH_QUERY_MAX_LENGTH } from '../../../shared/constants/validation';
import { CutSearchQuery } from '../../../shared/validators/cut-search-query.decorator';
import { Type } from 'class-transformer';
import { PAGINATION_MAX_LIMIT } from '../../../shared/dto/pagination.dto';
import { IsAbsoluteHttpUrl } from '../../../shared/validators/absolute-http-url.decorator';

export const MEDIA_CATEGORIES = ['image', 'video', 'audio', 'document'] as const;
export type MediaCategory = (typeof MEDIA_CATEGORIES)[number];

export class ConfirmMediaDto {
  @ApiProperty({
    description: 'Storage object key (from /uploads)',
    example: 'covers/2025/08/26/uuid.jpg',
  })
  @IsString()
  @IsNotEmpty()
  key!: string;

  @ApiProperty({
    description: 'Public URL resolved by storage',
    example: 'http://localhost:3000/static/covers/2025/08/26/uuid.jpg',
  })
  // `IsUrl` без обязательной схемы пускал `javascript:1/alert(1)//` (`LEGACY-447`); сервис
  // и раньше отбивал адрес не с `http` (`media.service.ts`), так что форма входа та же.
  // ⚠️ Сервис значение не использует: адрес строится из `key` (`LEGACY-461`). Поле оставлено
  // обязательным, чтобы не менять контракт — фронт шлёт сюда тот же `getPublicUrl(key)`.
  @IsAbsoluteHttpUrl()
  url!: string;

  @ApiPropertyOptional({ description: 'Content type (MIME)', example: 'image/jpeg' })
  @IsOptional()
  @IsString()
  contentType?: string;

  @ApiPropertyOptional({ description: 'Size in bytes' })
  @IsOptional()
  @IsInt()
  @Min(0)
  size?: number;

  @ApiPropertyOptional({ description: 'Width in px (images)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  width?: number;

  @ApiPropertyOptional({ description: 'Height in px (images)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  height?: number;

  @ApiPropertyOptional({ description: 'Optional content hash for dedupe (e.g., sha256)' })
  @IsOptional()
  @IsString()
  hash?: string;
}

export class MediaListQueryDto {
  @ApiPropertyOptional({
    description: `Search by key substring. Longer than ${SEARCH_QUERY_MAX_LENGTH} characters is cut to ${SEARCH_QUERY_MAX_LENGTH}.`,
  })
  @IsOptional()
  @IsString()
  @CutSearchQuery()
  @MaxLength(SEARCH_QUERY_MAX_LENGTH)
  q?: string;
  @ApiPropertyOptional({
    description: 'Filter by media category. `document` matches anything not image/video/audio.',
    enum: MEDIA_CATEGORIES,
  })
  @IsOptional()
  @IsIn(MEDIA_CATEGORIES)
  type?: MediaCategory;

  @ApiPropertyOptional({ description: 'Page', default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ description: 'Limit', default: 20, maximum: PAGINATION_MAX_LIMIT })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(PAGINATION_MAX_LIMIT)
  limit?: number = 20;
}
