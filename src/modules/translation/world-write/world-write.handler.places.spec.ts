import { Prisma } from '@prisma/client';
import type { DraftRemark } from '../draft-quality/text-checks';
import { placeRecord, regenCurrent } from './world-write.handler';
import { emptyWorldData, readWorldData, worldDataJson } from './world-write.data';
import { worldWriteHandler } from './world-write.spec-fixtures';
import { placeInput } from './world-write.steps';
import { entityBlock } from './world-write.data';
import { indexChapters } from '../draft-quality/quote-check';

/**
 * Места в ходе «Write World» (`F08-12b`, решения арбитра `F08 | F08-12b` Q1, Q2): выбор мест на шаге 0,
 * шаг места после пар, отказ до платного вызова, пункты записанного шага места.
 */

const anna = {
  key: 'anna',
  role: 'main' as const,
  name: 'Anna',
  aliases: [],
  mentions: { chapters: [1, 2], perChapter: {} },
};

const context = (entities = new Map<string, { type: string; description?: string | null }>()) => ({
  language: 'en',
  dossier: {
    entities: [
      { key: 'garret', name: 'garret', kind: 'place', whatIs: 'a room', firstChapter: 1 },
      { key: 'square', name: 'square', kind: 'place', whatIs: 'a square', firstChapter: 2 },
      // Ключ героя анализа: место на нём не пишется (Q1).
      { key: 'anna', name: 'Anna street', kind: 'place', whatIs: 'a street', firstChapter: 1 },
      { key: 'axe', name: 'axe', kind: 'object', whatIs: 'a tool', firstChapter: 1 },
    ],
  },
  glossary: null,
  bookTitle: 'B',
  author: 'A',
  originalLanguage: '',
  entities,
  chapters: [
    { number: 1, title: 'C1', content: '<p>Anna sat in the garret.</p>' },
    { number: 2, title: 'C2', content: '<p>Anna left the garret for the square.</p>' },
  ],
  analysis: { characters: [{ key: 'anna', name: 'Anna', role: 'main' }] },
  names: { titles: ['B'], authors: ['A'] },
  knownEvents: [],
});

describe('WorldWriteHandler: places at the choice step (F08-12b, Q1)', () => {
  // Текст не влез (`stageFit` - нет): шаг выбора без вызова; места считаются по названиям досье.
  const choose = async (data: unknown, ctx = context()) => {
    const llm = { stageFit: jest.fn().mockResolvedValue({ fits: false }) };
    const prisma = { bookWorldEntity: { findMany: jest.fn().mockResolvedValue([]) } };
    const handler = worldWriteHandler({ llm, prisma });
    const inner = handler as unknown as {
      candidatesOf: jest.Mock;
      produceStep: (...a: unknown[]) => Promise<{
        places?: Array<{ key: string; mentions: { chapters: number[] } }>;
        placesOff?: unknown;
        leftOut?: Array<{ key: string; reason: string }>;
      } | null>;
    };
    inner.candidatesOf = jest.fn().mockResolvedValue({
      candidates: [anna],
      leftOut: [],
      coPresence: new Map(),
    });
    return inner.produceStep(
      { id: 'd1', bookVersionId: 'v1' },
      { kind: 'run', operationId: 'op1' },
      0,
      ctx,
      readWorldData(data),
      null,
      {},
    );
  };

  it('a new run: the dossier place in 2 chapters is a place of the run, one chapter and a hero key are left out', async () => {
    const record = await choose(worldDataJson(emptyWorldData()));
    expect(record?.places?.map((p) => [p.key, p.mentions.chapters])).toEqual([['garret', [1, 2]]]);
    expect(record?.placesOff).toBeNull();
    expect(record?.leftOut?.map((s) => [s.key, s.reason])).toEqual([
      ['anna', 'PLACE_KEY_TAKEN'],
      ['square', 'PLACE_BELOW_MIN_CHAPTERS'],
      // F08-13b: предмет досье «axe» не стоит ни в одной главе - отсеян своим порогом.
      ['axe', 'OBJECT_BELOW_MIN_CHAPTERS'],
    ]);
  });

  it('a stored entity of another type on the place key: the place is left out before any paid step', async () => {
    const record = await choose(
      worldDataJson(emptyWorldData()),
      context(new Map([['garret', { type: 'character' }]])),
    );
    expect(record?.places).toEqual([]);
    expect(record?.leftOut?.map((s) => [s.key, s.reason])).toContainEqual([
      'garret',
      'PLACE_KEY_TAKEN',
    ]);
  });

  it('a run started before F08-12b (no places field) gets no places: its estimate had none', async () => {
    const record = await choose({ candidates: null, pairs: null, steps: [] });
    expect(record?.places).toEqual([]);
    expect(record?.leftOut).toEqual([]);
  });

  it('a language without a place sample: no places, WORLD_PLACE_LANGUAGE', async () => {
    const record = await choose(worldDataJson(emptyWorldData()), { ...context(), language: 'de' });
    expect(record?.places).toEqual([]);
    expect(record?.placesOff).toBe('WORLD_PLACE_LANGUAGE');
  });
});

