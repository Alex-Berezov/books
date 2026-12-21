import { Prisma } from '@prisma/client';
import { ConflictException } from '@nestjs/common';
import { noSeoKeywords, worldHero, worldPairContext } from './world-write.spec-fixtures';
import { WorldGeoPass } from '../../book-world/world-geo.service';
import { DRAFT_LIMIT_FACTOR } from '../content-draft/content-draft.constants';
import { emptyWorldData, worldDataJson } from './world-write.data';
import * as examples from './examples';
import { upperKnownEvents } from './world-estimate';
import * as steps from './world-write.steps';
import { WorldWriteService } from './world-write.service';
import { objectInput, pageBook, placeInput, worldStepUsd } from './world-write.steps';

// Проверка перегенерации - синхронной цепочкой (`T252`): цена у оценщика та же, что у этапов.
const regenReviewLlm = {
  interactiveStageModels: jest.fn().mockResolvedValue({ model: 'openai/review', fallbacks: [] }),
  // Цепочка проверки (с моделями) - как есть; цепочка автора - google.
  stageCallModels: jest.fn((_stage: string, models?: { model: string; fallbacks: string[] }) =>
    Promise.resolve(models ? [models.model, ...models.fallbacks] : ['google/author']),
  ),
};
// Общий мок копит вызовы между тестами файла: счёт вызовов каждого теста - с нуля.
beforeEach(() => {
  regenReviewLlm.interactiveStageModels.mockClear();
  regenReviewLlm.stageCallModels.mockClear();
});

