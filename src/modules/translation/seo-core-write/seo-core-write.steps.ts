import { SeoIntent, SeoKeywordOrigin, SeoVolumeTier } from '@prisma/client';
import type { SeoBuildEntity, SeoBuildInput } from '../../seo-core/seo-core.service';
import {
  SEO_EXCLUDE_FOREIGN_WORK,
  SEO_EXCLUDE_OFFTOPIC,
  SEO_FINAL_RULES,
  seoRuleOf,
  type SeoModelVerdict,
} from '../../seo-core/seo-distribute';
import {
  cleanSeoPhrase,
  isSignificantSeoWord,
  normalizeSeoPhrase,
  seoWords,
} from '../../seo-core/seo-normalize';
import { SEO_CORE_LIMITS, SEO_GSC_PHRASES_MAX } from '../../seo-core/seo-core.limits';
import { SEO_CLASSIFY_BATCH, SEO_EXPAND_MAX, SEO_SUGGEST_MAX } from './seo-core-write.constants';
import {
  SEO_MODEL_TARGETS,
  type SeoClassifyInput,
  type SeoExpandInput,
} from './seo-core-write.prompts';
import type { SeoWriteRow } from './seo-core-write.data';

/**
 * Шаги хода «Build SEO core» без базы и модели (`F09-3`, `tech.md` §4): строки затравки, чистка
 * ответа расширения, пакеты разметки и ответ модели как решение по строке (решения арбитра
 * `F09 | F09-3` Q3, Q5).
 */

/** Строка сборки из фразы: место ещё не известно, пометка «к модели» — по правилам кода (Q3). */
function rowOf(
  phrase: string,
  normalized: string,
  origin: SeoKeywordOrigin,
  input: Pick<SeoBuildInput, 'ctx' | 'entities'>,
): SeoWriteRow {
  const rule = seoRuleOf(normalized, null, input.ctx);
  return {
    phrase,
    normalized,
    origin,
    tier: null,
    check: !mentionsBook(normalized, input),
    // Окончательные исключения кода (пиратская фраза, склейка алфавитов) и «читать онлайн» без читалки
    // модели не нужны; `noReader` не окончательное — ответ модели его перекрывает (`placeWithModel`).
    classify: !SEO_FINAL_RULES.has(rule) && rule !== 'noReader',
    model: null,
  };
}

/**
 * Фраза называет книгу: значимое слово названия (основного или альтернативного), автора или имени
 * сущности мира. Иначе — «проверить на чужое произведение» (`tech.md` §4 шаг 3).
 */
function mentionsBook(normalized: string, input: Pick<SeoBuildInput, 'ctx' | 'entities'>): boolean {
  const words = new Set(seoWords(normalized));
  const { ctx } = input;
  // Служебные слова языка (словарь `functionWords`) и слова короче трёх букв книгу не называют.
  const functionWords = new Set(ctx.lexicon.functionWords);
  const nameWord = (word: string): boolean => isSignificantSeoWord(word, functionWords);
  const names = [
    ctx.title,
    ...(ctx.altTitles ?? []),
    ctx.author,
    ...ctx.entities.flatMap((e) => e.forms),
    ...(ctx.hiddenEntities ?? []).flatMap((e) => e.forms),
  ];
  return names.some((name) => seoWords(name).some((word) => nameWord(word) && words.has(word)));
}

/** Шаг 1: строки затравки шаблонами (`origin: template`). */
export function seedRows(input: SeoBuildInput): SeoWriteRow[] {
  return input.templates.map((t) => rowOf(t.phrase, t.normalized, 'template', input));
}

/** Фраза расширения и откуда она: модель, GSC, подсказки DataForSEO (`F09-4`). */
export interface SeoExpandedPhrase {
  phrase: string;
  origin: Extract<SeoKeywordOrigin, 'llm' | 'gsc' | 'dataforseo'>;
}

/** Потолок фраз расширения по источнику: модель — `SEO_EXPAND_MAX`, GSC и подсказки — свои (`F09-4`). */
const EXPAND_CAP: Record<SeoExpandedPhrase['origin'], number> = {
  llm: SEO_EXPAND_MAX,
  gsc: SEO_GSC_PHRASES_MAX,
  dataforseo: SEO_SUGGEST_MAX,
};

