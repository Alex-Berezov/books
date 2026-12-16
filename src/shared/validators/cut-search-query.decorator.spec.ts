import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { SEARCH_QUERY_MAX_LENGTH } from '../constants/validation';
import { CutSearchQuery } from './cut-search-query.decorator';

class Probe {
  @CutSearchQuery()
  q?: unknown;
}

describe('CutSearchQuery (LEGACY-471, T222)', () => {
  it('режет строку длиннее потолка до потолка', () => {
    const long = 'x'.repeat(SEARCH_QUERY_MAX_LENGTH + 1);
    expect(plainToInstance(Probe, { q: long }).q).toBe('x'.repeat(SEARCH_QUERY_MAX_LENGTH));
  });

  it('короткую строку не трогает', () => {
    expect(plainToInstance(Probe, { q: 'twain' }).q).toBe('twain');
  });

  it('не строку пропускает как есть — тип проверяет @IsString', () => {
    expect(plainToInstance(Probe, { q: ['a', 'b'] }).q).toEqual(['a', 'b']);
    expect(plainToInstance(Probe, {}).q).toBeUndefined();
  });
});
