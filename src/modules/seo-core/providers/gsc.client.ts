import { Injectable } from '@nestjs/common';
import { createSign } from 'node:crypto';
import { isRecord } from '../../../shared/prisma/json-record.util';
import { bookPageRest } from '../seo-gsc';
import { badShape, type SeoProviderCall, SeoProviderHttp } from './provider-http';
import type { GscCredentials } from './seo-providers.config';

/** Адрес токена — константа: поле `token_uri` из ключа не читается (решение `F09 | F09-4` Q2). */
export const GSC_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GSC_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
const GSC_API = 'https://searchconsole.googleapis.com/webmasters/v3/sites';
/** Окно GSC (`tech.md` §5): 28 дней по вчерашний включительно. */
const GSC_DAYS = 28;
/** Строк «запрос × страница» за один запрос: строки сверх — хвост без показов. */
const GSC_ROW_LIMIT = 1000;

/** Строка Search Analytics: запрос на странице за 28 дней. */
export interface GscRow {
  query: string;
  page: string;
  impressions: number;
  clicks: number;
  position: number;
}

const base64url = (input: string | Buffer): string => Buffer.from(input).toString('base64url');

/** Подписанное утверждение сервисного аккаунта (RS256, срок час). Ключ никуда, кроме подписи, не идёт. */
export function gscAssertion(credentials: GscCredentials, nowSec: number): string {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(
    JSON.stringify({
      iss: credentials.clientEmail,
      scope: GSC_SCOPE,
      aud: GSC_TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${signer.sign(credentials.privateKey).toString('base64url')}`;
}

const isoDay = (date: Date): string => date.toISOString().slice(0, 10);

/** Спецсимволы RE2 в пути (слаг из латиницы и дефисов, но путь берётся как есть). */
const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Фильтр страниц версии для GSC (ревью F09-4 круг 1): путь ровно `pagePath` или с `/` дальше.
 * `contains` пропускал страницы соседних книг (`/en/book/it-ends-with-us` у `/en/book/it`), и они
 * съедали предел строк до отсева `onPagePath`.
 */
export const gscPageRegex = (pagePath: string): string =>
  `^https?://[^/]+${escapeRegex(pagePath)}(/.*)?$`;

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/**
 * Клиент Google Search Console (`F09-4`, `tech.md` §5): токен сервисного аккаунта подписью
 * `node:crypto` (без `google-auth-library`: её транспорт обходит белый список хостов, Q2), затем
 * `searchAnalytics.query` по измерениям `query`, `page` за 28 дней. Страницы версии — те, чей путь
 * равен `pagePath` или продолжает его через `/`.
 */
@Injectable()
export class GscClient {
  constructor(private readonly http: SeoProviderHttp) {}

  async queriesForPages(
    credentials: GscCredentials,
    pagePath: string,
    call: SeoProviderCall = {},
    now: Date = new Date(),
  ): Promise<GscRow[]> {
    const token = await this.token(credentials, Math.floor(now.getTime() / 1000), call);
    const end = new Date(now.getTime() - 24 * 3600 * 1000);
    const start = new Date(end.getTime() - (GSC_DAYS - 1) * 24 * 3600 * 1000);
    const answer = await this.http.postJson(
      `${GSC_API}/${encodeURIComponent(credentials.siteUrl)}/searchAnalytics/query`,
      {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          startDate: isoDay(start),
          endDate: isoDay(end),
          dimensions: ['query', 'page'],
          dimensionFilterGroups: [
            {
              filters: [
                {
                  dimension: 'page',
                  operator: 'includingRegex',
                  expression: gscPageRegex(pagePath),
                },
              ],
            },
          ],
          rowLimit: GSC_ROW_LIMIT,
        }),
      },
      'transient',
      call,
    );
    if (!isRecord(answer)) throw badShape('GSC response');
    const rows = (answer as { rows?: unknown }).rows;
    // Показов не было — поля `rows` нет совсем.
    if (rows === undefined) return [];
    if (!Array.isArray(rows)) throw badShape('GSC rows');
    const out: GscRow[] = [];
    for (const raw of rows as unknown[]) {
      const row = (raw ?? {}) as Record<string, unknown>;
      const keys = row.keys;
      if (
        !Array.isArray(keys) ||
        keys.length !== 2 ||
        typeof keys[0] !== 'string' ||
        typeof keys[1] !== 'string' ||
        !isCount(row.impressions) ||
        !isCount(row.clicks) ||
        !isCount(row.position)
      ) {
        throw badShape('GSC row');
      }
      if (!onPagePath(keys[1], pagePath)) continue;
      out.push({
        query: keys[0],
        page: keys[1],
        impressions: row.impressions,
        clicks: row.clicks,
        position: row.position,
      });
    }
    return out;
  }

  private async token(
    credentials: GscCredentials,
    nowSec: number,
    call: SeoProviderCall,
  ): Promise<string> {
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: gscAssertion(credentials, nowSec),
    }).toString();
    const answer = await this.http.postJson(
      GSC_TOKEN_URL,
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body },
      'transient',
      call,
    );
    const token = (answer as { access_token?: unknown } | null)?.access_token;
    if (typeof token !== 'string' || token === '') throw badShape('GSC token');
    return token;
  }
}

/** Путь страницы равен `pagePath` или продолжает его через `/` — правило `bookPageRest`. */
export const onPagePath = (pageUrl: string, pagePath: string): boolean =>
  bookPageRest(pageUrl, pagePath) !== null;
