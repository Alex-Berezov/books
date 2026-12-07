import { Language, Prisma } from '@prisma/client';
import type { StageCallEstimator } from '../../llm/llm.service';
import { SEO_LEXICONS } from '../../seo-core/lexicon';
import {
  dataForSeoBuildReserve,
  SEO_PROVIDER_CEILING_USD,
} from '../../seo-core/providers/dataforseo.client';
import { SEO_CORE_MAX_KEYWORDS, SEO_GSC_PHRASES_MAX } from '../../seo-core/seo-core.limits';
import type { SeoBuildInput } from '../../seo-core/seo-core.service';
import { seedSeoCandidates } from '../../seo-core/seo-seed';
import { SEO_CLASSIFY_BATCH, SEO_EXPAND_MAX, SEO_SUGGEST_MAX } from './seo-core-write.constants';
import { seoClassifyRequest, seoExpandRequest } from './seo-core-write.prompts';
import { classifyInputOf, expandInputOf, suggestSeeds } from './seo-core-write.steps';

/** Каждый вызов оценки — с одним повтором по замечанию (`callShaped`, `remarks: 1`). */
const PASSES = 2;

/** Фраза пакета в оценке: предел длины фразы ядра не нужен — запросы короткие, а это верх среднего. */
const ESTIMATE_PHRASE = 'x'.repeat(60);

/** Что, кроме входа сборки, меняет её цену. */
export interface SeoBuildScope {
  themes: readonly string[];
  /** Строки ядра версии: незакреплённые идут в разметку, закреплённые — только в замер. */
  unlocked: number;
  locked: number;
  /** GSC включён: его запросы идут в разметку. */
  hasGsc: boolean;
  /** DataForSEO включён и замер не свежий: подсказки и частота платные. */
  hasDataForSeo: boolean;
}

/**
 * Оценка сборки сверху (`tech.md` §4 «Цена»): расширение по затравке и темам анализа, разметка —
 * пакеты по `SEO_CLASSIFY_BATCH` на затравку, `SEO_EXPAND_MAX` фраз модели и незакреплённые строки
 * ядра; каждый вызов × 2 (повтор по замечанию). DataForSEO (`F09-4`) — отдельно и вне лимита LLM:
 * подсказки по затравкам и замер всего списка во всех регионах, не выше потолка U6; без ключей — 0.
 * Одна функция у ручного старта и строки «SEO core» оценки запуска перевода (`F09 | F09-8`, Q5).
 */
export function seoBuildUsd(
  calls: { expand: StageCallEstimator; classify: StageCallEstimator },
  input: SeoBuildInput,
  scope: SeoBuildScope,
): { queries: number; batches: number; usd: Prisma.Decimal; providerUsd: Prisma.Decimal } {
  // В разметку идут и запросы GSC, и подсказки DataForSEO, если источник включён (ревью круг 4):
  // без них лимит операции по умолчанию меньше, чем стоит разметка, — ход встал бы на паузу.
  const fromProviders =
    (scope.hasGsc ? SEO_GSC_PHRASES_MAX : 0) + (scope.hasDataForSeo ? SEO_SUGGEST_MAX : 0);
  const queries = Math.min(
    SEO_CORE_MAX_KEYWORDS,
    input.templates.length + SEO_EXPAND_MAX + fromProviders + scope.unlocked,
  );
  const batches = Math.ceil(queries / SEO_CLASSIFY_BATCH);
  const expandUsd = calls.expand.estimate(
    seoExpandRequest(
      expandInputOf(
        input,
        scope.themes,
        input.templates.map((t) => t.phrase),
      ),
    ),
  );
  const batchUsd = calls.classify.estimate(
    seoClassifyRequest(
      classifyInputOf(
        input,
        Array.from({ length: SEO_CLASSIFY_BATCH }, (_, i) => ({
          n: i + 1,
          phrase: ESTIMATE_PHRASE,
          check: true,
        })),
      ),
    ),
  );
  const measured = Math.min(SEO_CORE_MAX_KEYWORDS, queries + scope.locked);
  return {
    queries,
    batches,
    usd: expandUsd.add(batchUsd.mul(batches)).mul(PASSES),
    providerUsd: scope.hasDataForSeo
      ? Prisma.Decimal.min(
          SEO_PROVIDER_CEILING_USD,
          dataForSeoBuildReserve(measured, suggestSeeds(input).length, input.language),
        )
      : new Prisma.Decimal(0),
  };
}

/**
 * Вход сборки языка, версии которого ещё нет (`F09 | F09-8`, Q5): название, автор и альтернативные
 * названия исходника, словарь языка перевода; мира и анализа у новой версии нет.
 */
export function newVersionInput(source: SeoBuildInput, language: Language): SeoBuildInput {
  const lexicon = SEO_LEXICONS[language];
  return {
    ...source,
    language,
    ctx: { ...source.ctx, lexicon, entities: [], hiddenEntities: [] },
    entities: [],
    templates: seedSeoCandidates(lexicon, source.title, source.author, [], source.altTitles),
  };
}
