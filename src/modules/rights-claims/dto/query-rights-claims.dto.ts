import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { SEARCH_QUERY_MAX_LENGTH } from '../../../shared/constants/validation';
import { CutSearchQuery } from '../../../shared/validators/cut-search-query.decorator';
import { IsIsoDateTimeWithZone } from '../../../shared/validators/iso-date-time-with-zone.decorator';
import {
  RightsClaimChannel,
  RightsClaimResolution,
  RightsClaimSeverity,
  RightsClaimStatus,
  RightsClaimType,
  RightsClaimantType,
} from '../rights-claim-interface';

/** Query booleans arrive as strings ("true"/"1"); normalise them before validation. */
const toBoolean = ({ value }: { value: unknown }): unknown => {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return value;
};

export class QueryRightsClaimsDto {
  @ApiPropertyOptional({
    description:
      'Search term for claimNumber, claimantName, claimantOrganization, claimantEmail, ' +
      'claimedWorkTitle, claimedWorkAuthor, descriptionRu. ' +
      `Longer than ${SEARCH_QUERY_MAX_LENGTH} characters is cut to ${SEARCH_QUERY_MAX_LENGTH}.`,
  })
  @IsOptional()
  @IsString()
  @CutSearchQuery()
  @MaxLength(SEARCH_QUERY_MAX_LENGTH)
  q?: string;

  @ApiPropertyOptional({ enum: RightsClaimStatus })
  @IsOptional()
  @IsEnum(RightsClaimStatus)
  status?: RightsClaimStatus;

  @ApiPropertyOptional({ enum: RightsClaimType })
  @IsOptional()
  @IsEnum(RightsClaimType)
  claimType?: RightsClaimType;

  @ApiPropertyOptional({ enum: RightsClaimSeverity })
  @IsOptional()
  @IsEnum(RightsClaimSeverity)
  severity?: RightsClaimSeverity;

  @ApiPropertyOptional({ enum: RightsClaimResolution })
  @IsOptional()
  @IsEnum(RightsClaimResolution)
  resolution?: RightsClaimResolution;

  @ApiPropertyOptional({ enum: RightsClaimChannel })
  @IsOptional()
  @IsEnum(RightsClaimChannel)
  channel?: RightsClaimChannel;

  @ApiPropertyOptional({ enum: RightsClaimantType })
  @IsOptional()
  @IsEnum(RightsClaimantType)
  claimantType?: RightsClaimantType;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  assignedToUserId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  bookId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  bookVersionId?: string;

  // LEGACY-200: ужесточено 08.09.2026 до `@IsUUID()`, см. парное поле
  // в `create-rights-claim.dto.ts`.
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  rightsProfileId?: string;

  @ApiPropertyOptional({ example: 'US', description: 'Matches affectedCountryCodes' })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z]{2}$/)
  countryCode?: string;

  @ApiPropertyOptional({ description: 'Only claims in an open status' })
  @Transform(toBoolean)
  @IsOptional()
  @IsBoolean()
  openOnly?: boolean;

  @ApiPropertyOptional({ description: 'Only open claims whose deadline has passed' })
  @Transform(toBoolean)
  @IsOptional()
  @IsBoolean()
  overdueOnly?: boolean;

  @ApiPropertyOptional({ description: 'Only claims with at least one active access block' })
  @Transform(toBoolean)
  @IsOptional()
  @IsBoolean()
  hasActiveBlock?: boolean;

  @ApiPropertyOptional({ description: 'Only claims whose deadline falls within N days' })
  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(0)
  deadlineWithinDays?: number;

  // Граница окна - дата-время с зоной, как у журнала (`LEGACY-426`, решение арбитра 29.09.2026):
  // голая дата читалась бы полуночью UTC, и `receivedTo=<сегодня>` отрезал бы весь день.
  @ApiPropertyOptional({
    description: 'ISO date-time with a time zone, inclusive lower bound of receivedAt',
  })
  @IsOptional()
  @IsIsoDateTimeWithZone()
  receivedFrom?: string;

  @ApiPropertyOptional({
    description:
      'ISO date-time with a time zone, inclusive upper bound of receivedAt; earlier than receivedFrom gives 400',
  })
  @IsOptional()
  @IsIsoDateTimeWithZone()
  receivedTo?: string;

  @ApiPropertyOptional()
  @Transform(toBoolean)
  @IsOptional()
  @IsBoolean()
  requiresLawyerReview?: boolean;

  @ApiPropertyOptional({ default: 1 })
  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20 })
  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}