describe('WorldWriteHandler: the place step (F08-12b)', () => {
  const garret = {
    key: 'garret',
    name: 'Garret',
    aliases: ['garret'],
    mentions: { chapters: [1, 2], perChapter: {} },
  };
  const data = { ...emptyWorldData(), candidates: [anna], pairs: [], places: [garret] };
  const placeStep = (ctx: ReturnType<typeof context>, loopResult: unknown, place = garret) => {
    const llm = {
      stageFit: jest.fn().mockResolvedValue({ fits: true }),
      stageInputCeiling: jest.fn().mockResolvedValue({ maxInputChars: null }),
      interactiveStageModels: jest
        .fn()
        .mockResolvedValue({ model: 'openai/review', fallbacks: [] }),
      getStageSetting: jest.fn().mockResolvedValue({}),
    };
    const handler = worldWriteHandler({ llm });
    const inner = handler as unknown as {
      loop: jest.Mock;
      produceStep: (...a: unknown[]) => Promise<{
        step: { kind: string; key: string | null; outcome: string; failedReason: string | null };
        items: Array<{ block: string }>;
      } | null>;
    };
    inner.loop = jest.fn().mockResolvedValue(loopResult);
    // Шаг 3: выбор, страница и внешние блоки Анны - 0..2, пар нет, место - 3.
    const step = inner.produceStep(
      { id: 'd1', bookVersionId: 'v1' },
      { kind: 'run', operationId: 'op1' },
      3,
      ctx,
      { ...data, places: [place] },
      null,
      {},
    );
    return { step, loop: inner.loop };
  };

  it('step 1 + 2 heroes + pairs is the place step: the place page is written by the page stage', async () => {
    const draft = {
      name: 'The garret',
      blocks: { short: 'A tiny room.', kind: 'fictional', description: 'A cupboard of a room.' },
      fixes: [],
      droppedQuotes: [],
    };
    const { step, loop } = placeStep(context(), {
      ok: true,
      draft,
      attempt: 1,
      verdict: 'ok',
      remarks: [],
      authorModel: 'a',
      review: { kind: 'answered', model: 'r' },
      costUsd: new Prisma.Decimal(0),
    });
    const record = await step;
    expect(record?.step).toMatchObject({ kind: 'place', key: 'garret', outcome: 'done' });
    expect(record?.items.map((i) => i.block)).toEqual(['aliases', 'short', 'kind', 'description']);
    expect(loop).toHaveBeenCalledTimes(1);
  });

  it('the place key got an entity of another type after the choice - WORLD_PLACE_KEY_TAKEN, no call', async () => {
    const { step, loop } = placeStep(context(new Map([['garret', { type: 'pair' }]])), null);
    expect((await step)?.step).toMatchObject({
      outcome: 'failed',
      failedReason: 'WORLD_PLACE_KEY_TAKEN',
    });
    expect(loop).not.toHaveBeenCalled();
  });

  it('a place found in no chapter - WORLD_PLACE_NOT_FOUND (its own code, /qa round 2), no call', async () => {
    const lost = { ...garret, mentions: { chapters: [], perChapter: {} } };
    const { step, loop } = placeStep(context(), null, lost);
    expect((await step)?.step).toMatchObject({
      outcome: 'failed',
      failedReason: 'WORLD_PLACE_NOT_FOUND',
    });
    expect(loop).not.toHaveBeenCalled();
  });
});

