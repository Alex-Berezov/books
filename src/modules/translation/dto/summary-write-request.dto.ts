import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Trim } from '../../../shared/validators/trim.decorator';
import { REGEN_REMARK_MAX } from '../summary-write/summary-write.constants';

/** Тела запросов хода пересказа `F06-2` (`features/F06-summary-autofill/tech.md` §6). */

/** Длина отпечатка предложения: шестнадцатеричный sha256. */
const EXPECTED_PRINT_MAX = 64;

/** Предел списка «Accept all»: с запасом больше текстов любого хода (разделов версии - до 200). */
const ACCEPT_ALL_ITEMS_MAX = 500;

const READ_CONFIRMED_PROPERTY = {
  type: Boolean,
  description:
    'Summary and analysis runs: the editor has read the text. Required on a published version together with the print (409 AUTO_TEXT_READ_REQUIRED): the accepted text is marked read in the same write',
} as const;

export class RegenerateSummaryItemDto {
  @ApiPropertyOptional({
    type: String,
    maxLength: REGEN_REMARK_MAX,
    description: 'What the editor asks to change: it goes to the author prompt',
  })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(REGEN_REMARK_MAX)
  remark?: string;
}

export class AcceptSummaryItemDto {
  @ApiPropertyOptional({
    type: Boolean,
    description: 'The editor confirmed that the section moves to other reader chapters',
  })
  @IsOptional()
  @IsBoolean()
  confirmChapterChange?: boolean;

  @ApiPropertyOptional({
    type: String,
    maxLength: EXPECTED_PRINT_MAX,
    description:
      'The print of the proposal the editor looked at (summary run - `print` of the item; analysis and world runs - `print` of GET items/:index); another proposal now - 409 SUMMARY_PROPOSAL_CHANGED, ANALYSIS_PROPOSAL_CHANGED, WORLD_PROPOSAL_CHANGED. Absent - no check; a published version requires it for summary and analysis',
  })
  // Не `@IsOptional`: он пропустил бы `null`, а `null` - не «поля нет» и сверку не снимает.
  @ValidateIf((_dto, value) => value !== undefined)
  @IsString()
  @MaxLength(EXPECTED_PRINT_MAX)
  expectedPrint?: string;

  @ApiPropertyOptional(READ_CONFIRMED_PROPERTY)
  @IsOptional()
  @IsBoolean()
  readConfirmed?: boolean;
}

export class AcceptAllItemDto {
  @ApiProperty({ type: Number, minimum: 0, description: 'Index of the item in the run' })
  @IsInt()
  @Min(0)
  index!: number;

  @ApiProperty({
    type: String,
    maxLength: EXPECTED_PRINT_MAX,
    description: 'The print of the proposal the editor looked at',
  })
  @IsString()
  @MaxLength(EXPECTED_PRINT_MAX)
  print!: string;
}

export class AcceptAllItemsDto {
  @ApiPropertyOptional(READ_CONFIRMED_PROPERTY)
  @IsOptional()
  @IsBoolean()
  readConfirmed?: boolean;

  @ApiPropertyOptional({
    type: [AcceptAllItemDto],
    maxItems: ACCEPT_ALL_ITEMS_MAX,
    description:
      'Summary and analysis runs: the proposals shown to the editor; only they are accepted, the others stay proposals. Absent - all proposals; required on a published version. A world run accepts all and refuses any items (400 WORLD_ACCEPT_ALL_ITEMS)',
  })
  // `null` - не «списка нет»: он принял бы всё без сверки.
  @ValidateIf((_dto, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(ACCEPT_ALL_ITEMS_MAX)
  @ValidateNested({ each: true })
  @Type(() => AcceptAllItemDto)
  items?: AcceptAllItemDto[];
}
