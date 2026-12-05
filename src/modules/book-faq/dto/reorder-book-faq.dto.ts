import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayUnique, IsArray, IsUUID } from 'class-validator';
import { FAQ_ITEMS_MAX } from '../../../shared/constants/faq';

/** Новый порядок пар версии: полный набор id пар версии, первая — позиция 0. */
export class ReorderBookFaqDto {
  @ApiProperty({ type: [String], format: 'uuid', maxItems: FAQ_ITEMS_MAX })
  @IsArray()
  @ArrayMaxSize(FAQ_ITEMS_MAX)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  ids!: string[];
}