describe('placeRecord: the items of a written place step (F08-12b, Q2)', () => {
  const garret = {
    key: 'garret',
    name: 'Garret',
    aliases: ['garret'],
    mentions: { chapters: [1, 2], perChapter: {} },
  };
  const loopDraft = (blocks: Record<string, unknown>, remarks: DraftRemark[] = []) => ({
    ok: true as const,
    draft: { name: null, blocks, fixes: [], droppedQuotes: [], briefFor: 'print-of-description' },
    attempt: 1 as const,
    verdict: 'ok' as const,
    remarks,
    authorModel: 'author',
    review: { kind: 'answered' as const, model: 'reviewer' },
    costUsd: new Prisma.Decimal(0),
  });

  it('the brief goes with the print of the description; no name from the model - the place name', () => {
    const got = placeRecord(
      3,
      garret,
      loopDraft({ description: 'A cupboard.', imageBrief: 'A wide 16:9 view.' }),
      'text',
      false,
    );
    expect(got.items.map((i) => [i.block, i.name])).toEqual([
      ['aliases', 'Garret'],
      ['description', 'Garret'],
      ['imageBrief', 'Garret'],
    ]);
    expect(got.items.find((i) => i.block === 'imageBrief')?.basis).toBe('print-of-description');
  });

  it('the description refused by the import takes the brief away with BRIEF_WITHOUT_DESCRIPTION', () => {
    const refused: DraftRemark = {
      code: 'IMPORT_INVALID',
      where: 'description',
      note: 'too long',
      by: 'code',
    };
    const got = placeRecord(
      3,
      garret,
      loopDraft({ description: 'x', imageBrief: 'A wide 16:9 view.' }, [refused]),
      'text',
      true,
    );
    expect(got.items.map((i) => [i.block, i.outcome])).toEqual([['description', 'none']]);
    expect(got.step.dropped.map((f) => f.code)).toEqual(['BRIEF_WITHOUT_DESCRIPTION']);
  });
});

// /qa круг 1 F08-12b (code-review, решение арбитра `F08 | F08-12b` R3): вид и номер - один пункт.
describe('placeRecord: kind and wikidataId are one item (F08-12b, R3)', () => {
  const garret = {
    key: 'square',
    name: 'Square',
    aliases: [],
    mentions: { chapters: [1, 2], perChapter: {} },
  };
  const loop = (blocks: Record<string, unknown>, remarks: DraftRemark[] = []) => ({
    ok: true as const,
    draft: { name: null, blocks, fixes: [], droppedQuotes: [] },
    attempt: 1 as const,
    verdict: 'ok' as const,
    remarks,
    authorModel: 'author',
    review: { kind: 'answered' as const, model: 'reviewer' },
    costUsd: new Prisma.Decimal(0),
  });

  it('one kind item with {kind, wikidataId} in the place of the kind block; no wikidataId item', () => {
    const got = placeRecord(
      3,
      garret,
      loop({ short: 'A square.', kind: 'real', wikidataId: 'Q656', significance: 'x' }),
      'text',
      false,
    );
    expect(got.items.map((i) => i.block)).toEqual(['short', 'kind', 'significance']);
    expect(got.items.find((i) => i.block === 'kind')?.value).toEqual({
      kind: 'real',
      wikidataId: 'Q656',
    });
    const fictional = placeRecord(3, garret, loop({ kind: 'fictional' }), 'text', true);
    expect(fictional.items.map((i) => [i.block, i.value])).toEqual([
      ['kind', { kind: 'fictional', wikidataId: null }],
    ]);
  });

  it('a remark of the import on wikidataId refuses the kind item: kind is not written without its id', () => {
    const refused: DraftRemark = {
      code: 'IMPORT_INVALID',
      where: 'wikidataId',
      note: 'bad',
      by: 'code',
    };
    const got = placeRecord(
      3,
      garret,
      loop({ kind: 'real', wikidataId: 'Q656' }, [refused]),
      'text',
      true,
    );
    expect(got.items.map((i) => [i.block, i.outcome, i.failedReason])).toEqual([
      ['kind', 'none', 'IMPORT_INVALID'],
    ]);
  });
});

