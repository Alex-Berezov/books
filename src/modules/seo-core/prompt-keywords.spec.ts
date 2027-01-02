import type { Prisma } from '@prisma/client';
import {
  asSecondary,
  keywordBlock,
  keywordsForTarget,
  rankedKeywords,
  rankedKeywordsByEntity,
  SEO_KEYWORDS_LABEL,
  secondaryOnly,
  seoKeywordRule,
  untakenKeywords,
  withSeoRule,
} from './prompt-keywords';

type Db = Pick<Prisma.TransactionClient, 'seoKeyword'>;

/**
 * Устойчивый порядок выборки без фразы: порядок фраз задаёт код (`compareSeoRank`), а не collation
 * базы (решение `F09 | F09-5 круг 3` E).
 */
const RANK_ORDER = [
  { volume: { sort: 'desc', nulls: 'last' } },
  { tier: { sort: 'asc', nulls: 'last' } },
  { id: 'asc' },
];

function dbWith(
  rows: Array<{ id: string; phrase: string; volume: number | null; tier: string | null }>,
) {
  const findMany = jest.fn().mockResolvedValue(rows);
  const db = { seoKeyword: { findMany } } as unknown as Db;
  return { db, findMany };
}

const row = (id: string, volume: number | null, tier: string | null = null) => ({
  id,
  phrase: `p-${id}`,
  volume,
  tier,
});

