import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { readLimitedBytes } from '../../../shared/http/read-limited';
import { LlmStepFailure } from '../../llm-worker/llm-task.types';

/** Отказ провайдера при заданных ключах — ошибка шага (решение `F09 | F09-4` Q10), пауза `STEP_FAILED`. */
export const SEO_PROVIDER_FAILED = 'SEO_PROVIDER_FAILED';

/** Хосты провайдеров (`tech.md` §5): другой адрес клиент не открывает. */
const SEO_PROVIDER_HOSTS: ReadonlySet<string> = new Set([
  'api.dataforseo.com',
  'searchconsole.googleapis.com',
  'oauth2.googleapis.com',
]);
/** Таймаут одного запроса (с повтором — у каждой попытки свой). */
const SEO_PROVIDER_TIMEOUT_MS = 60_000;
/** Предел ответа: 1000 фраз частоты или 1000 строк GSC — сотни килобайт JSON. */
const SEO_PROVIDER_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Отказ провайдера: `detail` — для журнала (статус HTTP, код задачи, «форма»), без тела ответа
 * и ключей; `costUsd` — уже оплаченное до отказа (второй регион упал после первого), его ход
 * записывает в траты (Q10).
 */
export class SeoProviderError extends LlmStepFailure {
  constructor(
    readonly detail: string,
    readonly costUsd: Prisma.Decimal = new Prisma.Decimal(0),
  ) {
    super(SEO_PROVIDER_FAILED);
    this.name = 'SeoProviderError';
  }
}

/**
 * Шаг прервали не по вине провайдера — остановка процесса или потеря аренды задачи (решение
 * `F09 | F09-4 круг 3` W1). Несёт оплаченное до обрыва и исходную ошибку: ход записывает траты
 * без пометки отказа и бросает исходную ошибку — исполнитель решает по её типу (`release`).
 */
export class SeoProviderInterrupted extends Error {
  constructor(
    readonly costUsd: Prisma.Decimal,
    readonly original: unknown,
  ) {
    super('SEO provider call interrupted');
    this.name = 'SeoProviderInterrupted';
  }
}

/** Ответ не по ожидаемой форме: ошибка шага, а не пустая частота (`tech.md` §5). */
export const badShape = (what: string, costUsd?: Prisma.Decimal): SeoProviderError =>
  new SeoProviderError(`unexpected response shape: ${what}`, costUsd);

type SeoProviderFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Необязательный транспорт для тестов (как `WikidataClient`): в модуле не объявлен — глобальный `fetch`. */
const SEO_PROVIDER_TEST_FETCH = Symbol('SEO_PROVIDER_TEST_FETCH');

/** Пауза перед повтором на 429: `Retry-After` в секундах, иначе 2 с; не дольше 10 с (ревью круг 3). */
const SEO_PROVIDER_RETRY_DEFAULT_MS = 2_000;
const SEO_PROVIDER_RETRY_MAX_MS = 10_000;

export const retryDelayMs = (retryAfter: string | null): number => {
  const seconds = retryAfter === null || retryAfter.trim() === '' ? NaN : Number(retryAfter);
  const ms =
    Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : SEO_PROVIDER_RETRY_DEFAULT_MS;
  return Math.min(ms, SEO_PROVIDER_RETRY_MAX_MS);
};

/** Пауза, которую прерывает остановка шага или прохода. */
export const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason as Error);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export interface SeoProviderRequest {
  headers: Record<string, string>;
  body: string;
}

/**
 * Повтор запроса (решение `F09 | F09-4 круг 1` R3): `rate-limit` — только на 429 (платные задачи
 * DataForSEO: отказ по частоте не оплачивается, а 5xx, таймаут и обрыв могли быть уже оплачены —
 * ошибка шага, «Continue» повторит); `transient` — 429, 5xx и обрыв (бесплатный GSC).
 */
export type SeoProviderRetry = 'rate-limit' | 'transient';