describe('WorldWriteService: the regeneration estimate of a pair (F08-8e-4 Q1-bis)', () => {
  const context = worldPairContext();

  it('a pair not linked and without shared chapters: the estimate counts the chapters of both heroes', async () => {
    const estimate = jest.fn().mockReturnValue(new Prisma.Decimal(0));
    const llm = {
      ...regenReviewLlm,
      stageCallEstimator: jest.fn().mockResolvedValue({ enabled: true, maxTokens: 0, estimate }),
    };
    const service = new WorldWriteService(
      {
        bookDossier: { findUnique: jest.fn().mockResolvedValue({ data: {} }) },
        seoKeyword: noSeoKeywords(),
      } as never,
      llm as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { contextOf: jest.fn().mockResolvedValue(context) } as never,
    );
    const data = {
      ...emptyWorldData(),
      candidates: [worldHero('anna', [1]), worldHero('boris', [2])],
      pairs: [{ key: 'anna--boris', a: 'anna', b: 'boris', linked: false, chapters: [] }],
    };
    const got = await (
      service as unknown as { regenUsd: (...a: unknown[]) => Promise<{ models: string[] }> }
    ).regenUsd(
      { id: 'd1', dossierId: 'dos1' },
      data,
      { key: 'anna--boris', block: 'bonds', value: null, step: 5 },
      null,
    );
    const sent = JSON.stringify(estimate.mock.calls as unknown[]);
    expect(sent).toContain('Anna maps the road.');
    expect(sent).toContain('Boris rings the bell.');
    // Проверка - синхронной цепочкой (`T252`): она же уходит в снимок операции, оценщик - по ней,
    // семейство отбирается по автору пары.
    expect(got.models).toEqual(['openai/review']);
    // Автор пункта известен только в ветке: семейство отбирается по всем авторам шагов перегенерации.
    expect(llm.stageCallEstimator).toHaveBeenCalledWith('world_review', 'openai/review');
    expect(
      llm.stageCallEstimator.mock.calls.filter(([stage]) => stage === 'world_review'),
    ).toHaveLength(1);
    expect(
      regenReviewLlm.stageCallModels.mock.calls
        .filter(([, models]) => models === undefined)
        .map(([stage]) => stage)
        .sort(),
    ).toEqual(['world_external_write', 'world_page_write', 'world_pair_write']);
  });

  // /qa круг 2 F08-12b (books-tests): оценка перегенерации пункта места - шаг места на его главах.
  it('a place item: the estimate is the place step on the chapters of the place', async () => {
    // Цена запроса - его длина: сумма зависит от входа, и сверяется целиком (L-008).
    const estimate = jest.fn(
      (request: unknown) => new Prisma.Decimal(JSON.stringify(request).length),
    );
    const est = { enabled: true, maxTokens: 0, contextLength: null, estimate };
    const llm = { ...regenReviewLlm, stageCallEstimator: jest.fn().mockResolvedValue(est) };
    const service = new WorldWriteService(
      {
        bookDossier: { findUnique: jest.fn().mockResolvedValue({ data: {} }) },
        seoKeyword: noSeoKeywords(),
      } as never,
      llm as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { contextOf: jest.fn().mockResolvedValue(context) } as never,
    );
    const data = {
      ...emptyWorldData(),
      candidates: [worldHero('anna', [1])],
      pairs: [],
      places: [
        { key: 'bell', name: 'The bell', aliases: [], mentions: { chapters: [2], perChapter: {} } },
      ],
    };
    const { usd } = await (
      service as unknown as {
        regenUsd: (...a: unknown[]) => Promise<{ usd: Prisma.Decimal }>;
      }
    ).regenUsd(
      { id: 'd1', dossierId: 'dos1' },
      data,
      { key: 'bell', block: 'significance', value: null, step: 3 },
      null,
    );
    // Ровно шаг места на его главах (автор и проверяющая), с перегенерацией блока.
    const place = data.places[0];
    const expected = worldStepUsd(
      est,
      est,
      placeInput(context as never, place, new Map(), pageBook(context as never, place, null), {
        block: 'significance',
        current: null,
        remark: null,
      }),
      0,
    );
    expect(usd.toString()).toBe(expected.toString());
    expect(estimate).toHaveBeenCalledTimes(4);
    const sent = JSON.stringify(estimate.mock.calls.slice(0, 2) as unknown[]);
    expect(sent).toContain('Boris rings the bell.');
    expect(sent).not.toContain('Anna maps the road.');
  });

  // F09-5 круг 2: ТЗ картинки - служебное поле, не текст страницы; оценка его перегенерации - без
  // блока ключей и без запроса ключей, хотя у сущности они есть; текстовый блок - с ними.
  it.each([
    ['a hero', 'anna', 'imageBrief', false],
    ['a place', 'bell', 'imageBrief', false],
    ['a hero', 'anna', 'short', true],
    ['a place', 'bell', 'short', true],
  ])(
    'the regeneration estimate of %s (%s), block %s: keyword block in the prompt - %s',
    async (_label, key, block, withKeys) => {
      const estimate = jest.fn().mockReturnValue(new Prisma.Decimal(0));
      const llm = {
        ...regenReviewLlm,
        stageCallEstimator: jest.fn().mockResolvedValue({ enabled: true, maxTokens: 0, estimate }),
      };
      const findMany = jest
        .fn()
        .mockResolvedValue([{ id: 'k1', phrase: 'bell tower meaning', volume: 10, tier: null }]);
      const service = new WorldWriteService(
        {
          bookDossier: { findUnique: jest.fn().mockResolvedValue({ data: {} }) },
          seoKeyword: { findMany },
        } as never,
        llm as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        { contextOf: jest.fn().mockResolvedValue(context) } as never,
      );
      const data = {
        ...emptyWorldData(),
        candidates: [worldHero('anna', [1])],
        pairs: [],
        places: [
          {
            key: 'bell',
            name: 'The bell',
            aliases: [],
            mentions: { chapters: [2], perChapter: {} },
          },
        ],
      };
      await (service as unknown as { regenUsd: (...a: unknown[]) => Promise<unknown> }).regenUsd(
        { id: 'd1', bookVersionId: 'v1', dossierId: 'dos1' },
        data,
        { key, block, value: null, step: key === 'anna' ? 1 : 3 },
        null,
      );
      const sent = JSON.stringify(estimate.mock.calls as unknown[]);
      expect(estimate).toHaveBeenCalled();
      if (withKeys) {
        expect(findMany).toHaveBeenCalledTimes(1);
        expect(sent).toContain('SEO_KEYWORDS');
        expect(sent).toContain('bell tower meaning');
      } else {
        expect(findMany).not.toHaveBeenCalled();
        expect(sent).not.toContain('SEO_KEYWORDS');
        expect(sent).not.toContain('bell tower meaning');
      }
    },
  );

  // /qa круг 1 F08-13b (books-tests): перегенерация пункта предмета - шаг предмета своей формой.
  it('an object item: the estimate is the object step on the chapters of the object', async () => {
    const estimate = jest.fn(
      (request: unknown) => new Prisma.Decimal(JSON.stringify(request).length),
    );
    const est = { enabled: true, maxTokens: 0, contextLength: null, estimate };
    const service = new WorldWriteService(
      {
        bookDossier: { findUnique: jest.fn().mockResolvedValue({ data: {} }) },
        seoKeyword: noSeoKeywords(),
      } as never,
      { ...regenReviewLlm, stageCallEstimator: jest.fn().mockResolvedValue(est) } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { contextOf: jest.fn().mockResolvedValue(context) } as never,
    );
    const bell = {
      key: 'bell',
      name: 'The bell',
      aliases: [],
      mentions: { chapters: [2], perChapter: {} },
    };
    const data = {
      ...emptyWorldData(),
      candidates: [worldHero('anna', [1])],
      pairs: [],
      places: [],
      objects: [bell],
      terms: [],
    };
    const { usd } = await (
      service as unknown as {
        regenUsd: (...a: unknown[]) => Promise<{ usd: Prisma.Decimal }>;
      }
    ).regenUsd(
      { id: 'd1', dossierId: 'dos1' },
      data,
      { key: 'bell', block: 'characterKeys', value: null, step: 3 },
      null,
    );
    const expected = worldStepUsd(
      est,
      est,
      objectInput(
        context as never,
        'object',
        bell,
        new Map(),
        pageBook(context as never, bell, null),
        {
          block: 'characterKeys',
          current: null,
          remark: null,
        },
      ),
      0,
    );
    expect(usd.toString()).toBe(expected.toString());
    const sent = JSON.stringify(estimate.mock.calls.slice(0, 2) as unknown[]);
    expect(sent).toContain('Boris rings the bell.');
    expect(sent).toContain('WORLD_CHARACTERS');
    expect(sent).not.toContain('Anna maps the road.');
  });

  // /qa круг 2 F08-13b-2 (books-tests): перегенерация пункта события - шаг события своей формой.
  it('an event item: the estimate is the event step on the chapters of the event', async () => {
    const estimate = jest.fn(
      (request: unknown) => new Prisma.Decimal(JSON.stringify(request).length),
    );
    const est = { enabled: true, maxTokens: 0, contextLength: null, estimate };
    const service = new WorldWriteService(
      {
        bookDossier: { findUnique: jest.fn().mockResolvedValue({ data: {} }) },
        seoKeyword: noSeoKeywords(),
      } as never,
      { ...regenReviewLlm, stageCallEstimator: jest.fn().mockResolvedValue(est) } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { contextOf: jest.fn().mockResolvedValue(context) } as never,
    );
    const ringing = {
      key: 'the-ringing',
      name: 'The ringing',
      aliases: [],
      mentions: { chapters: [2], perChapter: {}, named: [2] },
    };
    const data = {
      ...emptyWorldData(),
      candidates: [worldHero('anna', [1])],
      pairs: [],
      places: [],
      objects: [],
      terms: [],
      events: [ringing],
    };
    const { usd } = await (
      service as unknown as {
        regenUsd: (...a: unknown[]) => Promise<{ usd: Prisma.Decimal }>;
      }
    ).regenUsd(
      { id: 'd1', dossierId: 'dos1' },
      data,
      { key: 'the-ringing', block: 'scenes', value: null, step: 3 },
      null,
    );
    const expected = worldStepUsd(
      est,
      est,
      objectInput(
        context as never,
        'event',
        ringing,
        new Map(),
        pageBook(context as never, ringing, null),
        { block: 'scenes', current: null, remark: null },
      ),
      0,
    );
    expect(usd.toString()).toBe(expected.toString());
    const sent = JSON.stringify(estimate.mock.calls.slice(0, 2) as unknown[]);
    expect(sent).toContain('Boris rings the bell.');
    expect(sent).toContain('CHAPTERS_WITH_EVENT');
    expect(sent).not.toContain('Anna maps the road.');
  });
});