/**
 * Шаг 3: ответ расширения — нормализация, свод дублей с затравкой и между собой, пустые и длинные
 * фразы отбрасываются (не больше потолка своего источника); незакреплённые строки ядра идут в ту же
 * разметку — пересборка раскладывает их заново с ответом модели (`product.md` §3).
 */
export function cleanRows(
  rows: readonly SeoWriteRow[],
  expanded: readonly SeoExpandedPhrase[],
  unlocked: ReadonlyArray<{ phrase: string; normalized: string; origin: SeoKeywordOrigin }>,
  input: Pick<SeoBuildInput, 'ctx' | 'entities'>,
): SeoWriteRow[] {
  const out = new Map(rows.map((row) => [row.normalized, row] as const));
  const added: Record<SeoExpandedPhrase['origin'], number> = { llm: 0, gsc: 0, dataforseo: 0 };
  for (const raw of expanded) {
    if (added[raw.origin] >= EXPAND_CAP[raw.origin]) continue;
    const phrase = cleanSeoPhrase(raw.phrase);
    const normalized = normalizeSeoPhrase(phrase);
    if (normalized === '' || phrase.length > SEO_CORE_LIMITS.phrase || out.has(normalized)) {
      continue;
    }
    out.set(normalized, rowOf(phrase, normalized, raw.origin, input));
    added[raw.origin]++;
  }
  for (const row of unlocked) {
    if (!out.has(row.normalized)) {
      out.set(row.normalized, rowOf(row.phrase, row.normalized, row.origin, input));
    }
  }
  return [...out.values()];
}

/**
 * Затравки подсказок DataForSEO (решение `F09 | F09-4` Q3): не больше трёх шаблонных фраз с названием —
 * «название + автор», название, первое альтернативное название.
 */
export function suggestSeeds(
  input: Pick<SeoBuildInput, 'title' | 'author' | 'altTitles'>,
): string[] {
  return uniqueSeoPhrases(
    [`${input.title} ${input.author}`, input.title, input.altTitles[0]]
      .filter((p): p is string => typeof p === 'string')
      .map(cleanSeoPhrase),
  );
}

/**
 * Фразы без повторов по `normalizeSeoPhrase`, в порядке первого появления; пустые после
 * нормализации отбрасываются. Одно правило свода для затравок и подсказок (ревью F09-4 круг 2-3).
 */
