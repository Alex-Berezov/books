import { createVerify, generateKeyPairSync } from 'node:crypto';
import {
  GSC_SCOPE,
  GSC_TOKEN_URL,
  GscClient,
  gscAssertion,
  gscPageRegex,
  onPagePath,
} from './gsc.client';
import { SeoProviderError, type SeoProviderHttp } from './provider-http';
import { gscAnswer } from './providers.spec-fixtures';

/**
 * Клиент Search Console (`F09-4`, решение `F09 | F09-4` Q2): подпись RS256 через `node:crypto`,
 * адрес токена — константа (поле `token_uri` ключа не читается), строки — только страниц версии.
 * Ключевая пара создаётся в спеке и в репозиторий не кладётся.
 */
describe('GscClient (F09-4)', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const creds = {
    clientEmail: 'seo@project.iam.gserviceaccount.com',
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    siteUrl: 'sc-domain:bibliaris.com',
  };
  const NOW = new Date('2026-12-01T10:00:00Z');

  const setup = (...answers: unknown[]) => {
    const postJson = jest.fn<
      Promise<unknown>,
      [string, { headers: Record<string, string>; body: string }]
    >(() => Promise.resolve(answers.shift()));
    return { client: new GscClient({ postJson } as unknown as SeoProviderHttp), postJson };
  };

  it('the assertion is an RS256 JWT of the service account, valid for an hour', () => {
    const jwt = gscAssertion(creds, 1_000_000);
    const [header, claims, signature] = jwt.split('.');
    const verify = createVerify('RSA-SHA256');
    verify.update(`${header}.${claims}`);
    expect(verify.verify(publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({
      iss: creds.clientEmail,
      scope: GSC_SCOPE,
      aud: GSC_TOKEN_URL,
      iat: 1_000_000,
      exp: 1_003_600,
    });
  });

  it('token at the fixed Google address, then the query: 28 days, query × page, the book path', async () => {
    const { client, postJson } = setup(
      { access_token: 'ya29.token', expires_in: 3599, token_type: 'Bearer' },
      gscAnswer([
        {
          query: 'обломов краткое содержание',
          page: 'https://bibliaris.com/ru/book/oblomov/summary',
          impressions: 40,
          clicks: 3,
          position: 7.5,
        },
        {
          query: 'обломов 2',
          page: 'https://bibliaris.com/ru/book/oblomov-2',
          impressions: 9,
          clicks: 1,
          position: 3,
        },
      ]),
    );
    const rows = await client.queriesForPages(creds, '/ru/book/oblomov', {}, NOW);
    expect(rows).toEqual([
      {
        query: 'обломов краткое содержание',
        page: 'https://bibliaris.com/ru/book/oblomov/summary',
        impressions: 40,
        clicks: 3,
        position: 7.5,
      },
    ]);
    expect(postJson).toHaveBeenCalledTimes(2);
    const [tokenCall, queryCall] = postJson.mock.calls;
    expect(tokenCall[0]).toBe(GSC_TOKEN_URL);
    const form = new URLSearchParams(tokenCall[1].body);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(form.get('assertion')?.split('.')).toHaveLength(3);
    expect(queryCall[0]).toBe(
      'https://searchconsole.googleapis.com/webmasters/v3/sites/sc-domain%3Abibliaris.com/searchAnalytics/query',
    );
    expect(queryCall[1].headers.Authorization).toBe('Bearer ya29.token');
    expect(JSON.parse(queryCall[1].body)).toEqual({
      startDate: '2026-11-03',
      endDate: '2026-11-30',
      dimensions: ['query', 'page'],
      dimensionFilterGroups: [
        {
          filters: [
            {
              dimension: 'page',
              operator: 'includingRegex',
              expression: '^https?://[^/]+/ru/book/oblomov(/.*)?$',
            },
          ],
        },
      ],
      rowLimit: 1000,
    });
  });

  it('no impressions: the answer has no rows field — an empty list', async () => {
    const { client } = setup({ access_token: 't' }, { responseAggregationType: 'byPage' });
    await expect(client.queriesForPages(creds, '/en/book/x', {}, NOW)).resolves.toEqual([]);
  });

  it.each([
    ['no token', [{ error: 'invalid_grant' }]],
    ['rows not a list', [{ access_token: 't' }, { rows: {} }]],
    [
      'a row without clicks',
      [
        { access_token: 't' },
        { rows: [{ keys: ['q', 'https://x/en/book/x'], impressions: 1, position: 1 }] },
      ],
    ],
  ])('unexpected shape (%s): a step failure', async (_name, answers) => {
    const { client } = setup(...answers);
    await expect(client.queriesForPages(creds, '/en/book/x', {}, NOW)).rejects.toThrow(
      SeoProviderError,
    );
  });

  it('page path: the book page and its subpages, not a neighbour slug', () => {
    expect(onPagePath('https://bibliaris.com/en/book/x', '/en/book/x')).toBe(true);
    expect(onPagePath('https://bibliaris.com/en/book/x/wiki/anna', '/en/book/x')).toBe(true);
    expect(onPagePath('https://bibliaris.com/en/book/x-2', '/en/book/x')).toBe(false);
    expect(onPagePath('not a url', '/en/book/x')).toBe(false);
  });

  // Ревью F09-4 круг 1: `contains` пропускал соседние книги, они съедали предел строк до отсева.
  // Выражение без обратных ссылок и просмотров — RE2 GSC и RegExp разбирают его одинаково.
  it('the page filter is the book path itself or its subpages, not a neighbour slug', () => {
    const re = new RegExp(gscPageRegex('/en/book/it'));
    expect(re.test('https://bibliaris.com/en/book/it')).toBe(true);
    expect(re.test('https://bibliaris.com/en/book/it/wiki/pennywise')).toBe(true);
    expect(re.test('https://bibliaris.com/en/book/it-ends-with-us')).toBe(false);
    expect(re.test('https://bibliaris.com/ru/book/it')).toBe(false);
    expect(new RegExp(gscPageRegex('/en/book/a.b')).test('https://x/en/book/aXb')).toBe(false);
  });

  it('token and query are sent as transient (free GSC) with the step call', async () => {
    const { client, postJson } = setup({ access_token: 't' }, { rows: [] });
    const call = { beforeAttempt: jest.fn(), signal: new AbortController().signal };
    await client.queriesForPages(creds, '/en/book/x', call, NOW);
    expect(postJson).toHaveBeenCalledTimes(2);
    for (const c of postJson.mock.calls as unknown[][]) {
      expect(c[2]).toBe('transient');
      expect(c[3]).toBe(call);
    }
  });
});
