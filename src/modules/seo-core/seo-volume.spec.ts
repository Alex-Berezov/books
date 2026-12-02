import { measuredTiers } from './seo-volume';

/** Группы измеренной частоты по рангу (`F09-4`, решение `F09 | F09-4` Q4). */
describe('measuredTiers (F09-4)', () => {
  it('40 rows: the top 4 are high, down to the 20th mid, the rest low', () => {
    const volumes = Array.from({ length: 40 }, (_, i) => 1000 - i * 10);
    const tiers = measuredTiers(volumes);
    expect(tiers.filter((t) => t === 'high')).toHaveLength(4);
    expect(tiers.filter((t) => t === 'mid')).toHaveLength(16);
    expect(tiers.filter((t) => t === 'low')).toHaveLength(20);
    expect(tiers.slice(0, 5)).toEqual(['high', 'high', 'high', 'high', 'mid']);
  });

  it('10 rows: never fewer than 3 high', () => {
    const tiers = measuredTiers([90, 80, 70, 60, 50, 40, 30, 20, 10, 5]);
    expect(tiers).toEqual([
      'high',
      'high',
      'high',
      'mid',
      'mid',
      'low',
      'low',
      'low',
      'low',
      'low',
    ]);
  });

  it('a tie on the border goes to the upper group; order of the input is kept', () => {
    expect(measuredTiers([5, 100, 50, 50, 50, 1])).toEqual([
      'low',
      'high',
      'high',
      'high',
      'high',
      'low',
    ]);
  });

  it('0 is always low, even inside the top', () => {
    expect(measuredTiers([0, 0, 0])).toEqual(['low', 'low', 'low']);
    expect(measuredTiers([10, 0])).toEqual(['high', 'low']);
  });

  it('nothing measured: nothing to rank', () => {
    expect(measuredTiers([])).toEqual([]);
  });
});
