import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { SEARCH_QUERY_MAX_LENGTH } from '../../../shared/constants/validation';
import { CutSearchQuery } from '../../../shared/validators/cut-search-query.decorator';
import { PaginationDto } from '../../../shared/dto/pagination.dto';

/**
 * `LEGACY-352`: выпадающий список авторов в форме книги брал одну страницу
 * общим потолком `PAGINATION_MAX_LIMIT` и фильтровал её на клиенте — авторы
 * за первой сотней были невидимы. Поиск переведён на сервер по образцу
 * `ListTagsDto` (`../../tags/dto/list-tags.dto.ts`).
 */
export class ListAuthorsQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description: `Search by author name. Longer than ${SEARCH_QUERY_MAX_LENGTH} characters is cut to ${SEARCH_QUERY_MAX_LENGTH}.`,
  })
  @IsOptional()
  @IsString()
  @CutSearchQuery()
  @MaxLength(SEARCH_QUERY_MAX_LENGTH)
  q?: string;
}
