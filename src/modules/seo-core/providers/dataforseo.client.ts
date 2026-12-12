import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Language } from '@prisma/client';
import { hasSeoRegion, SEO_REGIONS, type SeoRegion } from '../regions';
import { externalSeoPhrase, normalizeSeoPhrase, seoWords } from '../seo-normalize';
import { isRecord } from '../../../shared/prisma/json-record.util';
import {
  badShape,
  type SeoProviderCall,
  SeoProviderError,
  SeoProviderHttp,
  SeoProviderInterrupted,
} from './provider-http';
import type { DataForSeoCredentials } from './seo-providers.config';

const API = 'https://api.dataforseo.com/v3';
export const DATAFORSEO_VOLUME_URL = `${API}/keywords_data/google_ads/search_volume/live`;
export const DATAFORSEO_SUGGEST_URL = `${API}/dataforseo_labs/google/keyword_suggestions/live`;

/** Код успеха DataForSEO у ответа и у задачи: ошибки задач приходят с HTTP 200. */
const DFS_OK = 20000;

/**
 * Пределы Google Ads для фразы частоты (решение `F09 | F09-4` Q4; сверить с документацией
 * DataForSEO на живой проверке): длиннее — не мерится, частота `null`.
 */
const DATAFORSEO_PHRASE_MAX_CHARS = 80;
const DATAFORSEO_PHRASE_MAX_WORDS = 10;
/** Фраз в одной задаче частоты. */
const DATAFORSEO_VOLUME_CHUNK = 1000;
/**
 * Цена задачи сверху — для резерва под потолок U6 до вызова (`tech.md` §4 «Цена»); факт — поле `cost`
 * ответа. Сверить с прайсом DataForSEO на живой проверке.
 */
export const DATAFORSEO_VOLUME_TASK_USD = new Prisma.Decimal('0.075');
export const DATAFORSEO_SUGGEST_TASK_USD = new Prisma.Decimal('0.02');
/** Потолок трат DataForSEO на одну сборку версии (U6 в `features/F09-seo-core/README.md`). */
export const SEO_PROVIDER_CEILING_USD = new Prisma.Decimal('0.30');

export interface DataForSeoVolumes {
  /**
   * Частота по `normalizeSeoPhrase` только у спрошенных фраз: число — сумма регионов с числом;
   * `null` — числа нет ни в одном. Фразы, до которых не дошёл потолок, в карте отсутствуют.
   */
  volumes: Map<string, number | null>;
  /**
   * Сколько фраз спрошено (целиком отвеченные куски). Не размер `volumes`: фраза, которую ответ
   * назвал в другом написании, из карты убрана, но спрошена (ревью круг 6).
   */
  asked: number;
  costUsd: Prisma.Decimal;
  /** Страны, чья задача отказала при ответе другого региона того же куска (V2). */
  failedRegions: string[];
  /**
   * Отказ провайдера на куске после первого (решение `F09 | F09-4 круг 3` W2): замеренное до него
   * отдаётся, фраз отказавшего и следующих кусков в карте нет; `detail` — для журнала.
   */
  failure: string | null;
}

/** Отказ самой задачи DataForSEO (код задачи не 20000 при HTTP 200): по нему частота частичная (V2). */
class DataForSeoTaskError extends SeoProviderError {
  constructor(detail: string, costUsd: Prisma.Decimal) {
    super(detail, costUsd);
    this.name = 'DataForSeoTaskError';
  }
}

/** Ответ задачи частоты одного региона в суммы куска; один ключ — одно число на регион. */
function addRegionVolumes(
  sums: Map<string, number | null>,
  result: unknown,
  paid: Prisma.Decimal,
  answeredKeys: Set<string>,
): void {
  if (!Array.isArray(result)) throw badShape('search_volume result', paid);
  const counted = new Set<string>();
  for (const item of result as unknown[]) {
    const { keyword, search_volume } = (item ?? {}) as Record<string, unknown>;
    if (typeof keyword !== 'string') throw badShape('search_volume keyword', paid);
    answeredKeys.add(normalizeSeoPhrase(keyword));
    if (search_volume === null || search_volume === undefined) continue;
    if (typeof search_volume !== 'number' || !Number.isInteger(search_volume)) {
      throw badShape('search_volume value', paid);
    }
    if (search_volume < 0) throw badShape('search_volume value', paid);
    const normalized = normalizeSeoPhrase(keyword);
    if (!sums.has(normalized) || counted.has(normalized)) continue;
    counted.add(normalized);
    // Регион с числом прибавляется; `null` другого региона сумму не обнуляет (Q4).
    sums.set(normalized, (sums.get(normalized) ?? 0) + search_volume);
  }
}

