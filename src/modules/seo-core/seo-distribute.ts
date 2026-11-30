import type { SeoIntent, SeoTarget, SeoVolumeTier } from '@prisma/client';
import type { SeoLexicon } from './lexicon';
import { seoWords } from './seo-normalize';

/**
 * Распределение запроса по разделам правилами кода (F09-1, `product.md` §4; решения арбитра
 * `F09 | F09-1` п.3, п.4, п.7, п.8, п.9). Без модели и без базы: чистые функции.
 *
 * Порядок — первое совпадение решает:
 * 1. пиратский маркер → `excluded` (`piracy`);
 * 2. имя сущности мира + маркер характеристики, или имя, которого нет в словах названия
 *    («Штольц», но не «Обломов» у романа «Обломов», п.7) → `world_entity`;
 * 3. «герои / персонажи» → `world`;
 * 4. пересказ → `summary`;
 * 5. разбор и цитаты → `analysis`;
 *    — «читать онлайн» без читалки → `excluded` (`no_reader`, п.8): после 2–5, чтобы
 *      «читать краткое содержание» осталось пересказом;
 * 6. вопрос, или группа частоты `low` (только при `tier = low`, п.3) → `main_faq`;
 * 7. ровно шесть видов — название, «название + автор», «читать онлайн», «книга», «о чём»,
 *    «отзывы» — кандидаты в `main_meta`; пятёрку выбирает `distributeSeoCore` (п.4), остальные
 *    кандидаты — `main_description`;
 * 8. не попавшее ни под одно правило (в том числе «название + другое слово») → `main_description`
 *    (`product.md` §4 правило 8, решение арбитра п.9).
 *
 * Маркеры ищутся в словах фразы **без** слов названия и автора: «The Book Thief summary» —
 * пересказ, а не «книга». Имена сущностей — по всей фразе.
 */

export const SEO_META_LIMIT = 5;

/** Причины исключения: две ставят правила кода, третью — редактор, если не назвал свою. */
export const SEO_EXCLUDE_PIRACY = 'piracy';
export const SEO_EXCLUDE_NO_READER = 'no_reader';
/** Причина исключения редактором по умолчанию. */
export const SEO_EXCLUDE_EDITOR = 'editor';

/** Сущность мира для правила 2: формы имени уже в виде `normalizeSeoPhrase`. */
export interface SeoEntityForms {
  id: string;
  forms: readonly string[];
}

export interface SeoDistributeContext {
  lexicon: SeoLexicon;
  /** Название и автор версии в виде `normalizeSeoPhrase`. */
  title: string;
  /** Альтернативные названия (`BookVersion.alternativeTitles`) в виде `normalizeSeoPhrase`. */
  altTitles?: readonly string[];
  author: string;
  /** У версии есть читалка: `type = text` и хотя бы одна глава (п.8). */
  hasReader: boolean;
  entities: readonly SeoEntityForms[];
}

export interface SeoPlacement {
  target: SeoTarget;
  intent: SeoIntent;
  worldEntityId: string | null;
  excludeReason: string | null;
}

/** Место кандидата в `main_meta` при равной частоте (п.4): меньше — выше. */
const META_RANK = {
  titleAuthor: 0,
  title: 1,
  readOnline: 2,
  book: 3,
  about: 4,
  reviews: 5,
} as const;

interface RulePlacement extends SeoPlacement {
  /** Только у правила 7: место в очереди на пятёрку `main_meta`. */
  metaRank: number | null;
}

function tokenMatches(word: string, token: string): boolean {
  return token.endsWith('*') ? word.startsWith(token.slice(0, -1)) : word === token;
}

/** Позиция первого вхождения последовательности слов `needle` в `words`, иначе -1. */
function indexOfSequence(words: readonly string[], needle: readonly string[]): number {
  if (needle.length === 0 || needle.length > words.length) return -1;
  for (let i = 0; i + needle.length <= words.length; i++) {
    if (needle.every((token, j) => tokenMatches(words[i + j], token))) return i;
  }
  return -1;
}

function hasMarker(words: readonly string[], markers: readonly string[]): boolean {
  return markers.some((marker) => indexOfSequence(words, seoWords(marker)) !== -1);
}

