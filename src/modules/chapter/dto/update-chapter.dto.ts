import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, Min, ValidateIf } from 'class-validator';
import { CreateChapterDto } from './create-chapter.dto';
import { IsIsoDateTimeWithZone } from '../../../shared/validators/iso-date-time-with-zone.decorator';
import { RICH_HTML_MAX_LENGTH, RichHtml } from '../../../shared/validators/rich-html.decorator';

export class UpdateChapterDto implements Partial<CreateChapterDto> {
  @ApiPropertyOptional({ description: 'Chapter order number', example: 2 })
  @IsOptional()
  @IsInt()
  @Min(1)
  number?: number;

  @ApiPropertyOptional({ description: 'Chapter title' })
  @IsOptional()
  @IsString()
  title?: string;

  @ApiPropertyOptional({ description: 'Chapter content' })
  @IsOptional()
  @IsString()
  @RichHtml(RICH_HTML_MAX_LENGTH.body)
  content?: string;

  /** Сверка, а не колонка: в запись не идёт. Без поля сверки нет, `null` — 400 (`T197`). */
  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    description:
      'updatedAt of the chapter the editor opened; the chapter changed since - 409 RECORD_CHANGED',
  })
  @ValidateIf((_o, value) => value !== undefined)
  @IsIsoDateTimeWithZone()
  expectedUpdatedAt?: string;
}