export interface DataForSeoSuggestions {
  phrases: string[];
  costUsd: Prisma.Decimal;
}

/** Фразу можно мерить: Google Ads не принимает длинные (Q4); меряется нормализованная форма. */
export function dataForSeoMeasurable(phrase: string): boolean {
  const normalized = normalizeSeoPhrase(phrase);
  return (
    normalized !== '' &&
    normalized.length <= DATAFORSEO_PHRASE_MAX_CHARS &&
    seoWords(normalized).length <= DATAFORSEO_PHRASE_MAX_WORDS
  );
}

/**
 * Фразы к замеру: нормализованные (Google Ads отклоняет задачу целиком на `?`, `,`, `!` и прочих
 * знаках — ревью F09-4 круг 1), без повторов по `normalizeSeoPhrase` и без длинных.
 */
export function dataForSeoPhrases(phrases: readonly string[]): string[] {
  return [...new Set(phrases.filter(dataForSeoMeasurable).map(normalizeSeoPhrase))];
}

/**
 * Цена DataForSEO на сборку сверху — одна формула для оценки до старта и для решения хода о подсказках
 * (ревью F09-4 круг 2): подсказки по затравкам и замер списка из `phrases` фраз во всех регионах.
 */
export const dataForSeoBuildReserve = (
  phrases: number,
  seeds: number,
  language: Language,
): Prisma.Decimal =>
  DATAFORSEO_SUGGEST_TASK_USD.mul(seeds).add(dataForSeoVolumeReserve(phrases, language));

/** Резерв на замер `count` фраз во всех регионах языка: задачи × цена задачи. */
export function dataForSeoVolumeReserve(count: number, language: Language): Prisma.Decimal {
  const tasks = Math.ceil(count / DATAFORSEO_VOLUME_CHUNK) * SEO_REGIONS[language].length;
  return DATAFORSEO_VOLUME_TASK_USD.mul(tasks);
}

/**
 * Сколько фраз частоты влезает в остаток потолка U6 после `spent` (решение `F09 | F09-4 круг 1` R4):
 * целые задачи во всех регионах языка по цене задачи сверху.
 */
export function dataForSeoAffordable(spent: Prisma.Decimal, language: Language): number {
  if (!hasSeoRegion(language)) return 0;
  const tasks = SEO_PROVIDER_CEILING_USD.sub(spent)
    .div(DATAFORSEO_VOLUME_TASK_USD)
    .floor()
    .toNumber();
  const perRegion = Math.floor(Math.max(0, tasks) / SEO_REGIONS[language].length);
  return perRegion * DATAFORSEO_VOLUME_CHUNK;
}

interface DfsTask {
  status_code: unknown;
  cost: unknown;
  result: unknown;
}

/**
 * Клиент DataForSEO (`F09-4`, `tech.md` §5): частота Google Ads по регионам языка (сумма) и подсказки
 * DataForSEO Labs по первому региону. Одна задача — один запрос (live). Проверяется код ответа
 * и задачи, а не только HTTP; форма — по полям, которыми пользуется ход.
 */
@Injectable()
export class DataForSeoClient {
  constructor(private readonly http: SeoProviderHttp) {}

