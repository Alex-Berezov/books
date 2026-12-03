import { Prisma } from '@prisma/client';
import type { SeoPromptKeywords } from '../../seo-core/prompt-keywords';
import { SEO_KEYWORDS_LABEL } from '../../seo-core/prompt-keywords';
import { worldEntityKeywords, worldSeoUpper } from './world-write.seo';
import {
  objectInput,
  pageInput,
  pairInput,
  placeInput,
  worldPipelineUsd,
  type WorldContext,
} from './world-write.steps';

/**
 * Ключи SEO страниц мира (`F09-5`, решение `F09 | F09-5` Q1): ключи сущности по её ключу на входе
 * героя, места, предмета, понятия и события; пара - без ключей; оценка хода сверху - с самым длинным
 * блоком ключей сущности версии.
 */

const seo: SeoPromptKeywords = { primary: ['anna heroine'], secondary: ['anna image'] };

const context = {
  language: 'en',
  dossier: null,
  glossary: null,
  bookTitle: 'B',
  author: 'A',
  originalLanguage: '',
  chapters: [{ number: 1, title: 'C1', content: 'Anna and Boris.' }],
  analysis: {
    characters: [
      { key: 'anna', name: 'Anna', role: 'main' },
      { key: 'boris', name: 'Boris', role: 'main' },
    ],
  },
  entities: new Map(),
  names: { titles: ['B'], authors: ['A'] },
  knownEvents: [],
} as unknown as WorldContext;

const entry = (key: string) => ({
  key,
  name: key,
  role: 'main' as const,
  aliases: [],
  mentions: { chapters: [1], perChapter: {} },
});
const book = { text: 'Anna and Boris.', partial: false };
const authorText = (input: { author: (redo: null) => { messages: unknown } }) =>
  JSON.stringify(input.author(null).messages);

describe('ключи сущности на входе шагов страницы (F09-5)', () => {
  it('герой, место, предмет, понятие, событие - блок ключей в запросе автора; без ключей - нет', () => {
    const inputs = [
      (k: SeoPromptKeywords | null) => pageInput(context, entry('anna'), new Map(), book, null, k),
      (k: SeoPromptKeywords | null) => placeInput(context, entry('town'), new Map(), book, null, k),
      ...(['object', 'term', 'event'] as const).map(
        (type) => (k: SeoPromptKeywords | null) =>
          objectInput(context, type, entry(type), new Map(), book, null, k),
      ),
    ];
    for (const make of inputs) {
      expect(authorText(make(seo))).toContain(`<<<${SEO_KEYWORDS_LABEL}`);
      expect(authorText(make(null))).not.toContain(SEO_KEYWORDS_LABEL);
      expect(authorText(make(null))).toBe(authorText(make(undefined as unknown as null)));
    }
  });

  it('пара ключей не принимает: её вход без блока', () => {
    const pair = { key: 'anna--boris', a: 'anna', b: 'boris', linked: true, chapters: [1] };
    const input = pairInput(context, pair, { a: entry('anna'), b: entry('boris') }, new Map(), {
      ...book,
      chapters: [1],
    });
    expect(authorText(input)).not.toContain(SEO_KEYWORDS_LABEL);
  });
});

describe('оценка хода с ключами (F09-5)', () => {
  it('блок ключей на входе страниц делает оценку больше, чем без него', () => {
    // Цена - по длине запроса автора: так блок ключей виден в оценке.
    const call = () => ({
      maxTokens: 10,
      enabled: true,
      contextLength: null,
      estimate: (request: { messages: unknown }) =>
        new Prisma.Decimal(JSON.stringify(request.messages).length),
    });
    const calls = {
      select: call(),
      page: call(),
      external: call(),
      pair: call(),
      review: call(),
    };
    const bounds = { places: 1, objects: 1, terms: 1, events: 1 };
    const without = worldPipelineUsd(calls, context, 0, bounds);
    const withNull = worldPipelineUsd(calls, context, 0, { ...bounds, seo: null });
    const withKeys = worldPipelineUsd(calls, context, 0, { ...bounds, seo });
    expect(withNull.toString()).toBe(without.toString());
    expect(withKeys.greaterThan(without)).toBe(true);
  });
});

describe('чтение ключей мира (F09-5)', () => {
  const rows = [
    { id: 'a1', phrase: 'anna', volume: 10, tier: null, worldEntity: { key: 'anna' } },
    {
      id: 'b1',
      phrase: 'boris the long query',
      volume: 5,
      tier: null,
      worldEntity: { key: 'boris' },
    },
    { id: 'b2', phrase: 'boris second', volume: 50, tier: null, worldEntity: { key: 'boris' } },
    { id: 'x1', phrase: 'detached', volume: 99, tier: null, worldEntity: null },
  ];
  const db = (found: typeof rows) => ({
    seoKeyword: { findMany: jest.fn().mockResolvedValue(found) },
  });

  it('сверху - самый длинный блок сущности версии, в порядке частоты; ключей нет - null', async () => {
    const reader = db(rows);
    await expect(worldSeoUpper(reader as never, 'v1')).resolves.toEqual({
      primary: ['boris second', 'boris the long query'],
      secondary: [],
    });
    // Отбор - общий (`rankedKeywordsByEntity`): один запрос на все сущности, порядок частоты в базе.
    expect(reader.seoKeyword.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          core: { bookVersionId: 'v1' },
          target: 'world_entity',
          worldEntity: { bookVersionId: 'v1' },
        },
        orderBy: [
          { volume: { sort: 'desc', nulls: 'last' } },
          { tier: { sort: 'asc', nulls: 'last' } },
          { id: 'asc' },
        ],
      }),
    );
    expect(reader.seoKeyword.findMany).toHaveBeenCalledTimes(1);
    await expect(worldSeoUpper(db([]) as never, 'v1')).resolves.toBeNull();
  });

  it('ключи страницы - раздел world_entity по ключу сущности', async () => {
    const reader = db([rows[0]]);
    await expect(worldEntityKeywords(reader as never, 'v1', 'anna')).resolves.toEqual({
      primary: ['anna'],
      secondary: [],
    });
    expect(reader.seoKeyword.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          core: { bookVersionId: 'v1' },
          target: 'world_entity',
          worldEntity: { bookVersionId: 'v1', key: 'anna' },
        },
      }),
    );
    expect(reader.seoKeyword.findMany).toHaveBeenCalledTimes(1);
  });
});