describe('WorldWriteHandler: places at the choice step with an answer (F08-12b, /qa round 1)', () => {
  it('the forms of the answer and the stored forms count the place; an excluded form does not; a place on a pair key is taken', async () => {
    const llm = {
      stageFit: jest.fn().mockResolvedValue({ fits: true }),
      stageInputCeiling: jest.fn().mockResolvedValue({ maxInputChars: null }),
      interactiveStageModels: jest
        .fn()
        .mockResolvedValue({ model: 'openai/review', fallbacks: [] }),
      getStageSetting: jest.fn().mockResolvedValue({}),
    };
    const findMany = jest
      .fn()
      .mockResolvedValue([
        { key: 'garret', aliasExclusions: ['the room'], aliasChapterExclusions: null },
      ]);
    const handler = worldWriteHandler({ llm, prisma: { bookWorldEntity: { findMany } } });
    const ctx = {
      ...context(new Map([['garret', { type: 'place', aliases: ['Garret'] } as never]])),
      chapters: [
        { number: 1, title: 'C1', content: '<p>Anna sat in the room.</p>' },
        { number: 2, title: 'C2', content: '<p>Anna left the closet.</p>' },
        { number: 3, title: 'C3', content: '<p>Back in the Garret.</p>' },
      ],
    };
    const inner = handler as unknown as {
      loop: jest.Mock;
      candidatesOf: jest.Mock;
      produceStep: (...a: unknown[]) => Promise<{
        places?: Array<{ key: string; aliases: string[]; mentions: { chapters: number[] } }>;
        leftOut?: Array<{ key: string; reason: string }>;
      } | null>;
    };
    inner.candidatesOf = jest.fn().mockResolvedValue({
      candidates: [anna, { ...anna, key: 'boris', name: 'Boris' }],
      leftOut: [],
      coPresence: new Map([
        ['anna', { boris: [1, 2] }],
        ['boris', { anna: [1, 2] }],
      ]),
    });
    inner.loop = jest.fn().mockResolvedValue({
      ok: true,
      draft: {
        characters: [],
        // Форма «the room» исключена редактором, «closet» - форма ответа.
        places: [{ key: 'garret', name: 'The garret', aliases: ['the room', 'closet'] }],
        fixes: [],
      },
      attempt: 1,
      verdict: 'ok',
      remarks: [],
      authorModel: 'a',
      review: { kind: 'answered', model: 'r' },
      costUsd: new Prisma.Decimal(0),
    });
    const record = await inner.produceStep(
      { id: 'd1', bookVersionId: 'v1' },
      { kind: 'run', operationId: 'op1' },
      0,
      {
        ...ctx,
        dossier: {
          entities: [
            { key: 'garret', name: 'garret', kind: 'place', whatIs: '', firstChapter: 1 },
            // Ключ пары хода: место на нём не пишется.
            { key: 'anna--boris', name: 'The bridge', kind: 'place', whatIs: '', firstChapter: 1 },
          ],
        },
      },
      readWorldData(worldDataJson(emptyWorldData())),
      null,
      {},
    );
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { bookVersionId: 'v1', key: { in: ['garret'] } },
        select: { key: true, aliasExclusions: true, aliasChapterExclusions: true },
      }),
    );
    const garret = record?.places?.find((p) => p.key === 'garret');
    expect(garret?.aliases).toEqual(expect.arrayContaining(['Garret', 'closet']));
    // Глава 1 стоит только по исключённой форме - не в счёт.
    expect(garret?.mentions.chapters).toEqual([2, 3]);
    expect(record?.leftOut?.map((s) => [s.key, s.reason])).toContainEqual([
      'anna--boris',
      'PLACE_KEY_TAKEN',
    ]);
  });
});

