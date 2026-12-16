import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { SEARCH_QUERY_MAX_LENGTH } from '../../../shared/constants/validation';
import { CutSearchQuery } from '../../../shared/validators/cut-search-query.decorator';
import {
  RightsLicenseMediaFormat,
  RightsLicenseStatus,
  RightsLicenseTerritoryScope,
  RightsLicenseType,
} from '../rights-license-interface';

export class QueryRightsLicensesDto {
  @ApiPropertyOptional({
    description: `Search term for title, licensor, licensee, rightsHolder, referenceNumber, key. Longer than ${SEARCH_QUERY_MAX_LENGTH} characters is cut to ${SEARCH_QUERY_MAX_LENGTH}.`,
  })
  @IsOptional()
  @IsString()
  @CutSearchQuery()
  @MaxLength(SEARCH_QUERY_MAX_LENGTH)
  q?: string;

  @ApiPropertyOptional({ enum: RightsLicenseStatus })
  @IsOptional()
  @IsEnum(RightsLicenseStatus)
  status?: RightsLicenseStatus;

  @ApiPropertyOptional({ enum: RightsLicenseType })
  @IsOptional()
  @IsEnum(RightsLicenseType)
  licenseType?: RightsLicenseType;

  @ApiPropertyOptional({ enum: RightsLicenseTerritoryScope })
  @IsOptional()
  @IsEnum(RightsLicenseTerritoryScope)
  territoryScope?: RightsLicenseTerritoryScope;

  @ApiPropertyOptional({ example: 'ES' })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z]{2}$/)
  countryCode?: string;

  @ApiPropertyOptional({ example: 'es' })
  @IsOptional()
  @IsString()
  languageCode?: string;

  @ApiPropertyOptional({ enum: RightsLicenseMediaFormat })
  @IsOptional()
  @IsEnum(RightsLicenseMediaFormat)
  mediaFormat?: RightsLicenseMediaFormat;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  rightsProfileId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  bookVersionId?: string;

  @ApiPropertyOptional({ description: 'Only licenses expiring within N days' })
  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(1)
  expiringInDays?: number;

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
