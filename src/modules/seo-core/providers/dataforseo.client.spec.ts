import { Prisma } from '@prisma/client';
import {
  DATAFORSEO_SUGGEST_URL,
  DATAFORSEO_VOLUME_TASK_USD,
  DATAFORSEO_VOLUME_URL,
  dataForSeoAffordable,
  DataForSeoClient,
  dataForSeoMeasurable,
  dataForSeoVolumeReserve,
} from './dataforseo.client';
import { hasSeoRegion, SEO_REGIONS } from '../regions';
import { SeoProviderError, type SeoProviderHttp, SeoProviderInterrupted } from './provider-http';
import { dfsSuggestAnswer, dfsVolumeAnswer } from './providers.spec-fixtures';

/**
 * Клиент DataForSEO (`F09-4`, решения `F09 | F09-4` Q3, Q4, Q10) на записанных ответах: сумма
 * регионов, `null` против 0, коды задач с HTTP 200, неожиданная форма — ошибка шага с оплаченным.
 */
describe('DataForSeoClient (F09-4)', () => {
  const creds = { login: 'dfs-login', password: 'dfs-password' };

  const setup = (...answers: unknown[]) => {
    const postJson = jest.fn<
      Promise<unknown>,
      [string, { headers: Record<string, string>; body: string }]
    >(() =>
      answers.length > 0
        ? Promise.resolve(answers.shift())
        : Promise.reject(new Error('no answer')),
    );
    const client = new DataForSeoClient({ postJson } as unknown as SeoProviderHttp);
    return { client, postJson };
  };
  const bodyOf = (call: unknown[]): Array<Record<string, unknown>> =>
    JSON.parse((call[1] as { body: string }).body) as Array<Record<string, unknown>>;

  it('es: volume is the sum of Spain and Mexico; a region without a number keeps the other', async () => {
    const { client, postJson } = setup(
      dfsVolumeAnswer(
        [
          { keyword: 'cien años de soledad', search_volume: 1000 },
          { keyword: 'cien años de soledad resumen', search_volume: null },
          { keyword: 'macondo', search_volume: 0 },
        ],
        { cost: 0.05 },
      ),
      dfsVolumeAnswer(
        [
          { keyword: 'Cien Años de Soledad', search_volume: 2500 },
          { keyword: 'cien años de soledad resumen', search_volume: 40 },
          { keyword: 'macondo', search_volume: null },
        ],
        { cost: 0.05 },
      ),
    );
    const res = await client.volumes(
      creds,
      ['Cien años de soledad', 'cien años de soledad resumen', 'Macondo', 'gabo nadie'],
      'es',
    );
    expect(Object.fromEntries(res.volumes)).toEqual({
      'cien años de soledad': 3500,
      'cien años de soledad resumen': 40,
      macondo: 0,
      // ни один регион фразу не назвал (ответ в другом написании) — не спрошена: прежняя частота
      // строки не стирается (ревью круг 5), в карте замеров её нет
    });
    expect(res.volumes.has('gabo nadie')).toBe(false);
    expect(res.costUsd.toString()).toBe('0.1');
    expect(postJson).toHaveBeenCalledTimes(2);
    expect(postJson.mock.calls.map((c) => c[0])).toEqual([
      DATAFORSEO_VOLUME_URL,
      DATAFORSEO_VOLUME_URL,
    ]);
    expect(postJson.mock.calls.map((c) => bodyOf(c)[0].location_code)).toEqual([2724, 2484]);
  });

  it('Basic auth from the login and password; one task per request', async () => {
    const { client, postJson } = setup(dfsVolumeAnswer([]));
    await client.volumes(creds, ['war and peace'], 'en');
    const req = postJson.mock.calls[0][1];
    expect(req.headers.Authorization).toBe(
      `Basic ${Buffer.from('dfs-login:dfs-password').toString('base64')}`,
    );
    expect(bodyOf(postJson.mock.calls[0])).toEqual([
      { keywords: ['war and peace'], location_code: 2840, language_code: 'en' },
    ]);
  });

  it('phrases over the Google Ads limits are not sent and stay unmeasured', async () => {
    const long = 'a b c d e f g h i j k';
    expect(dataForSeoMeasurable(long)).toBe(false);
    expect(dataForSeoMeasurable('x'.repeat(81))).toBe(false);
    expect(dataForSeoMeasurable('war and peace summary')).toBe(true);
    const { client, postJson } = setup();
    const res = await client.volumes(creds, [long], 'en');
    expect(postJson).not.toHaveBeenCalled();
    expect(res.volumes.size).toBe(0);
    expect(res.costUsd.toString()).toBe('0');
  });

  // V2 (решение `F09 | F09-4 круг 2`): регион без данных отвечает ошибкой задачи — частота по
  // ответившим регионам куска, место — в `failedRegions`, оплаченное учтено.
  it('pt: Portugal task fails, Brazil answers — partial sum, the failed place is named', async () => {
    const { client } = setup(
      dfsVolumeAnswer([{ keyword: 'dom casmurro', search_volume: 5000 }], { cost: 0.05 }),
      dfsVolumeAnswer([], { cost: 0.01, taskStatus: 40501 }),
    );
    const res = await client.volumes(creds, ['Dom Casmurro'], 'pt');
    expect(Object.fromEntries(res.volumes)).toEqual({ 'dom casmurro': 5000 });
    expect(res.failedRegions).toEqual(['Portugal']);
    expect(res.failure).toBeNull();
    expect(res.costUsd.toString()).toBe('0.06');
  });

  it('every region of a chunk fails: a step failure carrying the cost already paid', async () => {
    const { client } = setup(
      dfsVolumeAnswer([], { cost: 0.02, taskStatus: 40501 }),
      dfsVolumeAnswer([], { cost: 0.01, taskStatus: 40501 }),
    );
    const error = await client.volumes(creds, ['x'], 'pt').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SeoProviderError);
    expect((error as SeoProviderError).costUsd.toString()).toBe('0.03');
  });

  it('an HTTP failure of one region is not partial: a step failure', async () => {
    const { client, postJson } = setup(dfsVolumeAnswer([{ keyword: 'x', search_volume: 5 }]));
    postJson.mockImplementationOnce(() =>
      Promise.resolve(dfsVolumeAnswer([{ keyword: 'x', search_volume: 5 }])),
    );
    postJson.mockImplementationOnce(() => Promise.reject(new SeoProviderError('HTTP 500')));
    await expect(client.volumes(creds, ['x'], 'pt')).rejects.toThrow(SeoProviderError);
  });

  it('1001 phrases: two chunks per region, nothing lost, nothing doubled', async () => {
    const many = Array.from({ length: 1001 }, (_, i) => `war and peace ${i}`);
    const { client, postJson } = setup(
      dfsVolumeAnswer(many.slice(0, 1000).map((k) => ({ keyword: k, search_volume: 1 }))),
      dfsVolumeAnswer([{ keyword: many[1000], search_volume: 7 }]),
    );
    const res = await client.volumes(creds, many, 'en');
    expect(postJson).toHaveBeenCalledTimes(2);
    expect(postJson.mock.calls.map((c) => (bodyOf(c)[0].keywords as string[]).length)).toEqual([
      1000, 1,
    ]);
    expect(res.volumes.size).toBe(1001);
    expect(res.volumes.get('war and peace 1000')).toBe(7);
    expect(res.volumes.get('war and peace 0')).toBe(1);
  });

  // V3: потолок сверяется с фактом трат перед каждым куском, а не один раз по допущению.
  it('the ceiling is checked against the actual spend before every chunk', async () => {
    const many = Array.from({ length: 1001 }, (_, i) => `war and peace ${i}`);
    const named = (phrases: string[]) =>
      phrases.map((keyword) => ({ keyword, search_volume: null }));
    const { client, postJson } = setup(
      dfsVolumeAnswer(named(many.slice(0, 1000)), { cost: 0.2 }),
      dfsVolumeAnswer([]),
    );
    const res = await client.volumes(creds, many, 'en', {}, new Prisma.Decimal('0.05'));
    // 0.05 + 0.2 факт + 0.075 следующий кусок > 0.30 — второго запроса нет
    expect(postJson).toHaveBeenCalledTimes(1);
    expect(res.volumes.size).toBe(1000);
    expect(res.volumes.has('war and peace 1000')).toBe(false);
    const none = setup();
    const empty = await none.client.volumes(creds, ['x'], 'pt', {}, new Prisma.Decimal('0.2'));
    expect(none.postJson).not.toHaveBeenCalled();
    expect(empty.volumes.size).toBe(0);
  });

  it('a response status other than 20000 is a step failure', async () => {
    const { client } = setup(dfsVolumeAnswer([], { status: 40100 }));
    await expect(client.volumes(creds, ['x'], 'en')).rejects.toThrow(SeoProviderError);
  });

  it.each([
    ['result null', dfsVolumeAnswer([], { result: null })],
    ['volume as a string', dfsVolumeAnswer([{ keyword: 'x', search_volume: '12' }])],
    ['negative volume', dfsVolumeAnswer([{ keyword: 'x', search_volume: -1 }])],
    ['fractional volume', dfsVolumeAnswer([{ keyword: 'x', search_volume: 12.5 }])],
    ['an item without a keyword', dfsVolumeAnswer([], { result: [{ search_volume: 5 }] })],
    ['no tasks', { status_code: 20000, tasks: [] }],
    ['cost missing', { status_code: 20000, tasks: [{ status_code: 20000, result: [] }] }],
  ])('unexpected shape (%s): a step failure, not an empty volume', async (_name, answer) => {
    const { client } = setup(answer);
    await expect(client.volumes(creds, ['x'], 'en')).rejects.toThrow(SeoProviderError);
  });

  it('suggestions: first region of the language, items of every seed, cost summed', async () => {
    const { client, postJson } = setup(
      dfsSuggestAnswer(['dom casmurro resumo', 'dom casmurro capitu']),
      dfsSuggestAnswer(null),
    );
    const res = await client.suggestions(
      creds,
      ['dom casmurro machado', 'dom casmurro'],
      'pt',
      100,
    );
    expect(res.phrases).toEqual(['dom casmurro resumo', 'dom casmurro capitu']);
    expect(res.costUsd.toString()).toBe('0.023');
    expect(postJson.mock.calls.map((c) => c[0])).toEqual([
      DATAFORSEO_SUGGEST_URL,
      DATAFORSEO_SUGGEST_URL,
    ]);
    expect(bodyOf(postJson.mock.calls[0])[0]).toMatchObject({
      keyword: 'dom casmurro machado',
      location_code: 2076,
      language_code: 'pt',
      limit: 100,
    });
  });

  it('suggestions: an item without a keyword is a step failure', async () => {
    const answer = dfsSuggestAnswer(['a']) as {
      tasks: Array<{ result: Array<{ items: unknown[] }> }>;
    };
    answer.tasks[0].result[0].items = [{ keyword: 7 }];
    const { client } = setup(answer);
    await expect(client.suggestions(creds, ['a'], 'en', 10)).rejects.toThrow(SeoProviderError);
  });

  it('reserve: tasks of 1000 phrases in every region of the language', () => {
    expect(dataForSeoVolumeReserve(999, 'en').equals(DATAFORSEO_VOLUME_TASK_USD)).toBe(true);
    expect(dataForSeoVolumeReserve(1001, 'es').equals(DATAFORSEO_VOLUME_TASK_USD.mul(4))).toBe(
      true,
    );
    expect(dataForSeoVolumeReserve(0, 'pt').equals(new Prisma.Decimal(0))).toBe(true);
  });

  // Ревью F09-4 круг 1: Google Ads отклоняет задачу целиком на знаках препинания; одна фраза
  // в двух написаниях не удваивает частоту.
  it('phrases are sent normalized and once; a repeated key in one region is counted once', async () => {
    const { client, postJson } = setup(
      dfsVolumeAnswer([
        { keyword: 'who is gatsby', search_volume: 50 },
        { keyword: 'the great gatsby', search_volume: 90500 },
        { keyword: 'the great gatsby', search_volume: 90500 },
      ]),
    );
    const res = await client.volumes(
      creds,
      ['Who is Gatsby?', 'The Great Gatsby', 'the great gatsby', '!!!'],
      'en',
    );
    expect(bodyOf(postJson.mock.calls[0])[0].keywords).toEqual([
      'who is gatsby',
      'the great gatsby',
    ]);
    expect(Object.fromEntries(res.volumes)).toEqual({
      'who is gatsby': 50,
      'the great gatsby': 90500,
    });
  });

  it('paid tasks retry only on 429 and carry the step call', async () => {
    const { client, postJson } = setup(dfsVolumeAnswer([]), dfsSuggestAnswer([]));
    const call = { beforeAttempt: jest.fn(), signal: new AbortController().signal };
    await client.volumes(creds, ['x'], 'en', call);
    await client.suggestions(creds, ['x'], 'en', 10, call);
    expect(postJson).toHaveBeenCalledTimes(2);
    for (const c of postJson.mock.calls as unknown[][]) {
      expect(c[2]).toBe('rate-limit');
      expect(c[3]).toBe(call);
    }
  });

  it('a top-level answer that is a list is an unexpected shape', async () => {
    const { client } = setup([{ status_code: 20000 }]);
    await expect(client.volumes(creds, ['x'], 'en')).rejects.toThrow(SeoProviderError);
  });

  // R4 (решение `F09 | F09-4 круг 1`): сколько фраз влезает в остаток потолка — целые задачи во всех регионах.
  it('affordable: whole tasks of every region within the rest of the ceiling', () => {
    expect(dataForSeoAffordable(new Prisma.Decimal(0), 'en')).toBe(4000);
    expect(dataForSeoAffordable(new Prisma.Decimal(0), 'es')).toBe(2000);
    expect(dataForSeoAffordable(new Prisma.Decimal('0.1'), 'pt')).toBe(1000);
    expect(dataForSeoAffordable(new Prisma.Decimal('0.25'), 'pt')).toBe(0);
    expect(dataForSeoAffordable(new Prisma.Decimal('0.5'), 'en')).toBe(0);
  });

  // Решение `F09 | F09-9` 12.12.2026: Россию DataForSEO не обслуживает (40501) — у ru регионов нет.
  it('a language without a region: nothing affordable, no reserve, suggestions without a call', async () => {
    expect(hasSeoRegion('ru')).toBe(false);
    expect(hasSeoRegion('en')).toBe(true);
    expect(dataForSeoAffordable(new Prisma.Decimal(0), 'ru')).toBe(0);
    expect(dataForSeoVolumeReserve(650, 'ru').toString()).toBe('0');
    const { client, postJson } = setup();
    const res = await client.suggestions(creds, ['портрет дориана грея'], 'ru', 100);
    expect(res.phrases).toEqual([]);
    expect(res.costUsd.toString()).toBe('0');
    const measured = await client.volumes(creds, ['портрет дориана грея'], 'ru');
    expect(measured).toEqual({
      volumes: new Map(),
      asked: 0,
      costUsd: new Prisma.Decimal(0),
      failedRegions: [],
      failure: null,
    });
    expect(postJson).not.toHaveBeenCalled();
  });

  // W1 (решение `F09 | F09-4 круг 3`): остановка или потеря аренды — не отказ провайдера, но оплаченное
  // до неё уходит наверх вместе с исходной ошибкой.
  it('a stop in the middle: SeoProviderInterrupted with the paid cost and the original error', async () => {
    const { client, postJson } = setup(
      dfsVolumeAnswer([{ keyword: 'x', search_volume: 5 }], { cost: 0.05 }),
    );
    const stop = Object.assign(new Error('aborted'), { name: 'AbortError' });
    postJson.mockImplementationOnce(() =>
      Promise.resolve(dfsVolumeAnswer([{ keyword: 'x', search_volume: 5 }], { cost: 0.05 })),
    );
    postJson.mockImplementationOnce(() => Promise.reject(stop));
    const error = await client.volumes(creds, ['x'], 'pt').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SeoProviderInterrupted);
    expect((error as SeoProviderInterrupted).original).toBe(stop);
    expect((error as SeoProviderInterrupted).costUsd.toString()).toBe('0.05');
  });

  // Ревью круг 3 (books-tests): HTTP-отказ второго региона несёт оплаченное за первый.
  it('an HTTP failure of the second region carries the cost of the first', async () => {
    const { client, postJson } = setup();
    postJson.mockImplementationOnce(() => Promise.resolve(dfsVolumeAnswer([], { cost: 0.05 })));
    postJson.mockImplementationOnce(() => Promise.reject(new SeoProviderError('HTTP 500')));
    const error = await client.volumes(creds, ['x'], 'pt').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SeoProviderError);
    expect((error as SeoProviderError).costUsd.toString()).toBe('0.05');
  });

  // W2: отказ куска после первого — замеренные куски отдаются, хвост не спрошен.
  it('a provider failure on chunk 2 keeps chunk 1; on chunk 1 it is a step failure', async () => {
    const many = Array.from({ length: 1001 }, (_, i) => `war and peace ${i}`);
    const { client, postJson } = setup();
    postJson.mockImplementationOnce(() =>
      Promise.resolve(
        dfsVolumeAnswer(
          many.slice(0, 1000).map((k) => ({ keyword: k, search_volume: 3 })),
          { cost: 0.075 },
        ),
      ),
    );
    postJson.mockImplementationOnce(() => Promise.reject(new SeoProviderError('HTTP 503')));
    const res = await client.volumes(creds, many, 'en');
    expect(res.volumes.size).toBe(1000);
    expect(res.volumes.has('war and peace 1000')).toBe(false);
    expect(res.failure).toContain('HTTP 503');
    expect(res.costUsd.toString()).toBe('0.075');
    const first = setup();
    first.postJson.mockImplementationOnce(() => Promise.reject(new SeoProviderError('HTTP 503')));
    await expect(first.client.volumes(creds, many, 'en')).rejects.toThrow(SeoProviderError);
  });

  it('regions of every language (U7): location codes and the order of the first region', () => {
    expect(
      Object.fromEntries(
        Object.entries(SEO_REGIONS).map(([lang, regions]) => [
          lang,
          regions.map((r) => [r.country, r.locationCode, r.languageCode]),
        ]),
      ),
    ).toEqual({
      ru: [],
      en: [['United States', 2840, 'en']],
      es: [
        ['Spain', 2724, 'es'],
        ['Mexico', 2484, 'es'],
      ],
      fr: [['France', 2250, 'fr']],
      pt: [
        ['Brazil', 2076, 'pt'],
        ['Portugal', 2620, 'pt'],
      ],
    });
  });

  // Ревью круг 4: страны без данных — только из целиком замеренных кусков.
  it('a later chunk that fails after a region without data does not name that region', async () => {
    const many = Array.from({ length: 1001 }, (_, i) => `dom casmurro ${i}`);
    const { client, postJson } = setup();
    // кусок 1: оба региона ответили; кусок 2: Бразилия — отказ задачи, Португалия — HTTP 500
    const first = many.slice(0, 1000).map((keyword) => ({ keyword, search_volume: null }));
    postJson.mockImplementationOnce(() => Promise.resolve(dfsVolumeAnswer(first, { cost: 0.075 })));
    postJson.mockImplementationOnce(() => Promise.resolve(dfsVolumeAnswer([], { cost: 0.075 })));
    postJson.mockImplementationOnce(() =>
      Promise.resolve(dfsVolumeAnswer([], { cost: 0, taskStatus: 40501 })),
    );
    postJson.mockImplementationOnce(() => Promise.reject(new SeoProviderError('HTTP 500')));
    const res = await client.volumes(creds, many, 'pt');
    expect(res.failure).toContain('HTTP 500');
    expect(res.failedRegions).toEqual([]);
    expect(res.volumes.size).toBe(1000);
  });

  // Ревью круг 5: фраза, которую не назвал ни один регион, — не спрошена (прежняя частота цела);
  // названная хоть одним регионом с null — спрошена без данных.
  it('a phrase no region names is not in the measures; a phrase named with null is', async () => {
    const { client } = setup(
      dfsVolumeAnswer([
        { keyword: 'l etranger camus', search_volume: 900 },
        { keyword: 'meursault', search_volume: null },
      ]),
    );
    const res = await client.volumes(creds, ["l'étranger camus", 'meursault'], 'fr');
    expect(res.volumes.has("l'étranger camus")).toBe(false);
    expect(res.volumes.get('meursault')).toBeNull();
    expect(res.volumes.size).toBe(1);
    // спрошены обе — шаг не напишет «часть не влезла» (ревью круг 6)
    expect(res.asked).toBe(2);
  });

  // `tech.md` §10, ревью круг 6: подсказка с управляющими символами чистится, длинная — отбрасывается.
  it('suggestions are cleaned of control characters; too long ones are dropped', async () => {
    const nul = String.fromCharCode(0);
    const { client } = setup(dfsSuggestAnswer([`dom${nul}casmurro`, 'x'.repeat(121)]));
    const res = await client.suggestions(creds, ['dom casmurro'], 'pt', 100);
    expect(res.phrases).toEqual(['dom casmurro']);
  });
});