/**
 * Шаг хода, от имени которого идёт запрос: `beforeAttempt` продлевает аренду задачи перед каждой
 * попыткой, `signal` прерывает запрос при остановке процесса (как `ctx.callOptions` у вызова модели).
 */
export interface SeoProviderCall {
  beforeAttempt?: () => Promise<void>;
  signal?: AbortSignal;
}

const retries = (retry: SeoProviderRetry, status: number): boolean =>
  status === 429 || (retry === 'transient' && status >= 500);

/**
 * Общий HTTP провайдеров частоты (`tech.md` §5): только `https` и хосты белого списка, без
 * переходов, таймаут на попытку, один повтор по `retry`, предел ответа, JSON.
 * Любой отказ — `SeoProviderError`; тело ответа и заголовки запроса в журнал не идут.
 */
@Injectable()
export class SeoProviderHttp {
  private readonly logger = new Logger(SeoProviderHttp.name);
  private readonly fetchImpl: SeoProviderFetch;

  constructor(@Optional() @Inject(SEO_PROVIDER_TEST_FETCH) testFetch?: SeoProviderFetch) {
    this.fetchImpl = testFetch ?? ((url, init) => fetch(url, init));
  }

  async postJson(
    url: string,
    request: SeoProviderRequest,
    retry: SeoProviderRetry,
    call: SeoProviderCall = {},
  ): Promise<unknown> {
    const target = new URL(url);
    if (target.protocol !== 'https:' || !SEO_PROVIDER_HOSTS.has(target.hostname)) {
      throw new SeoProviderError(`host not allowed: ${target.hostname}`);
    }
    for (let attempt = 1; ; attempt++) {
      await call.beforeAttempt?.();
      const timeout = AbortSignal.timeout(SEO_PROVIDER_TIMEOUT_MS);
      let res: Response;
      try {
        res = await this.fetchImpl(target.toString(), {
          method: 'POST',
          redirect: 'error',
          signal: call.signal ? AbortSignal.any([timeout, call.signal]) : timeout,
          headers: { Accept: 'application/json', ...request.headers },
          body: request.body,
        });
      } catch (error) {
        // Остановка процесса — не отказ провайдера: ошибка уходит как есть, без пометки шага.
        if (call.signal?.aborted) throw error;
        const name = error instanceof Error ? error.name : 'error';
        if (attempt === 1 && retry === 'transient') {
          this.logger.warn(`${target.hostname}${target.pathname}: ${name}, retrying once`);
          continue;
        }
        throw new SeoProviderError(`${target.hostname}: ${name}`);
      }
      if (!res.ok) {
        await res.body?.cancel();
        if (attempt === 1 && retries(retry, res.status)) {
          this.logger.warn(
            `${target.hostname}${target.pathname}: HTTP ${res.status}, retrying once`,
          );
          // Повтор сразу же на 429 почти всегда получает тот же 429 (ревью круг 3).
          if (res.status === 429) {
            await pause(retryDelayMs(res.headers.get('retry-after')), call.signal);
          }
          continue;
        }
        throw new SeoProviderError(`${target.hostname}: HTTP ${res.status}`);
      }
      let bytes: Buffer | null;
      try {
        bytes = await readLimitedBytes(res, SEO_PROVIDER_MAX_BYTES);
      } catch (error) {
        // Обрыв посреди тела: задача могла быть оплачена — ошибка шага, чтобы ход записал траты.
        if (call.signal?.aborted) throw error;
        throw new SeoProviderError(
          `${target.hostname}: body read failed (${error instanceof Error ? error.name : 'error'})`,
        );
      }
      if (bytes === null) throw new SeoProviderError(`${target.hostname}: response too large`);
      try {
        return JSON.parse(bytes.toString('utf8')) as unknown;
      } catch {
        throw new SeoProviderError(`${target.hostname}: response is not JSON`);
      }
    }
  }
}