describe('WorldWriteService: a language without a sample (F08-9 Q2)', () => {
  it('estimate and start refuse with 409 WORLD_LANGUAGE_UNSUPPORTED before any stage estimate', async () => {
    const llm = { assertEnabled: jest.fn(), ...regenReviewLlm, stageCallEstimator: jest.fn() };
    const service = new WorldWriteService(
      {
        bookVersion: { findUnique: jest.fn().mockResolvedValue({ language: 'de', title: 'T' }) },
      } as never,
      llm as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    for (const call of [() => service.estimate('v1'), () => service.start('v1', undefined, 'u1')]) {
      const error = await call().then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({
        code: 'WORLD_LANGUAGE_UNSUPPORTED',
      });
    }
    expect(llm.stageCallEstimator).not.toHaveBeenCalled();
  });
});

/**
 * Старт и оценка хода по сохранённому миру (`F08-12a`, решения `F08 | F08-12a` о составе /fix 4 и /fix 5):
 * герой анализа на ключе места не кандидат — одним правилом `runCharacters` со всеми путями хода.
 */
describe('WorldWriteService: a hero on a key taken by a place (F08-12a, review rounds 4-5)', () => {
  const setup = (
    characters: { key: string; name: string; role: string }[],
    dossier: unknown = {},
  ) => {
    // Известные события (`knownWorldEvents`) - свои запросы с `type: 'event'`: здесь их нет.
    const findMany = jest.fn((args: { where: { type?: string } }) =>
      Promise.resolve(args.where.type === 'event' ? [] : [{ key: 'paris', type: 'place' }]),
    );
    const groupBy = jest.fn().mockResolvedValue([]);
    const estimate = jest.fn().mockReturnValue(new Prisma.Decimal(1));
    const chapters = jest
      .fn()
      .mockResolvedValueOnce([{ number: 1, title: 'C1', content: '<p>Anna in Paris.</p>' }])
      .mockResolvedValue([]);
    const service = new WorldWriteService(
      {
        bookVersion: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ language: 'en', title: 'T', author: 'A', originalLanguage: null }),
        },
        bookAnalysis: { findUnique: jest.fn().mockResolvedValue({ characters }) },
        bookWorldEntity: { findMany, groupBy },
        chapter: { findMany: chapters },
        seoKeyword: noSeoKeywords(),
      } as never,
      {
        assertEnabled: jest.fn(),
        ...regenReviewLlm,
        stageCallEstimator: jest.fn().mockResolvedValue({ enabled: true, maxTokens: 0, estimate }),
        getStageSetting: jest.fn().mockResolvedValue({ maxTokens: 0 }),
      } as never,
      {} as never,
      {} as never,
      {
        draftContext: jest.fn().mockResolvedValue({
          run: null,
          dossier: { data: dossier },
          glossaryData: null,
          dossierLine: null,
          glossaryLine: null,
        }),
      } as never,
      {} as never,
      {} as never,
    );
    return { service, findMany, groupBy };
  };

  it('the only main hero sits on a place key: estimate and start refuse with 409 WORLD_ANALYSIS_MISSING', async () => {
    const { service, findMany } = setup([{ key: 'paris', name: 'Paris', role: 'main' }]);
    for (const call of [() => service.estimate('v1'), () => service.start('v1', undefined, 'u1')]) {
      const error = await call().then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({
        code: 'WORLD_ANALYSIS_MISSING',
      });
    }
    // Один запрос сущностей на ключах героев анализа, без отбора по типу.
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { bookVersionId: 'v1', key: { in: ['paris'] } },
        select: { key: true, type: true },
      }),
    );
  });

  it('the estimate counts only the heroes the run takes: the hero on the place key is left out', async () => {
    const { service, findMany } = setup([
      { key: 'anna', name: 'Anna', role: 'main' },
      { key: 'paris', name: 'Paris', role: 'main' },
    ]);
    const dto = await service.estimate('v1');
    expect(dto.candidates).toBe(1);
    // Сущности на ключах героев - один запрос; известные события в оценке - подставкой в пределе
    // (`upperKnownEvents`, Q9, /qa круг 3 13b-2), не запросом: к шагу выбора их может стать больше.
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  // /qa круг 3 13b-2 (code-review): верхняя оценка выбора - с известными событиями в пределе запроса.
  it('the estimate prices the choice with the upper bound of known events (Q9)', async () => {
    const pipeline = jest.spyOn(steps, 'worldPipelineUsd');
    try {
      const { service, groupBy } = setup([{ key: 'anna', name: 'Anna', role: 'main' }]);
      await service.estimate('v1');
      expect(pipeline).toHaveBeenCalledTimes(1);
      expect(pipeline.mock.calls[0][1].knownEvents).toEqual(upperKnownEvents());
      expect(groupBy).not.toHaveBeenCalled();
    } finally {
      pipeline.mockRestore();
    }
  });

  // /qa круг 2 13b-2 (books-tests): язык без эталона события - событий в оценке нет, запроса тоже.
  it('a language without an event sample: no known events query, events = 0', async () => {
    const spy = jest
      .spyOn(examples, 'hasWorldObjectExample')
      .mockImplementation((_language: string, type: string) => type !== 'event');
    try {
      const { service, findMany, groupBy } = setup([{ key: 'anna', name: 'Anna', role: 'main' }]);
      const dto = await service.estimate('v1');
      expect(dto.events).toBe(0);
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(groupBy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  // F08-12b: места досье в оценке - сверху (до порога глав), на языке с эталоном места.
  it('the estimate counts the places of the dossier as an upper bound (F08-12b)', async () => {
    const place = (key: string) => ({ key, name: key, kind: 'place', whatIs: '', firstChapter: 1 });
    const { service } = setup([{ key: 'anna', name: 'Anna', role: 'main' }], {
      entities: [place('garret'), place('square'), { ...place('axe'), kind: 'object' }],
    });
    expect((await service.estimate('v1')).places).toBe(2);
  });

  // F08-13b (Q9): предметы и понятия досье - сверху, стоимость их шагов растёт вместе с числом.
  it('the estimate counts the objects and the terms of the dossier and their steps raise stageUsd (F08-13b)', async () => {
    const entity = (key: string, kind: string) => ({
      key,
      name: key,
      kind,
      whatIs: '',
      firstChapter: 1,
    });
    const { service: bare } = setup([{ key: 'anna', name: 'Anna', role: 'main' }], {
      entities: [],
    });
    const { service } = setup([{ key: 'anna', name: 'Anna', role: 'main' }], {
      entities: [entity('axe', 'object'), entity('pledge', 'term'), entity('fee', 'term')],
    });
    const dto = await service.estimate('v1');
    expect([dto.objects, dto.terms]).toEqual([1, 2]);
    // Шаг - (автор 1 + проверяющая 1) × 2 прохода = 4; три шага - на 12 больше хода без них.
    expect(Number(dto.stageUsd) - Number((await bare.estimate('v1')).stageUsd)).toBe(12);
  });
});

/**
 * F08-12b, решения арбитра `F08 | F08-12b` Q3 и R2: «Accept all» - один проход проверки точки места:
 * все пункты прохода получают один и тот же `WorldGeoPass`.
 */
describe('WorldWriteService.acceptAll: one geo pass for the whole pass (F08-12b, Q3/R2)', () => {
  const setupAll = () => {
    const proposed = (key: string) => ({
      key,
      block: 'short',
      step: 1,
      verdict: 'ok',
      remarks: [],
      review: null,
      outcome: 'proposed',
      value: 'Short.',
      sources: null,
      name: key,
      base: null,
      failedReason: null,
      regen: null,
      regenFailedReason: null,
    });
    const accepted = new Set<number>();
    const row = () => ({
      id: 'd1',
      kind: 'world_write',
      status: 'ready',
      data: {
        ...(worldDataJson(emptyWorldData()) as object),
        items: [proposed('square'), proposed('garret')].map((i, index) =>
          accepted.has(index) ? { ...i, outcome: 'accepted' } : i,
        ),
      },
    });
    const keys = ['square', 'garret'];
    const accept = jest.fn((_row: unknown, index: number) => {
      accepted.add(index);
      return Promise.resolve(keys[index]);
    });
    const noteAccepted = jest.fn().mockResolvedValue(undefined);
    const service = new WorldWriteService(
      { contentDraft: { findUnique: jest.fn(() => Promise.resolve(row())) } } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { accept, noteAccepted } as never,
      {} as never,
    );
    (service as unknown as { get: jest.Mock }).get = jest.fn().mockResolvedValue({ id: 'd1' });
    return { service, accept, noteAccepted, accepted };
  };

  it.each([[[{ index: 0, print: 'p' }]], [[]]])(
    'a body with items %j - 400 WORLD_ACCEPT_ALL_ITEMS, nothing is accepted (T218)',
    async (items) => {
      const { service, accept, noteAccepted } = setupAll();
      await expect(service.acceptAll('d1', items)).rejects.toMatchObject({
        status: 400,
        response: { statusCode: 400, code: 'WORLD_ACCEPT_ALL_ITEMS' },
      });
      expect(accept).not.toHaveBeenCalled();
      expect(noteAccepted).not.toHaveBeenCalled();
    },
  );

  it('a run that is not ready with items - still 400 WORLD_ACCEPT_ALL_ITEMS, not 409 (T218)', async () => {
    const { service, accept, noteAccepted } = setupAll();
    const prisma = (service as unknown as { prisma: { contentDraft: { findUnique: jest.Mock } } })
      .prisma;
    prisma.contentDraft.findUnique.mockResolvedValueOnce({
      id: 'd1',
      kind: 'world_write',
      status: 'building',
      data: {},
    });
    await expect(service.acceptAll('d1', [])).rejects.toMatchObject({
      status: 400,
      response: { statusCode: 400, code: 'WORLD_ACCEPT_ALL_ITEMS' },
    });
    expect(accept).not.toHaveBeenCalled();
    expect(noteAccepted).not.toHaveBeenCalled();
  });

  it('every accepted item of the pass gets the same WorldGeoPass', async () => {
    const { service, accept } = setupAll();
    await service.acceptAll('d1');
    expect(accept).toHaveBeenCalledTimes(2);
    const [first, second] = accept.mock.calls as unknown as Array<
      [unknown, number, unknown, unknown]
    >;
    expect(first[3]).toBeInstanceOf(WorldGeoPass);
    expect(second[3]).toBe(first[3]);
  });

  // F09-5 (ревью круг 1): учёт SEO принятых - один раз после прохода со всеми ключами, не на пункт.
  it('SEO bookkeeping once after the pass, with the keys of every accepted item', async () => {
    const { service, accept, noteAccepted } = setupAll();
    await service.acceptAll('d1');
    for (const call of accept.mock.calls as unknown as Array<unknown[]>) {
      expect(call[4]).toEqual({ noteSeo: false });
    }
    expect(noteAccepted).toHaveBeenCalledTimes(1);
    expect(noteAccepted).toHaveBeenCalledWith(expect.objectContaining({ id: 'd1' }), [
      'square',
      'garret',
    ]);
    expect(accept.mock.invocationCallOrder[1]).toBeLessThan(
      noteAccepted.mock.invocationCallOrder[0],
    );
  });

  it('a pass broken by an error still notes the items accepted before it', async () => {
    const { service, accept, noteAccepted } = setupAll();
    // Первый пункт принят, второй рвёт проход не своим 409, а ошибкой.
    accept.mockImplementation((_row: unknown, index: number) =>
      index === 0 ? Promise.resolve('square') : Promise.reject(new Error('boom')),
    );
    await expect(service.acceptAll('d1')).rejects.toThrow('boom');
    expect(noteAccepted).toHaveBeenCalledTimes(1);
    expect(noteAccepted).toHaveBeenCalledWith(expect.anything(), ['square']);
  });
});

// Синхронная модель проверки перегенерации - не из настроек этапа: она уходит в снимок операции
// вместе с лимитом из той же оценки (`T252`), иначе у её вызова нет цены в журнале.
describe('WorldWriteService.regenerate: the snapshot of the operation (T252)', () => {
  it('passes the review chain of the estimate and its limit to operationData', async () => {
    const stop = new Error('stop after operationData');
    const llm = { assertEnabled: jest.fn(), operationData: jest.fn().mockRejectedValue(stop) };
    const service = new WorldWriteService(
      {} as never,
      llm as never,
      { ceilingReached: jest.fn().mockResolvedValue(false) } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const internals = service as unknown as Record<string, unknown>;
    internals.row = jest.fn().mockResolvedValue({ id: 'd1', bookVersionId: 'v1', data: {} });
    internals.itemOf = jest.fn().mockReturnValue({ block: 'short', regen: null });
    internals.regenUsd = jest.fn().mockResolvedValue({
      usd: new Prisma.Decimal('0.2'),
      models: ['openai/luna', 'openai/luna:batch'],
    });

    await expect(service.regenerate('d1', 0, null, 'u1')).rejects.toBe(stop);
    expect(llm.operationData).toHaveBeenCalledTimes(1);
    expect(llm.operationData).toHaveBeenCalledWith(
      expect.objectContaining({
        limitUsd: new Prisma.Decimal('0.2').mul(DRAFT_LIMIT_FACTOR),
        models: ['openai/luna', 'openai/luna:batch'],
      }),
    );
  });
});
