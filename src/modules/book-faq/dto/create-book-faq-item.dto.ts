import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import {
  FAQ_ANSWER_MAX_LENGTH,
  FAQ_QUESTION_MAX_LENGTH,
} from '../../../shared/constants/validation';
import { FAQ_ITEM_KEYWORDS_MAX } from '../../../shared/constants/faq';

/**
 * Ручная пара FAQ (`F09-7a`, решение арбитра Q5): пишется сразу `read`, `origin = editor`, в конец
 * списка. Длина ответа в предложениях кодом не проверяется — это правило писателя, не ручки.
 */
export class CreateBookFaqItemDto {
  @ApiProperty({ type: String, example: 'Who is Stolz?', maxLength: FAQ_QUESTION_MAX_LENGTH })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(FAQ_QUESTION_MAX_LENGTH)
  question!: string;

  @ApiProperty({
    type: String,
    example: "Andrei Stolz is Oblomov's childhood friend.",
    maxLength: FAQ_ANSWER_MAX_LENGTH,
    description: 'Plain text, no HTML',
  })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(FAQ_ANSWER_MAX_LENGTH)
  answer!: string;

  @ApiPropertyOptional({ type: Boolean, default: false })
  @IsOptional()
  @IsBoolean()
  isSpoiler?: boolean;

  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    maxItems: FAQ_ITEM_KEYWORDS_MAX,
    description: 'Ids of `SeoKeyword` rows of this version in the `main_faq` section',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(FAQ_ITEM_KEYWORDS_MAX)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  keywordIds?: string[];
}
