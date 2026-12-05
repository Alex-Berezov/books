import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { Transform } from 'class-transformer';
import {
  FAQ_ANSWER_MAX_LENGTH,
  FAQ_QUESTION_MAX_LENGTH,
} from '../../../shared/constants/validation';
import { FAQ_ITEM_KEYWORDS_MAX } from '../../../shared/constants/faq';

/**
 * Правка пары FAQ (`F09-7a`, решение арбитра Q2): статус и происхождение ручка не меняет. Колонки
 * `NOT NULL` — `null` отбивается 400, а не уходит в Prisma (`STYLE_GUIDE.md` §7).
 */
export class UpdateBookFaqItemDto {
  @ApiPropertyOptional({ type: String, maxLength: FAQ_QUESTION_MAX_LENGTH })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @ValidateIf((_o, value) => value !== undefined)
  @IsString()
  @IsNotEmpty()
  @MaxLength(FAQ_QUESTION_MAX_LENGTH)
  question?: string;

  @ApiPropertyOptional({
    type: String,
    maxLength: FAQ_ANSWER_MAX_LENGTH,
    description: 'Plain text, no HTML',
  })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @ValidateIf((_o, value) => value !== undefined)
  @IsString()
  @IsNotEmpty()
  @MaxLength(FAQ_ANSWER_MAX_LENGTH)
  answer?: string;

  @ApiPropertyOptional({ type: Boolean })
  @ValidateIf((_o, value) => value !== undefined)
  @IsBoolean()
  isSpoiler?: boolean;

  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    maxItems: FAQ_ITEM_KEYWORDS_MAX,
    description: 'Ids of `SeoKeyword` rows of this version in the `main_faq` section',
  })
  @ValidateIf((_o, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(FAQ_ITEM_KEYWORDS_MAX)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  keywordIds?: string[];
}
