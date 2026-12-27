import { gscHintOf, gscHits, seoBookPath } from './seo-gsc';

/** Запросы GSC по страницам версии (`F09-4`, решение `F09 | F09-4` Q5): свод и раздел-подсказка. */
describe('seo-gsc (F09-4)', () => {
  const BASE = 'https://bibliaris.com';
  const PATH = seoBookPath('ru', 'oblomov');
  const entities = new Map([['stolz', 'e-stolz']]);

  it.each([
    ['', { target: 'main_description', worldEntityId: null }],
    ['/', { target: 'main_description', worldEntityId: null }],
    ['/summary', { target: 'summary', worldEntityId: null }],
    ['/summary/3', { target: 'summary', worldEntityId: null }],
    ['/analysis', { target: 'analysis', worldEntityId: null }],
    ['/wiki', { target: 'world', worldEntityId: null }],
    ['/wiki/stolz', { target: 'world_entity', worldEntityId: 'e-stolz' }],
    ['/wiki/unknown', { target: 'world', worldEntityId: null }],
    ['/read', null],
    ['/listen', null],
    ['/wiki/stolz/extra', null],
  ])('page %j → %j', (suffix, hint) => {
    expect(gscHintOf(`${BASE}${PATH}${suffix}`, PATH, entities)).toEqual(hint);
  });

  // Ревью F09-4 круг 1: битая процентная кодировка в адресе из GSC — не URIError шага.
  it('a malformed escape in an entity page is world without an entity, not a crash', () => {
    expect(gscHintOf(`${BASE}${PATH}/wiki/abc%E0%A4`, PATH, entities)).toEqual({
      target: 'world',
      worldEntityId: null,
    });
  });

  it('the main page never hints main_meta; another book gives no hint', () => {
    expect(gscHintOf(`${BASE}${PATH}`, PATH, entities)?.target).toBe('main_description');
    expect(gscHintOf(`${BASE}/ru/book/oblomov-2/summary`, PATH, entities)).toBeNull();
  });

  it('one query on several pages: sums, position weighted by impressions, hint by impressions', () => {
    const hits = gscHits(
      [
        {
          query: 'Штольц',
          page: `${BASE}${PATH}/wiki/stolz`,
          impressions: 30,
          clicks: 1,
          position: 4,
        },
        { query: 'штольц ', page: `${BASE}${PATH}`, impressions: 10, clicks: 5, position: 8 },
        { query: 'обломов', page: `${BASE}${PATH}/read`, impressions: 3, clicks: 0, position: 2 },
      ],
      PATH,
      entities,
    );
    expect(hits).toEqual([
      {
        phrase: 'Штольц',
        normalized: 'штольц',
        impressions: 40,
        clicks: 6,
        position: 5,
        hint: { target: 'world_entity', worldEntityId: 'e-stolz' },
      },
      {
        phrase: 'обломов',
        normalized: 'обломов',
        impressions: 3,
        clicks: 0,
        position: 2,
        hint: null,
      },
    ]);
  });

  // `T244` (`LEGACY-520`): позиция округляется десятично, как `Decimal(6,2)` в базе.
  it('the position rounds half up in decimal: 1.005 is 1.01, not 1.00', () => {
    const row = (position: number) => ({
      query: 'обломов',
      page: `${BASE}${PATH}`,
      impressions: 1,
      clicks: 0,
      position,
    });
    expect(gscHits([row(1.005)], PATH, entities)[0].position).toBe(1.01);
    expect(gscHits([row(2.675)], PATH, entities)[0].position).toBe(2.68);
    expect(gscHits([row(4.004)], PATH, entities)[0].position).toBe(4);
  });

  // Решение арбитра `T244 | LEGACY-520` (A): среднее по показам считается в `Decimal`, а не в двоичных числах.
  it('the weighted average is decimal: 1.105 at 121 impressions is 1.11, 1.015 over 4 + 5 is 1.02', () => {
    const page = (suffix: string, impressions: number, position: number) => ({
      query: 'обломов',
      page: `${BASE}${PATH}${suffix}`,
      impressions,
      clicks: 0,
      position,
    });
    expect(gscHits([page('', 121, 1.105)], PATH, entities)[0].position).toBe(1.11);
    expect(
      gscHits([page('', 4, 1.015), page('/summary', 5, 1.015)], PATH, entities)[0].position,
    ).toBe(1.02);
    expect(
      gscHits([page('', 0, 1.105), page('/summary', 0, 1.105)], PATH, entities)[0].position,
    ).toBe(1.11);
  });

  it('equal impressions: more clicks wins, then the order of product.md §1', () => {
    const [byClicks] = gscHits(
      [
        { query: 'q', page: `${BASE}${PATH}/analysis`, impressions: 5, clicks: 1, position: 1 },
        { query: 'q', page: `${BASE}${PATH}/summary`, impressions: 5, clicks: 2, position: 1 },
      ],
      PATH,
      entities,
    );
    expect(byClicks.hint?.target).toBe('summary');
    const [byOrder] = gscHits(
      [
        { query: 'q', page: `${BASE}${PATH}/wiki`, impressions: 5, clicks: 1, position: 1 },
        { query: 'q', page: `${BASE}${PATH}/analysis`, impressions: 5, clicks: 1, position: 1 },
      ],
      PATH,
      entities,
    );
    expect(byOrder.hint?.target).toBe('analysis');
  });

  // `tech.md` §10, ревью круг 6: нулевой байт в jsonb ронял бы шаг; длинный запрос — не запрос читателя.
  it('queries are cleaned of control characters; too long ones are dropped', () => {
    const nul = String.fromCharCode(0);
    const hits = gscHits(
      [
        {
          query: `обломов${nul}диван`,
          page: `${BASE}${PATH}`,
          impressions: 5,
          clicks: 0,
          position: 3,
        },
        { query: 'я'.repeat(121), page: `${BASE}${PATH}`, impressions: 9, clicks: 0, position: 1 },
      ],
      PATH,
      entities,
    );
    expect(hits.map((h) => h.phrase)).toEqual(['обломов диван']);
  });
});
