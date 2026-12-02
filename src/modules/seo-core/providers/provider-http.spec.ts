import {
  retryDelayMs,
  SEO_PROVIDER_FAILED,
  SeoProviderError,
  SeoProviderHttp,
} from './provider-http';
import { jsonResponse } from './providers.spec-fixtures';

/**
 * Общий HTTP провайдеров (`F09-4`, `tech.md` §5): белый список хостов, повтор по виду запроса
 * (решение `F09 | F09-4 круг 1` R3: платный DataForSEO — только 429, бесплатный GSC — 429/5xx/обрыв),
 * продление аренды перед каждой попыткой и остановка шага.
 */
describe('SeoProviderHttp (F09-4)', () => {
  const URL_OK = 'https://api.dataforseo.com/v3/x';
  const req = { headers: { 'Content-Type': 'application/json' }, body: '[]' };

  const setup = (...answers: Array<Response | Error>) => {
    const fetchImpl = jest.fn<Promise<Response>, [string, RequestInit]>(() => {
      const next = answers.shift();
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(next as Response);
    });
    return { http: new SeoProviderHttp(fetchImpl), fetchImpl };
  };

  it.each([
    'https://evil.example.com/v3/x',
    'http://api.dataforseo.com/v3/x',
    'https://api.dataforseo.com.evil.example/v3/x',
  ])('%s: refused without a request', async (url) => {
    const { http, fetchImpl } = setup(jsonResponse({}));
    await expect(http.postJson(url, req, 'transient')).rejects.toThrow(SeoProviderError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['rate-limit', 'transient'] as const)(
    '%s: 429 then 200 — exactly one retry, the second answer is returned',
    async (retry) => {
      const { http, fetchImpl } = setup(jsonResponse({}, 429), jsonResponse({ ok: 1 }));
      await expect(http.postJson(URL_OK, req, retry)).resolves.toEqual({ ok: 1 });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    },
  );

  it('429 twice: a step failure after two requests, not a third', async () => {
    const { http, fetchImpl } = setup(
      jsonResponse({}, 429),
      jsonResponse({}, 429),
      jsonResponse({}),
    );
    const error = await http.postJson(URL_OK, req, 'transient').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SeoProviderError);
    expect((error as SeoProviderError).code).toBe(SEO_PROVIDER_FAILED);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('transient (GSC): 500 or a network drop then 200 — one retry', async () => {
    const http500 = setup(jsonResponse({}, 500), jsonResponse({ ok: 2 }));
    await expect(http500.http.postJson(URL_OK, req, 'transient')).resolves.toEqual({ ok: 2 });
    expect(http500.fetchImpl).toHaveBeenCalledTimes(2);
    const drop = setup(new TypeError('fetch failed'), jsonResponse({ ok: 3 }));
    await expect(drop.http.postJson(URL_OK, req, 'transient')).resolves.toEqual({ ok: 3 });
    expect(drop.fetchImpl).toHaveBeenCalledTimes(2);
  });

  // R3: платная задача могла быть оплачена до обрыва — повтор оплатил бы её второй раз.
  it.each([
    ['500', () => jsonResponse({}, 500)],
    ['503', () => jsonResponse({}, 503)],
    ['a network drop', () => new TypeError('fetch failed')],
  ])('rate-limit (DataForSEO): %s is a step failure without a retry', async (_name, first) => {
    const { http, fetchImpl } = setup(first(), jsonResponse({ ok: 1 }));
    await expect(http.postJson(URL_OK, req, 'rate-limit')).rejects.toThrow(SeoProviderError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('401: a step failure without a retry', async () => {
    const { http, fetchImpl } = setup(jsonResponse({}, 401), jsonResponse({}));
    await expect(http.postJson(URL_OK, req, 'transient')).rejects.toThrow(SeoProviderError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('a body that is not JSON: a step failure, not an empty answer', async () => {
    const { http } = setup(new Response('<html>', { status: 200 }));
    await expect(http.postJson(URL_OK, req, 'transient')).rejects.toThrow(SeoProviderError);
  });

  it('the lease is renewed before every attempt; the stop signal reaches the request', async () => {
    const { http, fetchImpl } = setup(jsonResponse({}, 429), jsonResponse({ ok: 1 }));
    const beforeAttempt = jest.fn().mockResolvedValue(undefined);
    const stop = new AbortController();
    await http.postJson(URL_OK, req, 'rate-limit', { beforeAttempt, signal: stop.signal });
    expect(beforeAttempt).toHaveBeenCalledTimes(2);
    const signal = fetchImpl.mock.calls[0][1].signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    stop.abort();
    expect(signal.aborted).toBe(true);
  });

  it('a lost lease stops before the request', async () => {
    const { http, fetchImpl } = setup(jsonResponse({}));
    const beforeAttempt = jest.fn().mockRejectedValue(new Error('lease lost'));
    await expect(http.postJson(URL_OK, req, 'rate-limit', { beforeAttempt })).rejects.toThrow(
      'lease lost',
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('the request: POST, no redirects, the given headers and body', async () => {
    const { http, fetchImpl } = setup(jsonResponse({}));
    await http.postJson(URL_OK, req, 'rate-limit');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      URL_OK,
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        body: '[]',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      }),
    );
  });

  // Ревью круг 2: остановка процесса — не отказ провайдера (без пометки шага).
  it('a stop of the step is passed through as is, without a retry or a provider failure', async () => {
    const stop = new AbortController();
    stop.abort();
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const { http, fetchImpl } = setup(abort, jsonResponse({}));
    const error = await http
      .postJson(URL_OK, req, 'transient', { signal: stop.signal })
      .catch((e: unknown) => e);
    expect(error).toBe(abort);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  // Ревью круг 2: обрыв посреди тела — ошибка шага, чтобы ход записал оплаченное.
  it('a body that breaks off mid-read is a provider failure', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError('terminated'));
      },
    });
    const { http } = setup(new Response(body, { status: 200 }));
    await expect(http.postJson(URL_OK, req, 'rate-limit')).rejects.toThrow(SeoProviderError);
  });

  // Ревью круг 3: на 429 повтор ждёт Retry-After (не дольше 10 с), иначе 2 с.
  it('the 429 retry waits Retry-After, capped, or 2 s by default', () => {
    expect(retryDelayMs('3')).toBe(3000);
    expect(retryDelayMs('120')).toBe(10_000);
    expect(retryDelayMs(null)).toBe(2000);
    expect(retryDelayMs('soon')).toBe(2000);
  });
});