/** Слова фразы без первого вхождения последовательности `remove`. */
function without(words: readonly string[], remove: readonly string[]): string[] {
  const at = indexOfSequence(words, remove);
  if (at === -1) return [...words];
  return [...words.slice(0, at), ...words.slice(at + remove.length)];
}

/**
 * Правило 2: сущность с самой длинной формой, засчитанной по п.7. Форма из одних слов названия
 * или автора («Fyodor» у Достоевского) без маркера характеристики не засчитывается.
 */
function matchEntity(
  words: readonly string[],
  knownWords: ReadonlySet<string>,
  characterMarker: boolean,
  entities: readonly SeoEntityForms[],
): string | null {
  let best: { id: string; length: number } | null = null;
  for (const entity of entities) {
    for (const form of entity.forms) {
      const formWords = seoWords(form);
      if (indexOfSequence(words, formWords) === -1) continue;
      const counts = characterMarker || formWords.some((word) => !knownWords.has(word));
      if (counts && (best === null || formWords.length > best.length)) {
        best = { id: entity.id, length: formWords.length };
      }
    }
  }
  return best?.id ?? null;
}

function placement(
  target: SeoTarget,
  intent: SeoIntent,
  extra: Partial<RulePlacement> = {},
): RulePlacement {
  return { target, intent, worldEntityId: null, excludeReason: null, metaRank: null, ...extra };
}

function placeByRules(
  normalized: string,
  tier: SeoVolumeTier | null,
  ctx: SeoDistributeContext,
): RulePlacement {
  const { lexicon } = ctx;
  const words = seoWords(normalized);
  const authorWords = seoWords(ctx.author);
  const allTitles = [ctx.title, ...(ctx.altTitles ?? [])].map(seoWords);
  // Название, по которому запрос найден (основное или альтернативное), иначе основное. Из найденных -
  // самое длинное: основное «Гамлет» внутри альтернативного «Гамлет, принц датский» не должно
  // оставлять «принц датский» лишними словами. При равной длине - первое (основное).
  const matched = allTitles.filter((t) => indexOfSequence(words, t) !== -1);
  const titleWords = matched.reduce(
    (best, t) => (t.length > best.length ? t : best),
    matched[0] ?? allTitles[0],
  );
  const rest = without(without(words, titleWords), authorWords);

  if (hasMarker(rest, lexicon.piracy)) {
    return placement('excluded', 'offtopic', { excludeReason: SEO_EXCLUDE_PIRACY });
  }
  const characterMarker = hasMarker(rest, lexicon.character);
  const entityId = matchEntity(
    words,
    new Set([...allTitles.flat(), ...authorWords]),
    characterMarker,
    ctx.entities,
  );
  if (entityId !== null) {
    return placement('world_entity', 'character', { worldEntityId: entityId });
  }
  if (hasMarker(rest, lexicon.worldList)) return placement('world', 'character');
  if (hasMarker(rest, lexicon.summary)) return placement('summary', 'plot');
  if (hasMarker(rest, lexicon.analysis)) {
    return placement('analysis', hasMarker(rest, lexicon.quote) ? 'quote' : 'meaning');
  }
  const readOnline = hasMarker(rest, lexicon.readOnline);
  if (readOnline && !ctx.hasReader) {
    return placement('excluded', 'read', { excludeReason: SEO_EXCLUDE_NO_READER });
  }
  const question = hasMarker(rest, lexicon.question);
  if (question || tier === 'low') return placement('main_faq', question ? 'question' : 'find');

  const hasTitle = indexOfSequence(words, titleWords) !== -1;
  // «Название + автор»: после названия остаются только слова имени автора — целиком или часть
  // («обломов гончаров» у «Иван Гончаров»: фамилию набирают чаще полного имени).
  const afterTitle = without(words, titleWords);
  const onlyAuthor = afterTitle.length > 0 && afterTitle.every((w) => authorWords.includes(w));
  let metaRank: number | null = null;
  if (hasTitle && (afterTitle.length === 0 || onlyAuthor)) {
    metaRank = afterTitle.length === 0 ? META_RANK.title : META_RANK.titleAuthor;
  } else if (readOnline) metaRank = META_RANK.readOnline;
  else if (hasMarker(rest, lexicon.book)) metaRank = META_RANK.book;
  else if (hasMarker(rest, lexicon.about)) metaRank = META_RANK.about;
  else if (hasMarker(rest, lexicon.reviews)) metaRank = META_RANK.reviews;

  if (metaRank !== null) {
    return placement('main_meta', readOnline ? 'read' : 'find', { metaRank });
  }
  return placement('main_description', 'find');
}

