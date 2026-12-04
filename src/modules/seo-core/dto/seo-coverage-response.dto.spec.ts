import type { SeoCoverage } from '../seo-coverage';
import { seoCoverageDto, seoEntityCoveragesDto } from './seo-coverage-response.dto';

/**
 * Сводка покрытия в ответ хода (`F09-6`): каждое предупреждение со всеми полями (недостающие —
 * `null`), сводки мира — списком по ключу сущности (решение `F09 | F09-6` Q7).
 */
describe('seo coverage response (F09-6)', () => {
  const coverage = (phrase: string): SeoCoverage => ({
    primaryUsed: 0,
    primaryTotal: 1,
    keywords: [{ id: 'k1', phrase, primary: true, found: false, exact: 0 }],
    warnings: [
      { kind: 'primary_missing', phrase },
      { kind: 'density', page: 2, share: 0.05 },
    ],
  });

  it('fills every warning field, the missing ones with null', () => {
    expect(seoCoverageDto(coverage('stolz')).warnings).toEqual([
      { kind: 'primary_missing', phrase: 'stolz', exact: null, page: null, share: null },
      { kind: 'density', phrase: null, exact: null, page: 2, share: 0.05 },
    ]);
  });

  it('lists the coverage of a world run by entity key', () => {
    const list = seoEntityCoveragesDto({ stolz: coverage('stolz'), olga: coverage('olga') });
    expect(list.map((e) => [e.entityKey, e.keywords[0].phrase])).toEqual([
      ['stolz', 'stolz'],
      ['olga', 'olga'],
    ]);
  });
});
