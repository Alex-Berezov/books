import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches, MaxLength } from 'class-validator';
import { SEO_CORE_LIMITS } from '../seo-core.limits';
import { UpdateSeoKeywordDto } from './update-seo-keyword.dto';

/** Ручное добавление (`origin: manual`, закреплено). */
export class AddSeoKeywordDto extends UpdateSeoKeywordDto {
  @ApiProperty({ type: String, maxLength: SEO_CORE_LIMITS.phrase })
  @IsString()
  @MaxLength(SEO_CORE_LIMITS.phrase)
  @Matches(/[\p{L}\p{N}]/u, { message: 'phrase must contain a letter or a digit' })
  phrase!: string;
}