function stripRank(p: RulePlacement): SeoPlacement {
  return {
    target: p.target,
    intent: p.intent,
    worldEntityId: p.worldEntityId,
    excludeReason: p.excludeReason,
  };
}

/** Раздел одного запроса без отбора пятёрки: правило 7 даёт `main_meta` (основа `intentForTarget`). */
export function placeSeoPhrase(
  normalized: string,
  tier: SeoVolumeTier | null,
  ctx: SeoDistributeContext,
): SeoPlacement {
  return stripRank(placeByRules(normalized, tier, ctx));
}

/** Намерение раздела, куда редактор положил запрос, если правила кода положили бы его иначе. */
const TARGET_INTENT: Record<Exclude<SeoTarget, 'excluded'>, SeoIntent> = {
  main_meta: 'find',
  main_description: 'find',
  main_faq: 'question',
  summary: 'plot',
  analysis: 'meaning',
  world: 'character',
  world_entity: 'character',
};

/**
 * Намерение запроса, положенного редактором в раздел `target` (ручное добавление, перенос,
 * возврат из исключённых): совпал раздел с правилами — намерение правил («цитаты» остаются
 * `quote`); не совпал — намерение раздела, а не прежнее (`offtopic` после возврата из пиратских
 * не остаётся). Исключённый запрос сохраняет намерение правил.
 */
export function intentForTarget(
  normalized: string,
  target: SeoTarget,
  ctx: SeoDistributeContext,
): SeoIntent {
  const byRules = placeSeoPhrase(normalized, null, ctx);
  if (target === 'excluded' || byRules.target === target) return byRules.intent;
  return TARGET_INTENT[target];
}

export interface SeoDistributeInput {
  normalized: string;
  volume: number | null;
  tier: SeoVolumeTier | null;
}

const TIER_ORDER: Record<SeoVolumeTier, number> = { high: 0, mid: 1, low: 2 };

/**
 * Порядок по частоте (`product.md` §5, п.4): измеренная частота по убыванию, затем группа
 * high → mid → low, затем строки без оценки. Одно правило на пятёрку `main_meta` и на порядок
 * раздела на вкладке: верх раздела и мета не расходятся.
 */
export function compareSeoVolume(
  a: Pick<SeoDistributeInput, 'volume' | 'tier'>,
  b: Pick<SeoDistributeInput, 'volume' | 'tier'>,
): number {
  return (
    (b.volume ?? -1) - (a.volume ?? -1) ||
    (a.tier === null ? 3 : TIER_ORDER[a.tier]) - (b.tier === null ? 3 : TIER_ORDER[b.tier])
  );
}

/**
 * Раскладка строк ядра без `editorLocked` (п.5): правила по каждой строке и пятёрка `main_meta`
 * среди кандидатов правила 7 — `compareSeoVolume`, затем порядок шаблонов (п.4). Закреплённые
 * строки `main_meta` (`lockedMeta`) занимают места пятёрки: в разделе не больше
 * `SEO_META_LIMIT` строк, пока редактор сам не добавит сверх. Результат — в порядке входа.
 */
export function distributeSeoCore(
  rows: readonly SeoDistributeInput[],
  ctx: SeoDistributeContext,
  lockedMeta = 0,
): SeoPlacement[] {
  const placed = rows.map((row) => placeByRules(row.normalized, row.tier, ctx));
  const candidates = placed
    .map((p, index) => ({ p, row: rows[index] }))
    .filter(({ p }) => p.metaRank !== null)
    .sort(
      (a, b) =>
        compareSeoVolume(a.row, b.row) ||
        (a.p.metaRank ?? 0) - (b.p.metaRank ?? 0) ||
        a.row.normalized.localeCompare(b.row.normalized),
    );
  const free = Math.max(0, SEO_META_LIMIT - lockedMeta);
  for (const { p } of candidates.slice(free)) p.target = 'main_description';
  return placed.map(stripRank);
}