  /**
   * Частота кусками по `DATAFORSEO_VOLUME_CHUNK` во всех регионах языка (сумма). Перед каждым куском
   * фактические траты (`spent` хода + оплаченное здесь) и цена задач куска (задача × регионы)
   * сверяются с потолком U6 (решения `F09 | F09-4 круг 2` V3, `круг 3` W3): не влезает — куски дальше
   * не спрашиваются, их фраз в ответе нет. Отказ задачи одного региона при ответе другого по тому же
   * куску — частичная сумма со страной в `failedRegions` (V2). Отказ провайдера (HTTP, форма, все
   * регионы куска) на первом куске — ошибка шага; на следующих — частичный ответ с `failure` (W2):
   * оплаченные куски не теряются.
   */
  async volumes(
    credentials: DataForSeoCredentials,
    phrases: readonly string[],
    language: Language,
    call: SeoProviderCall = {},
    spent: Prisma.Decimal = new Prisma.Decimal(0),
  ): Promise<DataForSeoVolumes> {
    const measurable = dataForSeoPhrases(phrases);
    const volumes = new Map<string, number | null>();
    const failedRegions = new Set<string>();
    let costUsd = new Prisma.Decimal(0);
    let asked = 0;
    // Язык без региона (`ru`, `F09 | F09-9` 12.12.2026): не спрошено ничего, а не «спрошено, чисел нет».
    if (!hasSeoRegion(language))
      return { volumes, asked, costUsd, failedRegions: [], failure: null };
    for (let i = 0; i < measurable.length; i += DATAFORSEO_VOLUME_CHUNK) {
      const chunkPrice = DATAFORSEO_VOLUME_TASK_USD.mul(SEO_REGIONS[language].length);
      if (spent.add(costUsd).add(chunkPrice).gt(SEO_PROVIDER_CEILING_USD)) break;
      const slice = measurable.slice(i, i + DATAFORSEO_VOLUME_CHUNK);
      let chunk: { sums: Map<string, number | null>; costUsd: Prisma.Decimal; failed: string[] };
      try {
        chunk = await this.volumeChunk(credentials, slice, language, call, costUsd);
      } catch (error) {
        if (!(error instanceof SeoProviderError) || i === 0) throw error;
        // Кусок после первого: замеренное отдаётся, хвост — не спрошен (V1, W2).
        return {
          volumes,
          asked,
          costUsd: error.costUsd,
          failedRegions: [...failedRegions],
          failure: error.detail,
        };
      }
      costUsd = chunk.costUsd;
      asked += slice.length;
      // Страны без данных — только из целиком замеренных кусков (ревью круг 4).
      for (const country of chunk.failed) failedRegions.add(country);
      for (const [phrase, volume] of chunk.sums) volumes.set(phrase, volume);
    }
    return { volumes, asked, costUsd, failedRegions: [...failedRegions], failure: null };
  }

  /** Один кусок во всех регионах: сумма ответивших; все регионы отказали — ошибка с оплаченным. */
  private async volumeChunk(
    credentials: DataForSeoCredentials,
    chunk: readonly string[],
    language: Language,
    call: SeoProviderCall,
    paidBefore: Prisma.Decimal,
  ): Promise<{ sums: Map<string, number | null>; costUsd: Prisma.Decimal; failed: string[] }> {
    const failed: string[] = [];
    const sums = new Map<string, number | null>(chunk.map((p) => [p, null] as const));
    // Фразы, о которых ответил хоть один регион. Не названная ни одним (провайдер вернул её
    // в другом написании) — не спрошена: прежняя частота строки не стирается (V1, ревью круг 5).
    const answeredKeys = new Set<string>();
    let costUsd = paidBefore;
    let answered = 0;
    let lastFailure: SeoProviderError | null = null;
    for (const region of SEO_REGIONS[language]) {
      let task: { cost: Prisma.Decimal; result: unknown };
      try {
        task = await this.task(credentials, DATAFORSEO_VOLUME_URL, costUsd, call, {
          keywords: chunk,
          location_code: region.locationCode,
          language_code: region.languageCode,
        });
      } catch (error) {
        if (!(error instanceof DataForSeoTaskError)) throw error;
        // Регион без данных отвечает ошибкой задачи (regions.ts): оплаченное учитывается,
        // сумма идёт по ответившим регионам куска.
        costUsd = error.costUsd;
        failed.push(region.country);
        lastFailure = error;
        continue;
      }
      costUsd = costUsd.add(task.cost);
      answered++;
      addRegionVolumes(sums, task.result, costUsd, answeredKeys);
    }
    if (answered === 0 && lastFailure) throw new SeoProviderError(lastFailure.detail, costUsd);
    for (const phrase of chunk) if (!answeredKeys.has(phrase)) sums.delete(phrase);
    return { sums, costUsd, failed };
  }

