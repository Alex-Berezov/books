import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { SEARCH_QUERY_MAX_LENGTH } from '../shared/constants/validation';
import { ListAuthorsQueryDto } from './author/dto/list-authors-query.dto';
import { AdminCommentsQueryDto } from './comments/dto/admin-comments.dto';
import { QueryContributorsDto } from './contributors/dto/query-contributors.dto';
import { MediaListQueryDto } from './media/dto/create-media.dto';
import { QueryPersonsDto, SearchPersonsQueryDto } from './persons/dto/query-persons.dto';
import { QueryRightsClaimsDto } from './rights-claims/dto/query-rights-claims.dto';
import { ListRightsIntakesDto } from './rights-intake/dto/list-rights-intakes.dto';
import { QueryRightsLicensesDto } from './rights-licenses/dto/query-rights-licenses.dto';
import { ListTagsDto } from './tags/dto/list-tags.dto';
import { ListUsersQueryDto } from './users/dto/list-users-query.dto';

/** LEGACY-471 (T222): строка поиска админских списков режется до `SEARCH_QUERY_MAX_LENGTH` (решение арбитра). */
const CASES: Array<[string, new () => object, 'q' | 'search']> = [
  ['ListAuthorsQueryDto', ListAuthorsQueryDto, 'q'],
  ['AdminCommentsQueryDto', AdminCommentsQueryDto, 'search'],
  ['QueryContributorsDto', QueryContributorsDto, 'q'],
  ['MediaListQueryDto', MediaListQueryDto, 'q'],
  ['QueryPersonsDto', QueryPersonsDto, 'q'],
  ['SearchPersonsQueryDto', SearchPersonsQueryDto, 'q'],
  ['QueryRightsClaimsDto', QueryRightsClaimsDto, 'q'],
  ['ListRightsIntakesDto', ListRightsIntakesDto, 'q'],
  ['QueryRightsLicensesDto', QueryRightsLicensesDto, 'q'],
  ['ListTagsDto', ListTagsDto, 'q'],
  ['ListUsersQueryDto', ListUsersQueryDto, 'q'],
];

describe.each(CASES)('%s: потолок поиска (LEGACY-471)', (_name, Dto, field) => {
  const parse = (value: string) => {
    const dto = plainToInstance(Dto, { [field]: value }) as Record<string, unknown>;
    return { value: dto[field], errors: validateSync(dto).map((e) => e.property) };
  };

  it('строка ровно в потолок проходит как есть', () => {
    const value = 'a'.repeat(SEARCH_QUERY_MAX_LENGTH);
    expect(parse(value)).toEqual({ value, errors: [] });
  });

  // Решение арбитра `T222 | LEGACY-471`: длинная строка режется, а не отбивается 400.
  it('строка длиннее потолка режется до потолка без ошибки', () => {
    const value = 'b'.repeat(SEARCH_QUERY_MAX_LENGTH) + 'c'.repeat(50);
    expect(parse(value)).toEqual({ value: 'b'.repeat(SEARCH_QUERY_MAX_LENGTH), errors: [] });
  });
});