export function uniqueSeoPhrases(phrases: readonly string[]): string[] {
  const seen = new Set<string>();
  return phrases.filter((phrase) => {
    const key = normalizeSeoPhrase(phrase);
    if (key === '' || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Номера строк, которые идут к модели, по пакетам `SEO_CLASSIFY_BATCH`. */
export function classifyBatches(rows: readonly SeoWriteRow[]): number[][] {
  const indexes = rows.flatMap((row, i) => (row.classify ? [i] : []));
  const batches: number[][] = [];
  for (let i = 0; i < indexes.length; i += SEO_CLASSIFY_BATCH) {
    batches.push(indexes.slice(i, i + SEO_CLASSIFY_BATCH));
  }
  return batches;
}

/** Пункт ответа разметки (`SEO_CLASSIFY_SHAPE`). */
export interface SeoClassifyItem {
  n: number;
  tier: string;
  exclude: string;
  target: string;
  intent: string;
  entity: string;
}

/** Ответ разметки сверх формы: каждый номер пакета ровно один раз (иначе — повтор с замечанием). */
export function classifyErrors(value: unknown, size: number): string[] {
  const items = (value as { items?: unknown }).items;
  if (!Array.isArray(items)) return ['items: not a list'];
  const seen = new Map<number, number>();
  for (const item of items as SeoClassifyItem[]) seen.set(item.n, (seen.get(item.n) ?? 0) + 1);
  const errors: string[] = [];
  for (let n = 1; n <= size; n++) {
    const count = seen.get(n) ?? 0;
    if (count !== 1) errors.push(`n=${n}: answered ${count} times, expected exactly once`);
  }
  for (const n of seen.keys()) {
    if (!Number.isInteger(n) || n < 1 || n > size) errors.push(`n=${n}: no such query`);
  }
  return errors;
}

const isModelTarget = (target: string): target is SeoModelVerdict['target'] & string =>
  (SEO_MODEL_TARGETS as readonly string[]).includes(target);

const isIntent = (intent: string): intent is SeoIntent =>
  (Object.values(SeoIntent) as string[]).includes(intent) && intent !== 'offtopic';

const isTier = (tier: string): tier is SeoVolumeTier =>
  (Object.values(SeoVolumeTier) as string[]).includes(tier);

/** Причины исключения правила 1, которые ставит модель; иное — не исключение. */
const MODEL_EXCLUDES: ReadonlySet<string> = new Set([
  SEO_EXCLUDE_FOREIGN_WORK,
  SEO_EXCLUDE_OFFTOPIC,
]);

/**
 * Решение модели по строке (Q3, Q5). Сущность — по ключу версии: видимая — `world_entity`; скрытая или
 * герой без ключа — `world` с «нет страницы»; ключ, которого в версии нет, или неизвестный раздел —
 * раздела нет (`target: null`, намерение модели остаётся): место по правилам кода (`main_description`)
 * или по подсказке GSC, запрос не теряется (`tech.md` §4 шаг 5; ревью F09-4 круги 4-5).
 */
export function verdictOf(
  item: SeoClassifyItem,
  entities: ReadonlyMap<string, SeoBuildEntity>,
): SeoModelVerdict {
  const excludeReason = MODEL_EXCLUDES.has(item.exclude) ? item.exclude : null;
  const intent = isIntent(item.intent) ? item.intent : null;
  // Неизвестный раздел или ключ — раздела модели нет (`target: null`): строка правила 8 уходит
  // в `main_description` правилами кода или берёт подсказку GSC (Q5; ревью F09-4 круг 4 — прежний
  // `main_description` здесь закрывал подсказке путь почти всегда).
  const lost = {
    excludeReason,
    target: null,
    intent,
    worldEntityId: null,
    noPage: false,
  } as const;
  if (!isModelTarget(item.target)) return lost;
  if (item.target !== 'world_entity') {
    return { excludeReason, target: item.target, intent, worldEntityId: null, noPage: false };
  }
  if (item.entity === '') {
    // Герой без ключа: признак отличает его от скрытой сущности ниже (`F09 | F09-9` Q2б).
    return {
      excludeReason,
      target: 'world',
      intent,
      worldEntityId: null,
      noPage: true,
      heroWithoutKey: true,
    };
  }
  const entity = entities.get(item.entity);
  if (!entity) return lost;
  return entity.visible
    ? { excludeReason, target: 'world_entity', intent, worldEntityId: entity.id, noPage: false }
    : { excludeReason, target: 'world', intent, worldEntityId: null, noPage: true };
}

/** Ответ пакета в строки: группа частоты и решение модели у каждой строки пакета. */
export function withVerdicts(
  rows: readonly SeoWriteRow[],
  batch: readonly number[],
  items: readonly SeoClassifyItem[],
  entities: ReadonlyMap<string, SeoBuildEntity>,
): SeoWriteRow[] {
  const byN = new Map(items.map((item) => [item.n, item] as const));
  const next = [...rows];
  batch.forEach((rowIndex, i) => {
    const item = byN.get(i + 1);
    if (!item) return;
    next[rowIndex] = {
      ...next[rowIndex],
      tier: isTier(item.tier) ? item.tier : null,
      model: verdictOf(item, entities),
    };
  });
  return next;
}

/** Вход расширения (шаг 2 и оценка): видимые герои с формами имени, темы анализа и затравка (Q6). */
export function expandInputOf(
  input: SeoBuildInput,
  themes: readonly string[],
  seeds: readonly string[],
): SeoExpandInput {
  const forms = new Map(input.ctx.entities.map((e) => [e.id, e.forms] as const));
  return {
    language: input.language,
    title: input.title,
    altTitles: input.altTitles,
    author: input.author,
    year: input.year,
    characters: input.entities
      .filter((e) => e.type === 'character' && e.visible)
      .map((e) => ({ name: e.name, forms: forms.get(e.id) ?? [] })),
    themes,
    seeds,
  };
}

/** Вход разметки пакета (шаг 5 и оценка — один вход, ревью `F09-3` круг 1). */
export function classifyInputOf(
  input: SeoBuildInput,
  queries: SeoClassifyInput['queries'],
): SeoClassifyInput {
  return {
    language: input.language,
    title: input.title,
    altTitles: input.altTitles,
    author: input.author,
    entities: input.entities.map((e) => ({ key: e.key, type: e.type, name: e.name })),
    queries,
  };
}