// R3: перегенерация пункта `kind` места - вид и номер вместе; блок сущности `kind` - та же пара.
describe('the kind item of a place on regeneration and in the stored entity (F08-12b, R3)', () => {
  const place = {
    key: 'square',
    name: 'Square',
    aliases: [],
    mentions: { chapters: [1], perChapter: {} },
  };
  it('a regeneration of kind keeps the wikidataId of the answer; other blocks are thrown away', () => {
    const input = placeInput(
      context() as never,
      place,
      indexChapters(new Map([[1, 'Anna sat in the garret.']])),
      { text: 'x', partial: false },
      { block: 'kind', current: { kind: 'real', wikidataId: 'Q1' }, remark: null },
    );
    const draft = input.read({ kind: 'real', wikidataId: 'Q656', short: 'Dropped.' });
    expect(draft.blocks).toEqual({ kind: 'real', wikidataId: 'Q656' });
  });

  it('entityBlock of a stored place: kind is the pair of kind and wikidataId; a character keeps its kind field', () => {
    const stored = { type: 'place', kind: 'real', wikidataId: 'Q656' } as never;
    expect(entityBlock(stored, 'kind')).toEqual({ kind: 'real', wikidataId: 'Q656' });
    expect(entityBlock({ type: 'place', kind: null, wikidataId: null } as never, 'kind')).toEqual({
      kind: null,
      wikidataId: null,
    });
    expect(entityBlock({ type: 'place', short: 'S.' } as never, 'short')).toBe('S.');
  });
});

// /qa круг 3 F08-12b: что переписывает перегенерация - блок сущности, а пустой блок - предложение.
describe('regenCurrent: the stored block, an empty one - the proposal (F08-12b, /qa round 3)', () => {
  const proposal = { block: 'kind' as const, value: { kind: 'real', wikidataId: 'Q42' } };
  it('a stored place kind pair is rewritten as is; an empty pair or no entity - the proposal', () => {
    const real = { type: 'place', kind: 'real', wikidataId: 'Q656' } as never;
    expect(regenCurrent(real, proposal)).toEqual({ kind: 'real', wikidataId: 'Q656' });
    const empty = { type: 'place', kind: null, wikidataId: null } as never;
    expect(regenCurrent(empty, proposal)).toEqual({ kind: 'real', wikidataId: 'Q42' });
    expect(regenCurrent(undefined, proposal)).toEqual({ kind: 'real', wikidataId: 'Q42' });
  });
  it('a hero block: the stored text; an empty string - the proposal', () => {
    const item = { block: 'short' as const, value: 'Proposed.' };
    expect(regenCurrent({ type: 'character', short: 'Stored.' } as never, item)).toBe('Stored.');
    expect(regenCurrent({ type: 'character', short: '' } as never, item)).toBe('Proposed.');
  });
});