describe('prompt-keywords (F09-5)', () => {
  it('reads only the own section of the version: excluded never reaches the block', async () => {
    const { db, findMany } = dbWith([row('a', 10)]);
    await keywordsForTarget(db, 'v1', 'summary');
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { core: { bookVersionId: 'v1' }, target: 'summary' },
      select: { id: true, phrase: true, volume: true, tier: true },
      orderBy: RANK_ORDER,
      take: 5000,
    });
  });

  it('world_entity reads the keywords of one entity by key; no key - nothing', async () => {
    const { db, findMany } = dbWith([row('a', 1)]);
    await keywordsForTarget(db, 'v1', 'world_entity', 'stolz');
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        core: { bookVersionId: 'v1' },
        target: 'world_entity',
        worldEntity: { bookVersionId: 'v1', key: 'stolz' },
      },
      select: { id: true, phrase: true, volume: true, tier: true },
      orderBy: RANK_ORDER,
      take: 5000,
    });
    expect(await keywordsForTarget(db, 'v1', 'world_entity')).toBeNull();
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('orders by measured volume, then tier high/mid/low, then id', async () => {
    const { db } = dbWith([
      row('z', null, 'low'),
      row('y', null, 'high'),
      row('b', 5),
      row('x', null, null),
      row('a', 50),
      row('c', null, 'high'),
    ]);
    const ranked = await rankedKeywords(db, 'v1', 'analysis');
    expect(ranked.map((r) => r.id)).toEqual(['a', 'b', 'c', 'y', 'z', 'x']);
  });

  // Круг 2 (решение `F09 | F09-5 круг 2` C): ничья частоты — по фразе, как во вкладке, затем id.
  it('a volume tie is broken by phrase, then by id', async () => {
    const at = (id: string, phrase: string, volume: number | null, tier: string | null = null) => ({
      id,
      phrase,
      volume,
      tier,
    });
    const { db } = dbWith([
      at('a', 'stolz', 10),
      at('b', 'oblomov', 10),
      at('c', 'zakhar', null, 'high'),
      at('d', 'olga', null, 'high'),
      at('f', 'agafya', 10),
      at('e', 'agafya', 10),
    ]);
    const ranked = await rankedKeywords(db, 'v1', 'analysis');
    expect(ranked.map((r) => r.id)).toEqual(['e', 'f', 'b', 'a', 'd', 'c']);
  });

  // Круг 3 (E): база отдаёт ничью частоты в своём порядке (collation), промпт берёт весь раздел и
  // режет пятёрку по порядку кода — тому же, что у вкладки и у `usage.primary`.
  it('a volume tie past 25 rows of the db order still reaches primary by code order', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({
      id: `id${String(i).padStart(2, '0')}`,
      phrase: `w${String(29 - i).padStart(2, '0')}`,
      volume: 10,
      tier: null,
    }));
    const { db } = dbWith(rows);
    const k = await keywordsForTarget(db, 'v1', 'summary');
    expect(k?.primary).toEqual(['w00', 'w01', 'w02', 'w03', 'w04']);
    expect(k?.secondary[19]).toBe('w24');
  });

  it('primary - first 5, secondary - next 20, the rest is dropped', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => row(String(i).padStart(2, '0'), 100 - i));
    const { db } = dbWith(rows);
    const k = await keywordsForTarget(db, 'v1', 'summary');
    expect(k?.primary).toEqual(['p-00', 'p-01', 'p-02', 'p-03', 'p-04']);
    expect(k?.secondary).toHaveLength(20);
    expect(k?.secondary[0]).toBe('p-05');
    expect(k?.secondary[19]).toBe('p-24');
  });

  it('no rows - null: the prompt stays as it was', async () => {
    const { db } = dbWith([]);
    expect(await keywordsForTarget(db, 'v1', 'summary')).toBeNull();
  });

  it('block text lists primary and secondary under the SEO_KEYWORDS label', () => {
    expect(keywordBlock({ primary: ['a', 'b'], secondary: ['c'] })).toEqual([
      SEO_KEYWORDS_LABEL,
      'PRIMARY:\n- a\n- b\nSECONDARY:\n- c',
    ]);
    expect(keywordBlock({ primary: ['a'], secondary: [] })).toEqual([
      SEO_KEYWORDS_LABEL,
      'PRIMARY:\n- a',
    ]);
  });

  it('the rule names the actual fence and carries the product rules', () => {
    const rule = seoKeywordRule('SEO_KEYWORDS_2');
    expect(rule).toContain('the SEO_KEYWORDS_2 block');
    expect(rule).toContain('quotation is never edited');
    expect(rule).toContain('more than twice');
    expect(rule).toContain('Never list keywords');
    expect(rule).toContain('title or the first paragraph');
    // Без флага имени сущности — прежний текст байт в байт (решение `F09 | F09-5 круг 3` D).
    expect(rule).toContain(
      'Never use the same query verbatim more than twice. Never list keywords',
    );
    expect(rule).not.toContain('own name');
  });

  it('title and author of a keyword: the title in the sentence of its keyword, the author at least once (F09-9 7a, 1908)', () => {
    for (const rule of [
      seoKeywordRule('SEO_KEYWORDS'),
      seoKeywordRule('SEO_KEYWORDS', false),
      // Страница сущности мира (`world-write.prompts.ts`) - то же правило.
      seoKeywordRule('SEO_KEYWORDS', true, true),
    ]) {
      expect(rule).toContain(
        'When a keyword has the title of the book, write the title in the same sentence as the ' +
          'other words of that keyword, and only there',
      );
      expect(rule).toContain('do not repeat the title in other sentences for the sake of keywords');
      expect(rule).toContain(
        'When a keyword has the name of the author, name the author at least once.',
      );
    }
  });

  it('withSeoRule puts the place hint of the step right after the rule; without it the rule is the same', () => {
    const keys = { primary: ['a'], secondary: [] };
    expect(withSeoRule('S.', { name: 'SEO_KEYWORDS', keys, where: 'Put it there.' })).toBe(
      `S.\n\n${seoKeywordRule('SEO_KEYWORDS')} Put it there.`,
    );
    expect(withSeoRule('S.', { name: 'SEO_KEYWORDS', keys })).toBe(
      `S.\n\n${seoKeywordRule('SEO_KEYWORDS')}`,
    );
  });

  it('secondaryOnly drops the PRIMARY phrases; without SECONDARY - null (F09-9 7a, K)', () => {
    expect(secondaryOnly({ primary: ['a', 'b'], secondary: ['c'] })).toEqual({
      primary: [],
      secondary: ['c'],
    });
    expect(secondaryOnly({ primary: ['a'], secondary: [] })).toBeNull();
  });

  it('entity page: the own name of the entity is not limited (decision D)', () => {
    const rule = seoKeywordRule('SEO_KEYWORDS', true, true);
    expect(rule).toContain(
      "Never use the same query verbatim more than twice (the entity's own name is not limited). " +
        'Never list keywords',
    );
    expect(
      withSeoRule('S.', {
        name: 'SEO_KEYWORDS',
        keys: { primary: ['a'], secondary: [] },
        ownName: true,
      }),
    ).toBe(`S.\n\n${rule}`);
  });

  it('rankedKeywords for coverage takes every row of the core, in the same order', async () => {
    const { db, findMany } = dbWith([row('a', 1)]);
    await rankedKeywords(db, 'v1', 'analysis');
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { core: { bookVersionId: 'v1' }, target: 'analysis' },
      select: { id: true, phrase: true, volume: true, tier: true },
      orderBy: RANK_ORDER,
      take: 5000,
    });
  });

  describe('rankedKeywordsByEntity', () => {
    const entityRow = (id: string, volume: number | null, key: string | null) => ({
      ...row(id, volume),
      worldEntity: key === null ? null : { key },
    });

    it('one query for every entity of the version, grouped by key in rank order', async () => {
      const findMany = jest
        .fn()
        .mockResolvedValue([
          entityRow('o2', 1, 'olga'),
          entityRow('s1', 50, 'stolz'),
          entityRow('o1', 9, 'olga'),
          entityRow('x', 99, null),
        ]);
      const db = { seoKeyword: { findMany } } as unknown as Db;
      const byKey = await rankedKeywordsByEntity(db, 'v1');
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(findMany).toHaveBeenCalledWith({
        where: {
          core: { bookVersionId: 'v1' },
          target: 'world_entity',
          worldEntity: { bookVersionId: 'v1' },
        },
        select: {
          id: true,
          phrase: true,
          volume: true,
          tier: true,
          worldEntity: { select: { key: true } },
        },
        orderBy: RANK_ORDER,
        take: 5000,
      });
      expect([...byKey.keys()]).toEqual(['olga', 'stolz']);
      expect(byKey.get('olga')).toEqual([row('o1', 9), row('o2', 1)]);
      expect(byKey.get('stolz')).toEqual([row('s1', 50)]);
    });

    it('given keys: the query is filtered by key in', async () => {
      const findMany = jest.fn().mockResolvedValue([]);
      const db = { seoKeyword: { findMany } } as unknown as Db;
      const byKey = await rankedKeywordsByEntity(db, 'v1', ['olga', 'stolz']);
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(findMany.mock.calls[0][0]).toMatchObject({
        where: { worldEntity: { bookVersionId: 'v1', key: { in: ['olga', 'stolz'] } } },
      });
      expect(byKey.size).toBe(0);
    });
  });

  it('asSecondary: every key becomes secondary, primary first', () => {
    expect(asSecondary({ primary: ['a', 'b'], secondary: ['c'] })).toEqual({
      primary: [],
      secondary: ['a', 'b', 'c'],
    });
  });

  it('keywordBlock without primary has no PRIMARY section', () => {
    expect(keywordBlock({ primary: [], secondary: ['c', 'd'] })).toEqual([
      SEO_KEYWORDS_LABEL,
      'SECONDARY:\n- c\n- d',
    ]);
  });

  describe('withSeoRule', () => {
    const system = 'Quality rules.';

    it('no keywords - the system message is byte for byte the same', () => {
      expect(withSeoRule(system, null)).toBe(system);
    });

    it('with primary: system, empty line, the full rule with the actual fence name', () => {
      const out = withSeoRule(system, {
        name: 'SEO_KEYWORDS_2',
        keys: { primary: ['a'], secondary: ['b'] },
      });
      expect(out).toBe(`${system}\n\n${seoKeywordRule('SEO_KEYWORDS_2', true)}`);
      expect(out).toContain('PRIMARY and SECONDARY');
      expect(out).toContain('title or the first paragraph');
    });

    it('without primary: the rule carries no PRIMARY phrase', () => {
      const out = withSeoRule(system, {
        name: 'SEO_KEYWORDS',
        keys: { primary: [], secondary: ['b'] },
      });
      expect(out).toBe(`${system}\n\n${seoKeywordRule('SEO_KEYWORDS', false)}`);
      expect(out).not.toContain('PRIMARY');
      expect(out).not.toContain('title or the first paragraph');
      expect(out).toContain('Use a SECONDARY keyword only where it fits the meaning');
      expect(out).toContain('the SEO_KEYWORDS block lists queries readers search for this page. ');
    });
  });

  // F10-1 (задание п.5): ход «Revise» берёт только невзятые ключи раздела по отметке `usage`;
  // главные - невзятые среди первых пяти по частоте, строка без отметки - `unmarked`.
  describe('untakenKeywords (F10-1)', () => {
    const marked = (id: string, volume: number, found: boolean | null) => ({
      ...row(id, volume),
      usage: found === null ? null : { found },
    });
    const usageOf = (u: Prisma.JsonValue | null) =>
      u && typeof u === 'object' && !Array.isArray(u) && typeof u.found === 'boolean'
        ? { found: u.found }
        : null;

    it('primary - untaken of the first five, secondary - untaken of the rest', async () => {
      const rows = [
        marked('a', 90, true),
        marked('b', 80, false),
        marked('c', 70, true),
        marked('d', 60, true),
        marked('e', 50, true),
        marked('f', 40, false),
        marked('g', 30, true),
      ];
      const { db, findMany } = dbWith(rows as never);
      const out = await untakenKeywords(db, 'v1', 'summary', usageOf);
      expect(out).toEqual({
        total: 7,
        unmarked: false,
        keys: { primary: ['p-b'], secondary: ['p-f'] },
      });
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { core: { bookVersionId: 'v1' }, target: 'summary' } }),
      );
    });

    it('every key taken - keys null; a row without a mark - unmarked', async () => {
      const { db } = dbWith([marked('a', 9, true), marked('b', 8, null)] as never);
      await expect(untakenKeywords(db, 'v1', 'analysis', usageOf)).resolves.toEqual({
        total: 2,
        unmarked: true,
        keys: null,
      });
    });
  });
});
