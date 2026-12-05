import { ApiProperty } from '@nestjs/swagger';
import { FaqItemOrigin, FaqItemStatus } from '@prisma/client';

/** Пара FAQ версии в админке (`F09-7a`): все поля, в том числе статус, происхождение и ключи. */
export class BookFaqItemResponseDto {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: Number, description: 'Order within the version, from 0' })
  position!: number;

  @ApiProperty({ type: String })
  question!: string;

  @ApiProperty({ type: String, description: 'Plain text, no HTML' })
  answer!: string;

  @ApiProperty({ type: Boolean })
  isSpoiler!: boolean;

  @ApiProperty({ enum: FaqItemStatus, enumName: 'FaqItemStatus' })
  status!: FaqItemStatus;

  @ApiProperty({ enum: FaqItemOrigin, enumName: 'FaqItemOrigin' })
  origin!: FaqItemOrigin;

  @ApiProperty({
    type: [String],
    description: 'Ids of `SeoKeyword` rows of the `main_faq` section the pair answers',
  })
  keywordIds!: string[];

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: Date;
}