// F09-5 (решение `F09 | F09-5` Q1): шаг страницы берёт ключи SEO своей сущности по её ключу.
describe('WorldWriteHandler: SEO keywords of the entity on the page step (F09-5)', () => {
  const garret = {
    key: 'garret',
    name: 'Garret',
    aliases: ['garret'],
    mentions: { chapters: [1, 2], perChapter: {} },
  };
  const data = { ...emptyWorldData(), candidates: [anna], pairs: [], places: [garret] };
  const run = async (
    step: number,
    rows: unknown[],
    regen: unknown = null,
    snapshot: unknown = null,
  ) => {
    const llm = {
      stageFit: jest.fn().mockResolvedValue({ fits: true }),
      stageInputCeiling: jest.fn().mockResolvedValue({ maxInputChars: null }),
      interactiveStageModels: jest
        .fn()
        .mockResolvedValue({ model: 'openai/review', fallbacks: [] }),
      getStageSetting: jest.fn().mockResolvedValue({}),
    };
    const findMany = jest.fn().mockResolvedValue(rows);
    const llmOperation = {
      findUnique: jest.fn().mockResolvedValue(snapshot ? { settingsSnapshot: snapshot } : null),
    };
    const handler = worldWriteHandler({ llm, prisma: { seoKeyword: { findMany }, llmOperation } });
    const inner = handler as unknown as {
      loop: jest.Mock;
      produceStep: (...a: unknown[]) => Promise<unknown>;
    };
    inner.loop = jest.fn().mockResolvedValue(null);
    await inner.produceStep(
      { id: 'd1', bookVersionId: 'v1' },
      { kind: 'run', operationId: 'op1' },
      step,
      context(),
      data,
      null,
      {},
      regen,
    );
    const input = inner.loop.mock.calls[0][2] as {
      author: (redo: null) => { messages: unknown };
    };
    return { findMany, sent: JSON.stringify(input.author(null).messages), llm, loop: inner.loop };
  };
  const keyword = { id: 'k1', phrase: 'garret room meaning', volume: 10, tier: null };

  // `T257` (в): страница героя и места через `produceStep` - перегенерация меряет вход синхронной
  // цепочкой проверки, той же, что уходит в цикл; ход - живой настройкой (`{}`), а зовёт проверку
  // моделями снимка (в снимке своя модель проверки - замер и вызов различимы).
  it.each([
    [1, true],
    [1, false],
    [3, true],
    [3, false],
  ])(
    'step %i, regeneration %s: the review chain of the measure and of the loop',
    async (step, re) => {
      const regen = re ? { spec: { block: 'short', current: null, remark: null }, index: 0 } : null;
      const own = { model: 'openai/snap:batch', fallbacks: [] };
      const snapshot = { stages: [{ stage: 'world_review', ...own }] };
      const { llm, loop } = await run(step, [], regen, snapshot);
      const chain = re ? { model: 'openai/review', fallbacks: [] } : {};
      const measured = (llm.stageInputCeiling.mock.calls as unknown[][]).map(([, m]) => m);
      expect(measured.length).toBeGreaterThan(0);
      expect(measured).toEqual(measured.map(() => chain));
      expect(loop).toHaveBeenCalledTimes(1);
      const models = (loop.mock.calls[0] as unknown[])[7] as { review: unknown };
      expect(models.review).toEqual({ call: re ? chain : own, measure: chain });
      if (re) expect(llm.interactiveStageModels).toHaveBeenCalledWith('world_review', own);
    },
  );

  it.each([
    [1, 'anna'],
    [3, 'garret'],
  ])('step %i asks the keys of %s; with keys the block is in the prompt', async (step, key) => {
    const { findMany, sent } = await run(step, [keyword]);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          target: 'world_entity',
          worldEntity: { bookVersionId: 'v1', key },
        }) as unknown,
      }),
    );
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(sent).toContain('<<<SEO_KEYWORDS');
    expect(sent).toContain('- garret room meaning');
  });

  it('no keys - no block', async () => {
    const { sent } = await run(3, []);
    expect(sent).not.toContain('SEO_KEYWORDS');
  });

  // F09-9 п.10 (решение `F09 | F09-9` круг 1): своих строк нет - голые строки «нет страницы» по формам
  // имени своего кандидата шага (место garret, форма из aliases), чужие и со словами сверх имени - нет.
  it('no own keys - the bare no-page rows of the candidate of the step', async () => {
    const llm = {
      stageFit: jest.fn().mockResolvedValue({ fits: true }),
      stageInputCeiling: jest.fn().mockResolvedValue({ maxInputChars: null }),
      interactiveStageModels: jest
        .fn()
        .mockResolvedValue({ model: 'openai/review', fallbacks: [] }),
      getStageSetting: jest.fn().mockResolvedValue({}),
    };
    const noPage = [
      { id: 'w1', phrase: 'garret', normalized: 'garret', volume: 30, tier: null },
      { id: 'w2', phrase: 'anna', normalized: 'anna', volume: 20, tier: null },
      { id: 'w4', phrase: 'loft', normalized: 'loft', volume: 5, tier: null },
      { id: 'w3', phrase: 'garret door', normalized: 'garret door', volume: 10, tier: null },
    ];
    const findMany = jest
      .fn()
      .mockImplementation(({ where }: { where: { target: string } }) =>
        Promise.resolve(where.target === 'world' ? noPage : []),
      );
    // «loft» — форма и места, и героя хода (ключ раньше): строка только герою (F1).
    const version = {
      language: 'en',
      title: 'B',
      alternativeTitles: null,
      author: 'A',
      worldEntities: [],
    };
    const prisma = {
      seoKeyword: { findMany },
      bookVersion: { findUnique: jest.fn().mockResolvedValue(version) },
    };
    const handler = worldWriteHandler({ llm, prisma });
    const inner = handler as unknown as {
      loop: jest.Mock;
      produceStep: (...a: unknown[]) => Promise<unknown>;
    };
    inner.loop = jest.fn().mockResolvedValue(null);
    await inner.produceStep(
      { id: 'd1', bookVersionId: 'v1' },
      { kind: 'run', operationId: 'op1' },
      3,
      context(),
      {
        ...data,
        candidates: [{ ...anna, aliases: ['loft'] }],
        places: [{ ...garret, aliases: ['garret', 'loft'] }],
      },
      null,
      {},
      null,
    );
    const input = inner.loop.mock.calls[0][2] as {
      author: (redo: null) => { messages: unknown };
    };
    const sent = JSON.stringify(input.author(null).messages);
    expect(sent).toContain('- garret');
    expect(sent).not.toContain('- anna');
    expect(sent).not.toContain('- loft');
    expect(sent).not.toContain('garret door');
    // Шаг героя: те же соперники — строка «garret» остаётся месту, хотя это и форма героя.
    inner.loop.mockClear();
    await inner.produceStep(
      { id: 'd1', bookVersionId: 'v1' },
      { kind: 'run', operationId: 'op1' },
      1,
      context(),
      {
        ...data,
        candidates: [{ ...anna, aliases: ['garret'] }],
        places: [{ ...garret, key: 'aaa-garret' }],
      },
      null,
      {},
      null,
    );
    const hero = inner.loop.mock.calls[0][2] as { author: (redo: null) => { messages: unknown } };
    const heroSent = JSON.stringify(hero.author(null).messages);
    expect(heroSent).toContain('- anna');
    expect(heroSent).not.toContain('- garret');
  });

  // F09-5 круг 2: ТЗ картинки - служебное поле, не текст страницы: ключам в нём не место.
  it.each([
    [1, 'a hero'],
    [3, 'a place'],
  ])(
    'step %i (%s): regenerating imageBrief - no keys asked, no block, though the entity has keys',
    async (step) => {
      const regen = { spec: { block: 'imageBrief', current: null, remark: null }, index: 0 };
      const { findMany, sent } = await run(step, [keyword], regen);
      expect(findMany).not.toHaveBeenCalled();
      expect(sent).not.toContain('SEO_KEYWORDS');
      expect(sent).not.toContain('garret room meaning');
    },
  );

  it('regenerating a text block - the keys of the entity are in the prompt', async () => {
    const regen = { spec: { block: 'short', current: null, remark: null }, index: 0 };
    const { findMany, sent } = await run(3, [keyword], regen);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(sent).toContain('<<<SEO_KEYWORDS');
  });
});
