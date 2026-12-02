/**
 * Записанные ответы провайдеров частоты (`F09-4`): форма — по документации DataForSEO v3 и Search
 * Console API, значения синтетические (не ответы живого аккаунта). Сеть в тестах не открывается:
 * транспорт `SeoProviderHttp` подменяется.
 */

export const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/** Ответ `keywords_data/google_ads/search_volume/live` с одной задачей. */
export function dfsVolumeAnswer(
  items: Array<{ keyword: string; search_volume: unknown }>,
  opts: { cost?: number; taskStatus?: number; status?: number; result?: unknown } = {},
): unknown {
  return {
    version: '0.1.20240801',
    status_code: opts.status ?? 20000,
    status_message: 'Ok.',
    cost: opts.cost ?? 0.075,
    tasks_count: 1,
    tasks_error: opts.taskStatus && opts.taskStatus !== 20000 ? 1 : 0,
    tasks: [
      {
        id: '11111111-1111-1111-1111-111111111111',
        status_code: opts.taskStatus ?? 20000,
        status_message: 'Ok.',
        cost: opts.cost ?? 0.075,
        result_count: items.length,
        path: ['v3', 'keywords_data', 'google_ads', 'search_volume', 'live'],
        data: {},
        result:
          opts.result !== undefined
            ? opts.result
            : items.map((i) => ({
                keyword: i.keyword,
                spell: null,
                location_code: 2724,
                language_code: 'es',
                search_partners: false,
                competition: 'LOW',
                competition_index: 10,
                search_volume: i.search_volume,
                low_top_of_page_bid: null,
                high_top_of_page_bid: null,
                cpc: null,
                monthly_searches: [],
              })),
      },
    ],
  };
}

/** Ответ `dataforseo_labs/google/keyword_suggestions/live`. */
export function dfsSuggestAnswer(keywords: string[] | null, cost = 0.0115): unknown {
  return {
    version: '0.1.20240801',
    status_code: 20000,
    status_message: 'Ok.',
    cost,
    tasks_count: 1,
    tasks_error: 0,
    tasks: [
      {
        id: '22222222-2222-2222-2222-222222222222',
        status_code: 20000,
        status_message: 'Ok.',
        cost,
        result_count: 1,
        path: ['v3', 'dataforseo_labs', 'google', 'keyword_suggestions', 'live'],
        data: {},
        result: [
          {
            se_type: 'google',
            seed_keyword: 'seed',
            location_code: 2840,
            language_code: 'en',
            total_count: keywords?.length ?? 0,
            items_count: keywords?.length ?? 0,
            items:
              keywords === null
                ? null
                : keywords.map((keyword) => ({
                    se_type: 'google',
                    keyword,
                    keyword_info: { search_volume: 10 },
                  })),
          },
        ],
      },
    ],
  };
}

/** Ответ `searchAnalytics.query` с измерениями `query`, `page`. */
export function gscAnswer(
  rows: Array<{
    query: string;
    page: string;
    impressions: number;
    clicks: number;
    position: number;
  }>,
): unknown {
  return {
    rows: rows.map((r) => ({
      keys: [r.query, r.page],
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: r.impressions === 0 ? 0 : r.clicks / r.impressions,
      position: r.position,
    })),
    responseAggregationType: 'byPage',
  };
}
