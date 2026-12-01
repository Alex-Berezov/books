import { SEO_LEXICONS } from '../../seo-core/lexicon';
import type { SeoBuildEntity, SeoBuildInput } from '../../seo-core/seo-core.service';
import { SEO_CLASSIFY_BATCH, SEO_EXPAND_MAX } from './seo-core-write.constants';
import {
  classifyBatches,
  classifyErrors,
  cleanRows,
  expandInputOf,
  seedRows,
  SeoClassifyItem,
  verdictOf,
  withVerdicts,
} from './seo-core-write.steps';

/** Шаги хода «Build SEO core» без базы и модели (`F09-3`, решения `F09 | F09-3` Q3, Q5, Q6). */
describe('seo-core-write steps (F09-3)', () => {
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

  it('seed rows: piracy and read online without a reader do not go to the model', () => {
    const rows = cleanRows(seedRows(input), ['обломов читать онлайн'], [], input);
    expect(rows.map((r) => [r.normalized, r.origin, r.classify])).toEqual([
      ['обломов краткое содержание', 'template', true],
      ['обломов скачать', 'template', false],
      ['обломов читать онлайн', 'llm', false],
    ]);
  });

  it('clean: dedupes, drops empty and over-long phrases, caps the model at SEO_EXPAND_MAX, adds unlocked rows', () => {
    const many = Array.from({ length: SEO_EXPAND_MAX + 5 }, (_, i) => `обломов вопрос ${i}`);
    const rows = cleanRows(
      seedRows(input),
      ['  Обломов   КРАТКОЕ содержание ', '!!!', 'x'.repeat(201), ...many],
      [{ phrase: 'обломов диван', normalized: 'обломов диван', origin: 'template' }],
      input,
    );
    const llm = rows.filter((r) => r.origin === 'llm');
    expect(llm).toHaveLength(SEO_EXPAND_MAX);
    expect(rows.filter((r) => r.normalized === 'обломов краткое содержание')).toHaveLength(1);
    expect(rows.at(-1)).toMatchObject({ normalized: 'обломов диван', origin: 'template' });
  });

  it('clean: a phrase without the title, the author and an entity name is marked for the foreign-work check', () => {
    const rows = cleanRows([], ['лень и диван', 'штольц и ольга', 'гончаров биография'], [], input);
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
      cleanRows([], ['анна и король фильм', 'война и мир кратко'], [], war).map((r) => r.check),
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
    expect(cleanRows([], ['the wolf of wall street'], [], gatsby)[0].check).toBe(true);
  });

  it('batches: only rows for the model, SEO_CLASSIFY_BATCH per call', () => {
    const rows = cleanRows(
      [],
      Array.from({ length: SEO_CLASSIFY_BATCH + 1 }, (_, i) => `обломов глава ${i}`),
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
      { target: 'main_description', noPage: false },
    ],
    [{ target: 'nowhere' }, { target: 'main_description', noPage: false }],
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

  it('an unknown exclusion is no exclusion; an unknown tier is no tier', () => {
    expect(verdictOf(item({ exclude: 'piracy' }), entities).excludeReason).toBeNull();
    const rows = cleanRows([], ['обломов фильм'], [], input);
    expect(withVerdicts(rows, [0], [item({ n: 1, tier: 'huge' })], entities)[0].tier).toBeNull();
  });

  it('verdicts land on the rows of the batch with the tier of the model', () => {
    const rows = cleanRows([], ['обломов экранизация', 'обломов фильм'], [], input);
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
});
