import { Logger } from '@nestjs/common';
import { generateKeyPairSync } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import { SeoProvidersResponseDto } from '../dto/seo-core-response.dto';
import { SeoProvidersConfig } from './seo-providers.config';

/**
 * Окружение провайдеров (`F09-4`, `tech.md` §5): пустое — выключено; битый ключ GSC — выключено
 * без текста ключа в журнале; состояние для вкладки — без значений.
 */
describe('SeoProvidersConfig (F09-4)', () => {
  const KEY = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  const config = (env: Record<string, string | undefined>) =>
    new SeoProvidersConfig({ get: (name: string) => env[name] } as unknown as ConfigService);

  afterEach(() => jest.restoreAllMocks());

  it('no variables, empty or blank values: both sources are off', () => {
    for (const env of [
      {},
      { DATAFORSEO_LOGIN: '', DATAFORSEO_PASSWORD: '' },
      { DATAFORSEO_LOGIN: ' ', DATAFORSEO_PASSWORD: 'p', GSC_SERVICE_ACCOUNT_JSON: '  ' },
      { DATAFORSEO_LOGIN: 'l', GSC_SITE_URL: 'sc-domain:x' },
    ]) {
      const c = config(env);
      expect(c.dataForSeo()).toBeNull();
      expect(c.gsc()).toBeNull();
      expect(c.state('en')).toEqual({ volume: 'estimate', gsc: false });
    }
  });

  it('keys set: credentials trimmed, the state carries no values', () => {
    const c = config({
      DATAFORSEO_LOGIN: ' login ',
      DATAFORSEO_PASSWORD: 'pass',
      GSC_SERVICE_ACCOUNT_JSON: JSON.stringify({
        client_email: 'sa@p.iam.gserviceaccount.com',
        private_key: KEY,
        token_uri: 'https://evil.example.com/token',
      }),
      GSC_SITE_URL: 'sc-domain:bibliaris.com',
    });
    expect(c.dataForSeo()).toEqual({ login: 'login', password: 'pass' });
    expect(c.gsc()).toEqual({
      clientEmail: 'sa@p.iam.gserviceaccount.com',
      privateKey: KEY,
      siteUrl: 'sc-domain:bibliaris.com',
    });
    expect(c.state('en')).toEqual({ volume: 'dataforseo', gsc: true });
    // Решение `F09 | F09-9` 12.12.2026: у ru нет региона DataForSEO — в шапке оценка модели.
    expect(c.state('ru')).toEqual({ volume: 'estimate', gsc: true });
    expect(c.state('en')).toEqual({ volume: 'dataforseo', gsc: true });
    expect(JSON.stringify(c.state('en'))).not.toMatch(/login|pass|BEGIN|gserviceaccount/);
  });

  it.each([
    ['not JSON', `{"private_key":"${'x'.repeat(10)}MIIsecret`],
    ['no private_key', JSON.stringify({ client_email: 'sa@p', note: 'MIIsecret' })],
    // ревью круг 2: не ключ — подпись упала бы на каждом «Continue»; источник выключен
    [
      'a private_key that is not a key',
      JSON.stringify({
        client_email: 'sa@p',
        private_key: '-----BEGIN PRIVATE KEY-----\nMIIsecret',
      }),
    ],
  ])('broken GSC key (%s): off, and the log line has no part of the key', (_name, raw) => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const c = config({ GSC_SERVICE_ACCOUNT_JSON: raw, GSC_SITE_URL: 'sc-domain:x' });
    expect(c.gsc()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('MIIsecret');
  });

  // Ревью круг 4: вкладка читает состояние на каждом опросе — битый ключ пишется в журнал один раз
  // на значение, новое значение — снова.
  it('a broken key is logged once per value, a new value is logged again', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const env: Record<string, string> = {
      GSC_SERVICE_ACCOUNT_JSON: '{bad',
      GSC_SITE_URL: 'sc-domain:x',
    };
    const c = config(env);
    c.state('en');
    c.state('en');
    c.gsc();
    expect(warn).toHaveBeenCalledTimes(1);
    env.GSC_SERVICE_ACCOUNT_JSON = '{worse';
    c.state('en');
    expect(warn).toHaveBeenCalledTimes(2);
  });

  // Ревью круг 5: перечень `volume` в контракте (`SeoProvidersResponseDto`) — ровно те значения, что даёт
  // `state()`: новое значение без правки контракта фронт показал бы «undefined».
  it('the volume enum of the contract is exactly what state() returns', () => {
    const meta = Reflect.getMetadata(
      'swagger/apiModelProperties',
      SeoProvidersResponseDto.prototype,
      'volume',
    ) as { enum: string[] };
    const off = config({}).state('en').volume;
    const on = config({ DATAFORSEO_LOGIN: 'l', DATAFORSEO_PASSWORD: 'p' }).state('en').volume;
    expect([...meta.enum].sort()).toEqual([off, on].sort());
  });
});
