import { Prisma } from '@prisma/client';
import type { SeoPromptKeywords } from '../../seo-core/prompt-keywords';
import { SEO_KEYWORDS_LABEL } from '../../seo-core/prompt-keywords';
import { SEO_RULE_VERSION_SELECT } from '../../seo-core/seo-rule-context';
import { SEO_CORE_MAX_KEYWORDS } from '../../seo-core/seo-core.limits';
import { runKeywordEntities, worldEntityKeywords, worldSeoUpper } from './world-write.seo';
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
  // Строки сущностей — на запрос `world_entity`; запасных строк «нет страницы» (`F09-9`) здесь нет.
  const db = (found: typeof rows) => ({
    seoKeyword: {
      findMany: jest
        .fn()
        .mockImplementation(({ where }: { where: { target: string } }) =>
          Promise.resolve(where.target === 'world_entity' ? found : []),
        ),
    },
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
    // Второй запрос — верх запасного блока «нет страницы» (`F09-9` п.10, `longestNoPageKeywords`).
    expect(reader.seoKeyword.findMany).toHaveBeenCalledTimes(2);
    await expect(worldSeoUpper(db([]) as never, 'v1')).resolves.toBeNull();
  });

  it('ключи страницы - раздел world_entity по ключу сущности', async () => {
    const reader = db([rows[0]]);
    const anna = { key: 'anna', name: 'Anna', aliases: [] };
    await expect(worldEntityKeywords(reader as never, 'v1', anna, [])).resolves.toEqual({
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

/**
 * `F09-9` п.10 (решения `F09 | F09-8` Q9, `F09 | F09-9` круг 1): у свежего перевода сущностей в ядре
 * нет — в промпт страницы идут строки `world` «нет страницы», голые относительно форм имени кандидата
 * по правилу 2 раскладки (вход — версия и сущность, как у сборки ядра); строки со словами сверх имени —
 * никому; свои строки главнее; скрытой сущности — ничего.
 */
describe('ключи свежего перевода по формам имени (F09-9)', () => {
  const kurtz = { key: 'kurtz', name: 'Курц', aliases: ['Курца', 'мистер Курц'] };
  const version = {
    language: 'ru',
    title: 'Сердце тьмы',
    alternativeTitles: ['Во мраке'],
    author: 'Джозеф Конрад',
  };
  const row = (id: string, phrase: string, volume: number) => ({
    id,
    phrase,
    normalized: phrase.toLowerCase(),
    volume,
    tier: null,
  });
  const noPage = [
    row('w1', 'Невеста Курца', 90),
    row('w2', 'курц характеристика', 40),
    row('w3', 'курц сердце тьмы', 30),
    row('w4', 'марлоу и курц', 80),
    row('w5', 'курц цитаты', 70),
    row('w6', 'курцевич', 99),
    row('w7', 'кто такой курц', 20),
    row('w8', 'курц во мраке', 15),
    row('w9', 'курц heart of darkness', 60),
    row('w10', 'курц 18', 65),
  ];
  const entity = (key: string, name: string, extra: object = {}) => ({
    id: key,
    key,
    type: 'character',
    name,
    aliases: [],
    aliasExclusions: null,
    isVisible: true,
    ...extra,
  });
  const reader = (own: unknown[], world: unknown[], stored: unknown[] = []) => ({
    seoKeyword: {
      findMany: jest
        .fn()
        .mockImplementation(({ where }: { where: { target: string } }) =>
          Promise.resolve(where.target === 'world_entity' ? own : world),
        ),
    },
    bookVersion: { findUnique: jest.fn().mockResolvedValue({ ...version, worldEntities: stored }) },
  });

  // Альтернативное название своей версии — не «сверх имени», название чужой версии — сверх (ревью круг 2).
  it('строк сущности нет — голые строки «нет страницы» по правилу 2, по частоте', async () => {
    const db = reader([], noPage);
    await expect(worldEntityKeywords(db as never, 'v1', kurtz, [])).resolves.toEqual({
      primary: ['курц характеристика', 'курц сердце тьмы', 'кто такой курц', 'курц во мраке'],
      secondary: [],
    });
    expect(db.seoKeyword.findMany).toHaveBeenCalledTimes(2);
    expect(db.seoKeyword.findMany).toHaveBeenLastCalledWith({
      where: { core: { bookVersionId: 'v1' }, target: 'world', noPage: true, editorLocked: false },
      select: { id: true, phrase: true, volume: true, tier: true, normalized: true },
      orderBy: [
        { volume: { sort: 'desc', nulls: 'last' } },
        { tier: { sort: 'asc', nulls: 'last' } },
        { id: 'asc' },
      ],
      take: SEO_CORE_MAX_KEYWORDS,
    });
  });

  it('строк «нет страницы» нет — версия не читается', async () => {
    const db = reader([], []);
    await expect(worldEntityKeywords(db as never, 'v1', kurtz, [])).resolves.toBeNull();
    expect(db.bookVersion.findUnique).not.toHaveBeenCalled();
  });

  it('форма, исключённая редактором у сохранённой сущности, не подбирает строк', async () => {
    const stored = [entity('kurtz', 'Курц', { aliases: ['старик'], aliasExclusions: ['старик'] })];
    const db = reader([], [row('s1', 'старик', 10), row('s2', 'курц', 5)], stored);
    const old = { key: 'kurtz', name: 'Курц', aliases: ['старик'] };
    await expect(worldEntityKeywords(db as never, 'v1', old, [])).resolves.toEqual({
      primary: ['курц'],
      secondary: [],
    });
  });

  // Ход не возвращает форму, снятую редактором из aliases (решение `F09 | F09-9` круг 3, F4).
  it('у сохранённой сущности — только её формы, как у сборки ядра; формы хода не добавляются', async () => {
    const stored = [entity('kurtz', 'Курц')];
    const db = reader([], [row('s1', 'старик', 10), row('s2', 'курц', 5)], stored);
    const old = { key: 'kurtz', name: 'Старик', aliases: ['старик'] };
    await expect(worldEntityKeywords(db as never, 'v1', old, [])).resolves.toEqual({
      primary: ['курц'],
      secondary: [],
    });
    expect(db.bookVersion.findUnique).toHaveBeenCalledTimes(1);
    expect(db.bookVersion.findUnique).toHaveBeenCalledWith({
      where: { id: 'v1' },
      select: SEO_RULE_VERSION_SELECT,
    });
  });

  it('скрытой сущности запасных ключей нет (Q5)', async () => {
    const hidden = [entity('kurtz', 'Курц', { isVisible: false })];
    await expect(
      worldEntityKeywords(reader([], noPage, hidden) as never, 'v1', kurtz, []),
    ).resolves.toBeNull();
  });

  // Решение `F09 | F09-9` круг 3, F1: общая фамилия — одной сущности, как у правила 2 (первая по ключу).
  describe('одна строка — одному победителю (F1, F2)', () => {
    const brother = (key: string, name: string) => ({ key, name, aliases: ['Карамазов'] });
    const alyosha = brother('alyosha', 'Алёша Карамазов');
    const dmitri = brother('dmitri', 'Дмитрий Карамазов');
    const rows = [row('s1', 'карамазов', 50), row('s2', 'дмитрий карамазов', 20)];
    const phrases = async (
      who: typeof alyosha,
      stored: unknown[],
      run: (typeof alyosha)[],
    ): Promise<string[]> =>
      (await worldEntityKeywords(reader([], rows, stored) as never, 'v1', who, run))?.primary ?? [];

    it('соперники — сущности хода: общая форма не уходит обоим', async () => {
      await expect(phrases(alyosha, [], [dmitri, alyosha])).resolves.toEqual(['карамазов']);
      await expect(phrases(dmitri, [], [dmitri, alyosha])).resolves.toEqual(['дмитрий карамазов']);
    });

    it('соперник — сохранённая сущность версии', async () => {
      const stored = [entity('alyosha', 'Алёша Карамазов', { aliases: ['Карамазов'] })];
      await expect(phrases(dmitri, stored, [dmitri])).resolves.toEqual(['дмитрий карамазов']);
    });

    it('побеждает скрытая с той же формой — строка никому, даже первой по ключу', async () => {
      const stored = [entity('ivan', 'Иван', { aliases: ['Карамазов'], isVisible: false })];
      await expect(phrases(alyosha, stored, [alyosha, dmitri])).resolves.toEqual([]);
      await expect(phrases(dmitri, stored, [alyosha, dmitri])).resolves.toEqual([
        'дмитрий карамазов',
      ]);
    });

    it('сущности хода — герои и списки всех видов', () => {
      const of = (key: string, chapters = [1]) => ({ ...alyosha, key, mentions: { chapters } });
      const data = {
        candidates: [of('hero'), of('nowhere', [])],
        places: [of('place')],
        objects: [of('object')],
        terms: [of('term')],
        events: null,
      };
      expect(
        runKeywordEntities(data as never)
          .map((e) => e.key)
          .sort(),
      ).toEqual(['hero', 'object', 'place', 'term']);
    });
  });

  it('свои строки сущности главнее; без совпадений по имени — null', async () => {
    const own = [{ id: 'k1', phrase: 'курц', volume: 5, tier: null }];
    const db = reader(own, noPage);
    await expect(worldEntityKeywords(db as never, 'v1', kurtz, [])).resolves.toEqual({
      primary: ['курц'],
      secondary: [],
    });
    expect(db.seoKeyword.findMany).toHaveBeenCalledTimes(1);
    const stranger = { key: 'nobody', name: 'Никто', aliases: [] };
    await expect(
      worldEntityKeywords(reader([], noPage) as never, 'v1', stranger, []),
    ).resolves.toBeNull();
  });

  it('оценка сверху — самый длинный из блоков сущностей и верха запасного блока', async () => {
    const db = reader([], noPage);
    const upper = await worldSeoUpper(db as never, 'v1');
    // Верх запасного блока — самые длинные фразы «нет страницы» без отбора по формам.
    expect(upper?.primary).toEqual([
      'курц heart of darkness',
      'курц характеристика',
      'курц сердце тьмы',
      'кто такой курц',
      'Невеста Курца',
    ]);
    expect(db.seoKeyword.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          core: { bookVersionId: 'v1' },
          target: 'world',
          noPage: true,
          editorLocked: false,
        },
      }),
    );
    await expect(worldSeoUpper(reader([], []) as never, 'v1')).resolves.toBeNull();
  });
});