  /** Подсказки по затравкам — первый регион языка (Q3), до `limit` на затравку. */
  async suggestions(
    credentials: DataForSeoCredentials,
    seeds: readonly string[],
    language: Language,
    limit: number,
    call: SeoProviderCall = {},
  ): Promise<DataForSeoSuggestions> {
    const phrases: string[] = [];
    let costUsd = new Prisma.Decimal(0);
    if (!hasSeoRegion(language)) return { phrases, costUsd };
    const region: SeoRegion = SEO_REGIONS[language][0];
    for (const seed of seeds) {
      const task = await this.task(credentials, DATAFORSEO_SUGGEST_URL, costUsd, call, {
        keyword: seed,
        location_code: region.locationCode,
        language_code: region.languageCode,
        limit,
        include_seed_keyword: false,
      });
      costUsd = costUsd.add(task.cost);
      // Нет подсказок — `result: null` или `items: null`; иная форма — ошибка шага.
      if (task.result === null) continue;
      if (!Array.isArray(task.result)) throw badShape('keyword_suggestions result', costUsd);
      for (const block of task.result as unknown[]) {
        const items = (block as { items?: unknown } | null)?.items;
        if (items === null || items === undefined) continue;
        if (!Array.isArray(items)) throw badShape('keyword_suggestions items', costUsd);
        for (const item of items as unknown[]) {
          const keyword = (item as { keyword?: unknown } | null)?.keyword;
          if (typeof keyword !== 'string') throw badShape('keyword_suggestions keyword', costUsd);
          const phrase = externalSeoPhrase(keyword);
          if (phrase !== null) phrases.push(phrase);
        }
      }
    }
    return { phrases, costUsd };
  }

  /** Одна задача live: код ответа и задачи — успех, `cost` — число; иначе ошибка шага с оплаченным. */
  private async task(
    credentials: DataForSeoCredentials,
    url: string,
    paid: Prisma.Decimal,
    call: SeoProviderCall,
    body: Record<string, unknown>,
  ): Promise<{ cost: Prisma.Decimal; result: unknown }> {
    const auth = Buffer.from(`${credentials.login}:${credentials.password}`).toString('base64');
    let answer: unknown;
    try {
      // Задача live оплачивается за запрос: повтор только на 429 (решение `F09 | F09-4 круг 1` R3).
      answer = await this.http.postJson(
        url,
        {
          headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
          body: JSON.stringify([body]),
        },
        'rate-limit',
        call,
      );
    } catch (error) {
      if (error instanceof SeoProviderError) throw new SeoProviderError(error.detail, paid);
      // Остановка или потеря аренды — не отказ провайдера, но оплаченное до неё ход записывает (W1).
      throw new SeoProviderInterrupted(paid, error);
    }
    if (!isRecord(answer)) throw badShape('response', paid);
    const top = answer as { status_code?: unknown; tasks?: unknown };
    if (top.status_code !== DFS_OK) {
      throw new SeoProviderError(`DataForSEO status ${String(top.status_code)}`, paid);
    }
    if (!Array.isArray(top.tasks) || top.tasks.length !== 1) throw badShape('tasks', paid);
    if (!isRecord(top.tasks[0])) throw badShape('task', paid);
    const task = top.tasks[0] as unknown as DfsTask;
    if (typeof task.cost !== 'number' || !Number.isFinite(task.cost) || task.cost < 0) {
      throw badShape('task cost', paid);
    }
    const cost = new Prisma.Decimal(task.cost);
    if (task.status_code !== DFS_OK) {
      throw new DataForSeoTaskError(
        `DataForSEO task status ${String(task.status_code)}`,
        paid.add(cost),
      );
    }
    return { cost, result: task.result };
  }
}
