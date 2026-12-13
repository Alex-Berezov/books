import { readSeoWriteData } from './seo-core-write.data';
import { SEO_LEXICONS } from '../../seo-core/lexicon';
import type { SeoBuildEntity, SeoBuildInput } from '../../seo-core/seo-core.service';
import { SEO_CLASSIFY_BATCH, SEO_EXPAND_MAX, SEO_SUGGEST_MAX } from './seo-core-write.constants';
import { SEO_GSC_PHRASES_MAX } from '../../seo-core/seo-core.limits';
import {
  classifyBatches,
  classifyErrors,
  cleanRows,
  expandInputOf,
  seedRows,
  SeoClassifyItem,
  type SeoExpandedPhrase,
  suggestSeeds,
  verdictOf,
  withVerdicts,
} from './seo-core-write.steps';

/** Шаги хода «Build SEO core» без базы и модели (`F09-3`, решения `F09 | F09-3` Q3, Q5, Q6). */
describe('seo-core-write steps (F09-3)', () => {
  const fromModel = (...phrases: string[]): SeoExpandedPhrase[] =>
    phrases.map((phrase) => ({ phrase, origin: 'llm' }));

  const input: SeoBuildInput = {
    language: 'ru',
    ctx: {
      lexicon: SEO_LEXICONS.ru,
      title: 'обломов',
      altTitles: [],
      author: 'иван гончаров',
      hasReader: false,
      entities: [{ id: 'e-stolz', forms: ['андрей штольц', 'штольц'] }],
      hiddenEntities: [{ id: 'e-zakhar', forms: ['захар'] }],
    },
    title: 'Обломов',
    author: 'Иван Гончаров',
    altTitles: [],
    bookPath: '/ru/book/x',
    year: 1859,
    entities: [
      { id: 'e-stolz', key: 'stolz', type: 'character', name: 'Андрей Штольц', visible: true },
      { id: 'e-zakhar', key: 'zakhar', type: 'character', name: 'Захар', visible: false },
      { id: 'e-place', key: 'oblomovka', type: 'place', name: 'Обломовка', visible: true },
    ],
    templates: [
      { phrase: 'обломов краткое содержание', normalized: 'обломов краткое содержание' },
      { phrase: 'обломов скачать', normalized: 'обломов скачать' },
    ],
  };
  const entities = new Map<string, SeoBuildEntity>(input.entities.map((e) => [e.key, e]));

  it('seed rows: piracy, a mixed-script word and read online without a reader do not go to the model', () => {
    const rows = cleanRows(
      seedRows(input),
      fromModel('обломов читать онлайн', 'обломовpreface'),
      [],
      input,
    );
    expect(rows.map((r) => [r.normalized, r.origin, r.classify])).toEqual([
      ['обломов краткое содержание', 'template', true],
      ['обломов скачать', 'template', false],
      ['обломов читать онлайн', 'llm', false],
      ['обломовpreface', 'llm', false],
    ]);
  });

  it('clean: dedupes, drops empty and over-long phrases, caps the model at SEO_EXPAND_MAX, adds unlocked rows', () => {
    const many = Array.from({ length: SEO_EXPAND_MAX + 5 }, (_, i) => `обломов вопрос ${i}`);
    const rows = cleanRows(
      seedRows(input),
      fromModel('  Обломов   КРАТКОЕ содержание ', '!!!', 'x'.repeat(201), ...many),
      [{ phrase: 'обломов диван', normalized: 'обломов диван', origin: 'template' }],
      input,
    );
    const llm = rows.filter((r) => r.origin === 'llm');
    expect(llm).toHaveLength(SEO_EXPAND_MAX);
    expect(rows.filter((r) => r.normalized === 'обломов краткое содержание')).toHaveLength(1);
    expect(rows.at(-1)).toMatchObject({ normalized: 'обломов диван', origin: 'template' });
  });

  it('clean: a phrase without the title, the author and an entity name is marked for the foreign-work check', () => {
    const rows = cleanRows(
      [],
      fromModel('лень и диван', 'штольц и ольга', 'гончаров биография'),
      [],
      input,
    );
    expect(rows.map((r) => r.check)).toEqual([true, false, false]);
  });

  // Ревью F09-3 круг 1-2: служебное слово названия («и» у «Войны и мира», «the» у «The …») книгу не
  // называет — фраза про другое произведение получает пометку [check].
  it('clean: a function word of the title does not name the book', () => {
    const war = {
      ...input,
      ctx: { ...input.ctx, title: 'война и мир', entities: [], hiddenEntities: [] },
    };
    expect(
      cleanRows([], fromModel('анна и король фильм', 'война и мир кратко'), [], war).map(
        (r) => r.check,
      ),
    ).toEqual([true, false]);
    const gatsby = {
      ...input,
      ctx: {
        ...input.ctx,
        lexicon: SEO_LEXICONS.en,
        title: 'the great gatsby',
        author: 'f scott fitzgerald',
        entities: [],
        hiddenEntities: [],
      },
    };
    expect(cleanRows([], fromModel('the wolf of wall street'), [], gatsby)[0].check).toBe(true);
  });

  it('batches: only rows for the model, SEO_CLASSIFY_BATCH per call', () => {
    const rows = cleanRows(
      [],
      fromModel(...Array.from({ length: SEO_CLASSIFY_BATCH + 1 }, (_, i) => `обломов глава ${i}`)),
      [],
      input,
    );
    const batches = classifyBatches(rows);
    expect(batches.map((b) => b.length)).toEqual([SEO_CLASSIFY_BATCH, 1]);
  });

  it('answer form: every number of the batch exactly once', () => {
    const item = (n: number) => ({ n }) as SeoClassifyItem;
    expect(classifyErrors({ items: [item(1), item(2)] }, 2)).toEqual([]);
    expect(classifyErrors({ items: [item(1), item(1), item(3)] }, 2)).toEqual([
      'n=1: answered 2 times, expected exactly once',
      'n=2: answered 0 times, expected exactly once',
      'n=3: no such query',
    ]);
  });

  const item = (over: Partial<SeoClassifyItem>): SeoClassifyItem => ({
    n: 1,
    tier: 'mid',
    exclude: '',
    target: 'main_description',
    intent: 'find',
    entity: '',
    ...over,
  });

  // Q5: герой без ключа и скрытая сущность — `world` с «нет страницы»; битый ключ — `main_description`.
  it.each([
    [
      { target: 'world_entity', entity: 'stolz' },
      { target: 'world_entity', worldEntityId: 'e-stolz', noPage: false },
    ],
    [
      { target: 'world_entity', entity: '' },
      { target: 'world', worldEntityId: null, noPage: true },
    ],
    [
      { target: 'world_entity', entity: 'zakhar' },
      { target: 'world', worldEntityId: null, noPage: true },
    ],
    [
      { target: 'world_entity', entity: 'nobody' },
      // ревью F09-4 круг 4: неизвестный раздел или ключ — раздела модели нет (правила или подсказка GSC)
      { target: null, noPage: false },
    ],
    [{ target: 'nowhere' }, { target: null, noPage: false }],
    // R3 (`F09 | F09-3 круг 2`): модель не даёт main_meta — раздел не из её списка, намерение остаётся
    [
      { target: 'main_meta', intent: 'find' },
      { target: null, intent: 'find', noPage: false },
    ],
    [
      { target: 'world', entity: '' },
      { target: 'world', noPage: false },
    ],
    [
      { exclude: 'foreign_work', target: 'summary' },
      { excludeReason: 'foreign_work', target: 'summary' },
    ],
  ] as const)('verdict of %j', (over, expected) => {
    expect(verdictOf(item(over), entities)).toMatchObject(expected);
  });

  // `F09 | F09-9` Q2б: герой без ключа отличим от скрытой сущности — только он перебивает правило 2.
  it('only the hero without a key carries heroWithoutKey', () => {
    expect(verdictOf(item({ target: 'world_entity', entity: '' }), entities).heroWithoutKey).toBe(
      true,
    );
    expect(
      verdictOf(item({ target: 'world_entity', entity: 'zakhar' }), entities).heroWithoutKey,
    ).toBeUndefined();
    expect(
      verdictOf(item({ target: 'world_entity', entity: 'stolz' }), entities).heroWithoutKey,
    ).toBeUndefined();
  });

  it('an unknown exclusion is no exclusion; an unknown tier is no tier', () => {
    expect(verdictOf(item({ exclude: 'piracy' }), entities).excludeReason).toBeNull();
    const rows = cleanRows([], fromModel('обломов фильм'), [], input);
    expect(withVerdicts(rows, [0], [item({ n: 1, tier: 'huge' })], entities)[0].tier).toBeNull();
  });

  it('verdicts land on the rows of the batch with the tier of the model', () => {
    const rows = cleanRows([], fromModel('обломов экранизация', 'обломов фильм'), [], input);
    const next = withVerdicts(
      rows,
      [1],
      [item({ n: 1, tier: 'high', target: 'analysis' })],
      entities,
    );
    expect(next[0].model).toBeNull();
    expect(next[1]).toMatchObject({ tier: 'high', model: { target: 'analysis' } });
  });

  // Q6: темы анализа — только данные расширения; герои — видимые, с формами имени.
  it('expansion input: visible characters with their name forms, themes and the seed', () => {
    const expand = expandInputOf(input, ['Лень'], ['обломов краткое содержание']);
    expect(expand.characters).toEqual([
      { name: 'Андрей Штольц', forms: ['андрей штольц', 'штольц'] },
    ]);
    expect(expand.themes).toEqual(['Лень']);
    expect(expand.seeds).toEqual(['обломов краткое содержание']);
  });

  // F09-4: потолок у каждого источника свой — GSC и подсказки не вытесняют фразы модели.
  it('clean: each source has its own cap (model, GSC, DataForSEO)', () => {
    const of = (origin: SeoExpandedPhrase['origin'], n: number): SeoExpandedPhrase[] =>
      Array.from({ length: n }, (_, i) => ({ phrase: `обломов ${origin} ${i}`, origin }));
    const rows = cleanRows(
      [],
      [
        ...of('gsc', SEO_GSC_PHRASES_MAX + 3),
        ...of('dataforseo', SEO_SUGGEST_MAX + 3),
        ...of('llm', 5),
      ],
      [],
      input,
    );
    const count = (origin: string) => rows.filter((r) => r.origin === origin).length;
    expect([count('gsc'), count('dataforseo'), count('llm')]).toEqual([
      SEO_GSC_PHRASES_MAX,
      SEO_SUGGEST_MAX,
      5,
    ]);
  });

  it('suggestion seeds: title + author, title, the first alternative title, without repeats', () => {
    expect(
      suggestSeeds({ title: 'Обломов', author: 'Иван Гончаров', altTitles: ['Обломовщина', 'X'] }),
    ).toEqual(['Обломов Иван Гончаров', 'Обломов', 'Обломовщина']);
    expect(suggestSeeds({ title: 'Обломов', author: '', altTitles: ['обломов'] })).toEqual([
      'Обломов',
    ]);
    expect(suggestSeeds({ title: '', author: '', altTitles: [] })).toEqual([]);
  });
});

// Ревью F09-4 круг 6: ход, размеченный до выката, хранит `main_meta` модели — при чтении это раздел
// без места (пятёрку даёт только правило 7, R3), намерение остаётся.
describe('readSeoWriteData: a saved main_meta verdict of an older run', () => {
  it('reads as no target, the intent is kept', () => {
    const model = {
      excludeReason: null,
      target: 'main_meta',
      intent: 'find',
      worldEntityId: null,
      noPage: false,
    };
    const data = readSeoWriteData({
      step: 6,
      steps: [],
      costUsd: '0',
      rows: [
        {
          phrase: 'обломов фильм',
          normalized: 'обломов фильм',
          origin: 'llm',
          tier: null,
          check: false,
          classify: true,
          model,
        },
      ],
    });
    expect(data.rows[0].model).toEqual({ ...model, target: null });
  });
});
