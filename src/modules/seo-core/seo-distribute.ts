import type { SeoIntent, SeoTarget, SeoVolumeTier } from '@prisma/client';
import type { SeoLexicon } from './lexicon';
import type { SeoGscHint } from './seo-gsc';
import { isShortSeoWord, isSignificantSeoWord, seoWords } from './seo-normalize';

/**
 * Распределение запроса по разделам правилами кода (F09-1, `product.md` §4; решения арбитра
 * `F09 | F09-1` п.3, п.4, п.7, п.8, п.9). Без модели и без базы: чистые функции.
 *
 * Порядок — первое совпадение решает:
 * 1. пиратский маркер → `excluded` (`piracy`); слово, склеенное из кириллицы и латиницы
 *    («греяpreface», «opиентироваться»), → `excluded` (`offtopic`, правило `mixedScript`, `F09-9`, выгрузка
 *    владельца 13.12.2026); чужое произведение или нецелевой — по ответу модели
 *    (`F09-3`, `SeoModelVerdict.excludeReason`);
 * 2. имя сущности мира + маркер характеристики, или имя, которого нет в словах названия
 *    («Штольц», но не «Обломов» у романа «Обломов», п.7) → `world_entity`; сущность скрыта
 *    (`isVisible = false`) → `world` с пометкой «нет страницы» (решение `F09 | F09-3` Q5);
 * 3. «герои / персонажи» → `world`; разбор героя («<герой> character analysis») без его сущности —
 *    тоже `world`, с «нет страницы», если герой назван (`F09-9`, калибровка);
 * 4. пересказ → `summary`;
 * 5. разбор и цитаты → `analysis`;
 *    — «читать онлайн» без читалки → `excluded` (`no_reader`, п.8): после 2–5, чтобы
 *      «читать краткое содержание» осталось пересказом;
 * 6. вопрос, или измеренная группа частоты `low` (только при `tier = low` и `volume`, п.3; оценка
 *    модели — нет, решение `F09 | F09-3 живая проверка`) → `main_faq`; название
 *    и «название + автор» по `low` сюда не идут (решение `F09 | F09-3 круг 1` R1);
 * 7. ровно шесть видов — название, «название + автор», «читать онлайн», «книга», «о чём»,
 *    «отзывы» — кандидаты в `main_meta`, маркеры четырёх последних — только вместе с основным или
 *    альтернативным названием (решение `F09 | F09-3` Q4); пятёрку выбирает `distributeSeoCore`
 *    (п.4), остальные кандидаты — `main_description`;
 * 8. не попавшее ни под одно правило (в том числе «название + другое слово») → `main_description`,
 *    вопрос с вопросительного слова («what book …») → `main_faq` (`F09-9`, калибровка)
 *    (`product.md` §4 правило 8, решение арбитра п.9); с ответом модели (`F09-3`) — раздел модели,
 *    кроме `main_meta` (решение `F09 | F09-3 круг 2` R3).
 *
 * Маркеры ищутся в словах фразы **без** слов названия и автора: «The Book Thief summary» —
 * пересказ, а не «книга». Имена сущностей — по всей фразе.
 */

export const SEO_META_LIMIT = 5;

/**
 * Причины исключения: две ставят правила кода, две — модель по правилу 1 (`F09-3`: чужое
 * произведение, нецелевой), последнюю — редактор, если не назвал свою.
 */
export const SEO_EXCLUDE_PIRACY = 'piracy';
export const SEO_EXCLUDE_NO_READER = 'no_reader';
export const SEO_EXCLUDE_FOREIGN_WORK = 'foreign_work';
export const SEO_EXCLUDE_OFFTOPIC = 'offtopic';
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
  /** Видимые сущности мира (`isVisible = true`): правило 2 привязывает только к ним. */
  entities: readonly SeoEntityForms[];
  /** Скрытые сущности (`isVisible = false`): правило 2 даёт `world` с «нет страницы» (Q5). */
  hiddenEntities?: readonly SeoEntityForms[];
}

/** Место запроса без намерения: так его задаёт правка редактора (намерение выводит раздел). */
export interface SeoPlace {
  target: SeoTarget;
  worldEntityId: string | null;
  excludeReason: string | null;
  /** Запрос про героя без публичной страницы (`F09-3`, Q5). */
  noPage: boolean;
}

/** Место запроса, решённое правилами или моделью: с намерением. */
export interface SeoPlacement extends SeoPlace {
  intent: SeoIntent;
}

/**
 * Какое правило решило место (`F09-3`, решение `F09 | F09-3` Q3): `fallback` — правило 8, такие строки
 * размещает ответ модели; `model` — исключение или раздел из ответа модели; `gsc` — раздел-подсказка
 * GSC у строки правила 8, которой модель раздела не дала (решение `F09 | F09-4` Q5).
 */
export type SeoRule =
  | 'piracy'
  | 'mixedScript'
  | 'entity'
  | 'world'
  | 'summary'
  | 'analysis'
  | 'noReader'
  | 'faq'
  | 'meta'
  | 'fallback'
  | 'model'
  | 'gsc';

/**
 * Ответ модели о строке (стадия `seo_core_classify`, `F09-3`). `excludeReason` — правило 1 модели
 * (чужое произведение, нецелевой): перекрывает правила 2–7, но не пиратский маркер. Раздел — только
 * для строк правила 8; `main_meta` модель не называет: пятёрку даёт только правило 7 (решение
 * `F09 | F09-3 круг 2` R3, тип раздела её не допускает). Сущность и раздел уже проверены вызывающим:
 * неизвестный раздел или битый ключ — `target: null` (место по правилам или подсказке GSC,
 * намерение модели сохраняется; ревью F09-4 круг 5).
 */
export interface SeoModelVerdict {
  excludeReason: string | null;
  target: Exclude<SeoTarget, 'excluded' | 'main_meta'> | null;
  intent: SeoIntent | null;
  worldEntityId: string | null;
  noPage: boolean;
  /**
   * Модель назвала строку героем без ключа (`entity ""`, `F09-9` п.5): строка правила 2 с этим ответом
   * уходит в `World` «нет страницы», если в ней есть слова сверх формы имени (решение `F09 | F09-9` Q2б).
   * Нет поля — ответ записан до `F09-9`, признака нет.
   */
  heroWithoutKey?: boolean;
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
  rule: SeoRule;
  /**
   * Только у правила 2: в строке нет слов, кроме названия, автора, формы имени сущности и маркеров
   * характеристики — голое имя героя ответом модели со страницы не уводится (`F09 | F09-9` Q2б).
   */
  nameOnly?: boolean;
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

/** Маркеры пересказа без уступающих (`summaryYielding`): их «summary» главнее разбора, как прежде. */
const strongSummary = (lexicon: SeoLexicon): string[] =>
  lexicon.summary.filter((m) => !lexicon.summaryYielding.includes(m));

/**
 * Пересказ по словам `rest`: сильный маркер — всегда; уступающий («overview») — только без маркера
 * разбора, разбора героя, вопроса и героя и без значимого слова сверх названия, автора, маркеров
 * уступающих и «книга» (решения арбитра `F09 | F09-9 п.7a` 26.12.2026, круги 1-2): иначе строка идёт
 * дальше по правилам, как без маркера («lord henry overview» — правило 8 и модель).
 */
function isSummary(
  rest: readonly string[],
  knownWords: ReadonlySet<string>,
  characterMarker: boolean,
  lexicon: SeoLexicon,
): boolean {
  if (hasMarker(rest, strongSummary(lexicon))) return true;
  const yielding = markerPositions(rest, lexicon.summaryYielding);
  if (yielding.size === 0 || characterMarker) return false;
  if (
    hasMarker(rest, lexicon.analysis) ||
    hasMarker(rest, lexicon.characterStudy) ||
    hasMarker(rest, lexicon.question)
  ) {
    return false;
  }
  const functionWords = functionWordsOf(lexicon);
  return rest.every(
    (word, i) =>
      yielding.has(i) ||
      knownWords.has(word) ||
      !isSignificantSeoWord(word, functionWords) ||
      hasMarker([word], lexicon.book),
  );
}

/** Слова фразы без первого вхождения последовательности `remove`. */
/**
 * Название, по которому запрос найден (основное или альтернативное); не найдено — `null`. Из
 * найденных — самое длинное: основное «Гамлет» внутри альтернативного «Гамлет, принц датский» не
 * должно оставлять «принц датский» лишними словами. При равной длине — первое (основное). Одно
 * правило на раскладку (`placeByRules`) и покрытие (`restIndices`, решение `F09 | F09-5 круг 6`).
 */
function matchedTitleWords(
  words: readonly string[],
  allTitles: readonly (readonly string[])[],
): readonly string[] | null {
  const matched = allTitles.filter((t) => indexOfSequence(words, t) !== -1);
  if (matched.length === 0) return null;
  return matched.reduce((best, t) => (t.length > best.length ? t : best), matched[0]);
}

function without(words: readonly string[], remove: readonly string[]): string[] {
  const at = indexOfSequence(words, remove);
  if (at === -1) return [...words];
  return [...words.slice(0, at), ...words.slice(at + remove.length)];
}

/**
 * Правило 2: сущность с самой длинной формой, засчитанной по п.7. Форма из одних слов названия
 * или автора («Fyodor» у Достоевского) без маркера характеристики не засчитывается. Вместе с id —
 * слова найденной формы (для `nameOnly`).
 */
function matchEntity(
  words: readonly string[],
  knownWords: ReadonlySet<string>,
  characterMarker: boolean,
  entities: readonly SeoEntityForms[],
): { id: string; formWords: readonly string[] } | null {
  let best: { id: string; length: number; formWords: readonly string[] } | null = null;
  for (const entity of entities) {
    for (const form of entity.forms) {
      const formWords = seoWords(form);
      if (indexOfSequence(words, formWords) === -1) continue;
      const counts = characterMarker || formWords.some((word) => !knownWords.has(word));
      if (counts && (best === null || formWords.length > best.length)) {
        best = { id: entity.id, length: formWords.length, formWords };
      }
    }
  }
  return best;
}

const FUNCTION_WORDS = new WeakMap<SeoLexicon, ReadonlySet<string>>();

/** Маркеры запроса о герое: «характеристика», «кто такой» и разбор героя («character study»). */
const heroMarkers = (lexicon: SeoLexicon): readonly string[] => [
  ...lexicon.character,
  ...lexicon.characterStudy,
];

/** Служебные слова словаря одним множеством на словарь. */
function functionWordsOf(lexicon: SeoLexicon): ReadonlySet<string> {
  let set = FUNCTION_WORDS.get(lexicon);
  if (!set) {
    set = new Set(lexicon.functionWords);
    FUNCTION_WORDS.set(lexicon, set);
  }
  return set;
}

/**
 * Слов сверх имени нет: после формы имени (все её вхождения) остались только маркеры
 * характеристики, слова названия и автора (и по отдельности: «курц конрад») и служебные слова
 * словаря и короткие слова из букв — предлоги и союзы вне словаря («курц в сердце тьмы»).
 * Число («курц 18») — сверх имени.
 */
function isNameOnly(
  words: readonly string[],
  formWords: readonly string[],
  knownWords: ReadonlySet<string>,
  lexicon: SeoLexicon,
): boolean {
  let left = [...words];
  for (let next = without(left, formWords); next.length < left.length; ) {
    left = next;
    next = without(left, formWords);
  }
  const markers = markerPositions(left, heroMarkers(lexicon));
  const functionWords = functionWordsOf(lexicon);
  return left.every(
    (word, i) =>
      markers.has(i) || knownWords.has(word) || functionWords.has(word) || isShortSeoWord(word),
  );
}

/** Названия и автор версии и словарь языка — вход правила 2 (`SeoDistributeContext`). */
export type SeoNameOnlyContext = Pick<
  SeoDistributeContext,
  'lexicon' | 'title' | 'altTitles' | 'author'
>;

/** Разбор фразы для правила 2: слова, остаток без названия и автора, их слова, маркер героя. */
function phraseParts(normalized: string, ctx: SeoNameOnlyContext) {
  const words = seoWords(normalized);
  const authorWords = seoWords(ctx.author);
  const allTitles = [ctx.title, ...(ctx.altTitles ?? [])].map(seoWords);
  const titleWords = matchedTitleWords(words, allTitles) ?? allTitles[0];
  const rest = without(without(words, titleWords), authorWords);
  const characterMarker = hasMarker(rest, heroMarkers(ctx.lexicon));
  const knownWords: ReadonlySet<string> = new Set([...allTitles.flat(), ...authorWords]);
  return { words, titleWords, authorWords, rest, characterMarker, knownWords };
}

/**
 * Чья «голая» строка — сверка правила 2 раскладки: сущность выбирает `matchEntity` (самая длинная
 * форма, при равной — первая по списку), слова сверх формы — `isNameOnly` (`F09-9` п.10, решения
 * `F09 | F09-9` круг 1 и круг 3, F1). Формы не засчитаны или есть слова сверх имени — `null`.
 */
export function seoNameOnlyOwner(
  normalized: string,
  entities: readonly SeoEntityForms[],
  ctx: SeoNameOnlyContext,
): string | null {
  const { words, characterMarker, knownWords } = phraseParts(normalized, ctx);
  const match = matchEntity(words, knownWords, characterMarker, entities);
  return match !== null && isNameOnly(words, match.formWords, knownWords, ctx.lexicon)
    ? match.id
    : null;
}

/**
 * Ключ о цитатах, высказываниях или афоризмах — маркер `quoteLike` в словах вне названий и автора:
 * шаг 3 анализа отдаёт такой главный шагу цитат (решения арбитра `F09 | F09-9 п.7a` 26.12.2026,
 * круги 3-4). Раскладка намерение `quote` по нему не ставит.
 */
export function isQuoteSeoPhrase(normalized: string, ctx: SeoNameOnlyContext): boolean {
  return hasMarker(phraseParts(normalized, ctx).rest, ctx.lexicon.quoteLike);
}

/**
 * «<герой> character analysis» без формы имени сущности (`F09-9`, калибровка по выгрузке): маркер
 * разбора героя (`characterStudy`) ведёт строку в `World`, а не в `Analysis` по слову «analysis»
 * внутри него. Правило — `fallback`: страницу героя и «нет страницы» называет модель, её `world` и
 * `world_entity` главнее (`placeWithModel`). Без модели `noPage` — если названо ещё что-то, кроме
 * книги и служебных слов. Рядом маркер темы или пересказа — не наш случай: `null`.
 */
function characterStudy(
  rest: readonly string[],
  knownWords: ReadonlySet<string>,
  lexicon: SeoLexicon,
): RulePlacement | null {
  const study = markerPositions(rest, lexicon.characterStudy);
  if (study.size === 0) return null;
  const left = rest.filter((_, i) => !study.has(i));
  if (hasMarker(left, lexicon.analysis) || hasMarker(left, strongSummary(lexicon))) return null;
  const functionWords = functionWordsOf(lexicon);
  const hasHero = left.some(
    (word, i) =>
      isSignificantSeoWord(word, functionWords) &&
      !knownWords.has(word) &&
      !(i === 0 && startsWithAny(left, lexicon.questionStart)) &&
      !hasMarker([word], lexicon.book) &&
      !hasMarker([word], lexicon.character),
  );
  return placement('world', 'character', 'fallback', { noPage: hasHero });
}

const startsWithAny = (words: readonly string[], markers: readonly string[]): boolean =>
  markers.some((marker) => {
    const needle = seoWords(marker);
    return indexOfSequence(words.slice(0, needle.length), needle) === 0;
  });

/** «what is (the book) <название> about»: кроме вопросительного слова, «about», «книги» и служебных — ничего. */
function isAboutOnly(rest: readonly string[], lexicon: SeoLexicon): boolean {
  if (!hasMarker(rest, lexicon.about)) return false;
  const about = markerPositions(rest, lexicon.about);
  const book = markerPositions(rest, lexicon.book);
  const functionWords = functionWordsOf(lexicon);
  return rest.every(
    (word, i) =>
      about.has(i) ||
      book.has(i) ||
      !isSignificantSeoWord(word, functionWords) ||
      (i === 0 && startsWithAny(rest, lexicon.questionStart)),
  );
}

/**
 * Вопрос правила 8 (`F09-9`, калибровка): фраза после названия и автора начинается с вопросительного
 * слова. Неполное название с него же («что делать» у «Что делать? Из рассказов…») — не вопрос; общее
 * с названием слово маркера вопросу не мешает («o que é» у «O Retrato…»). «what is <название> about»
 * и «где читать онлайн» остаются правилу 7.
 */
function isOpenQuestion(
  rest: readonly string[],
  knownWords: ReadonlySet<string>,
  hasTitle: boolean,
  lexicon: SeoLexicon,
): boolean {
  const starts = lexicon.questionStart.filter(
    (marker) =>
      startsWithAny(rest, [marker]) &&
      (hasTitle || !seoWords(marker).every((word) => knownWords.has(word))),
  );
  if (starts.length === 0) return false;
  if (hasTitle && isAboutOnly(rest, lexicon)) return false;
  return !(hasMarker(rest, lexicon.readOnline) && startsWithAny(rest, lexicon.whereStart));
}

function placement(
  target: SeoTarget,
  intent: SeoIntent,
  rule: SeoRule,
  extra: Partial<RulePlacement> = {},
): RulePlacement {
  return {
    target,
    intent,
    worldEntityId: null,
    excludeReason: null,
    noPage: false,
    metaRank: null,
    rule,
    ...extra,
  };
}

/**
 * Исключения правил кода, которые ответ модели не перекрывает (`placeWithModel`); такие строки не уходят
 * в модель (`rowOf` хода сборки) — один список на обе стороны.
 */
export const SEO_FINAL_RULES: ReadonlySet<SeoRule> = new Set<SeoRule>(['piracy', 'mixedScript']);

/** Слово с буквами кириллицы и латиницы сразу: склейка или подмена букв, а не запрос читателя. */
const isMixedScriptWord = (word: string): boolean =>
  /\p{Script=Cyrillic}/u.test(word) && /\p{Script=Latin}/u.test(word);

/**
 * Слово названия, автора или формы имени сущности (видимой или скрытой): так книга названа у нас,
 * и склейкой оно не считается — иначе ядро книги с таким названием ушло бы в `excluded` целиком.
 */
const isNamedWord = (
  word: string,
  knownWords: ReadonlySet<string>,
  ctx: SeoDistributeContext,
): boolean =>
  knownWords.has(word) ||
  [...ctx.entities, ...(ctx.hiddenEntities ?? [])].some((e) =>
    e.forms.some((form) => seoWords(form).includes(word)),
  );

/**
 * `measured` — группа частоты из измеренной частоты (`volume`), а не оценка модели: только такая
 * `low` переводит строку в FAQ по правилу 6 (решение `F09 | F09-3 живая проверка`).
 */
function placeByRules(
  normalized: string,
  tier: SeoVolumeTier | null,
  ctx: SeoDistributeContext,
  measured = false,
): RulePlacement {
  const { lexicon } = ctx;
  const { words, titleWords, authorWords, rest, characterMarker, knownWords } = phraseParts(
    normalized,
    ctx,
  );

  if (hasMarker(rest, lexicon.piracy)) {
    return placement('excluded', 'offtopic', 'piracy', { excludeReason: SEO_EXCLUDE_PIRACY });
  }
  if (words.some((word) => isMixedScriptWord(word) && !isNamedWord(word, knownWords, ctx))) {
    return placement('excluded', 'offtopic', 'mixedScript', {
      excludeReason: SEO_EXCLUDE_OFFTOPIC,
    });
  }
  const entity = matchEntity(words, knownWords, characterMarker, ctx.entities);
  if (entity !== null) {
    return placement('world_entity', 'character', 'entity', {
      worldEntityId: entity.id,
      nameOnly: isNameOnly(words, entity.formWords, knownWords, lexicon),
    });
  }
  // Скрытая сущность — героя на сайте нет: раздел `World` с пометкой «нет страницы» (Q5).
  if (matchEntity(words, knownWords, characterMarker, ctx.hiddenEntities ?? []) !== null) {
    return placement('world', 'character', 'entity', { noPage: true });
  }
  if (hasMarker(rest, lexicon.worldList)) return placement('world', 'character', 'world');
  const study = characterStudy(rest, knownWords, lexicon);
  if (study !== null) return study;
  if (isSummary(rest, knownWords, characterMarker, lexicon)) {
    return placement('summary', 'plot', 'summary');
  }
  if (hasMarker(rest, lexicon.analysis)) {
    return placement('analysis', hasMarker(rest, lexicon.quote) ? 'quote' : 'meaning', 'analysis');
  }
  const readOnline = hasMarker(rest, lexicon.readOnline);
  if (readOnline && !ctx.hasReader) {
    return placement('excluded', 'read', 'noReader', { excludeReason: SEO_EXCLUDE_NO_READER });
  }
  const hasTitle = indexOfSequence(words, titleWords) !== -1;
  // «Название + автор»: после названия остаются только слова имени автора — целиком или часть
  // («обломов гончаров» у «Иван Гончаров»: фамилию набирают чаще полного имени).
  const afterTitle = without(words, titleWords);
  const onlyAuthor = afterTitle.length > 0 && afterTitle.every((w) => authorWords.includes(w));
  const titleOnly = hasTitle && (afterTitle.length === 0 || onlyAuthor);
  const question = hasMarker(rest, lexicon.question);
  // Группа `low` — правило 6, кроме названия и «название + автор» (решение `F09 | F09-3 круг 1` R1),
  // и только измеренная (решение `F09 | F09-3 живая проверка`): оценка модели у малоизвестной книги
  // ставит low почти всему хвосту и уводила бы в FAQ строки, которым модель назвала раздел.
  if (question || (measured && tier === 'low' && !titleOnly)) {
    return placement('main_faq', question ? 'question' : 'find', 'faq');
  }

  // Вопрос со словом «книга» или «отзывы» («what book influences dorian gray») — не мета и не описание:
  // раздел называет модель, без неё — FAQ (`F09-9`, калибровка).
  if (!titleOnly && isOpenQuestion(rest, knownWords, hasTitle, lexicon)) {
    return placement('main_faq', 'question', 'fallback');
  }

  // Маркеры правила 7 — только вместе с названием (Q4): «читать онлайн» без названия — не мета
  // этой книги, а правило 8; намерение `read` у такой фразы остаётся (оно про запрос, а не раздел).
  let metaRank: number | null = null;
  if (titleOnly) {
    metaRank = afterTitle.length === 0 ? META_RANK.title : META_RANK.titleAuthor;
  } else if (hasTitle && readOnline) metaRank = META_RANK.readOnline;
  else if (hasTitle && hasMarker(rest, lexicon.book)) metaRank = META_RANK.book;
  else if (hasTitle && hasMarker(rest, lexicon.about)) metaRank = META_RANK.about;
  else if (hasTitle && hasMarker(rest, lexicon.reviews)) metaRank = META_RANK.reviews;

  if (metaRank !== null) {
    return placement('main_meta', readOnline ? 'read' : 'find', 'meta', { metaRank });
  }
  return placement('main_description', readOnline ? 'read' : 'find', 'fallback');
}

function stripRank(p: RulePlacement): SeoPlacement {
  return {
    target: p.target,
    intent: p.intent,
    worldEntityId: p.worldEntityId,
    excludeReason: p.excludeReason,
    noPage: p.noPage,
  };
}

/** Раздел одного запроса без отбора пятёрки: правило 7 даёт `main_meta` (основа `intentForTarget`). */
export function placeSeoPhrase(
  normalized: string,
  tier: SeoVolumeTier | null,
  ctx: SeoDistributeContext,
  measured = false,
): SeoPlacement {
  return stripRank(placeByRules(normalized, tier, ctx, measured));
}

/**
 * Правило, которое решило место фразы без модели: `fallback` — строка идёт к модели за разделом (Q3).
 * `measured` — у строки измеренная частота (`volume !== null`, решение `F09 | F09-4` Q12).
 */
export function seoRuleOf(
  normalized: string,
  tier: SeoVolumeTier | null,
  ctx: SeoDistributeContext,
  measured = false,
): SeoRule {
  return placeByRules(normalized, tier, ctx, measured).rule;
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
  /** Ответ модели о строке (`F09-3`); нет — только правила кода. */
  model?: SeoModelVerdict | null;
  /** Раздел-подсказка GSC (`F09-4`): только для строки правила 8 без раздела модели (Q5). */
  gscHint?: SeoGscHint | null;
}

/**
 * Место строки с ответом модели (Q3): пиратский маркер и склейка алфавитов главнее модели; исключение модели (правило 1)
 * перекрывает правила 2–7; раздел модели — только у строки правила 8, `main_meta` среди них нет (R3):
 * строка правила 8 не бывает title/H1 книги (Q4, §4 п.8). Строка правила 8 без раздела модели берёт
 * раздел-подсказку GSC (решение `F09 | F09-4` Q5), намерение модели при этом сохраняется; правила
 * 2–7 и исключения подсказка не перекрывает.
 */
function placeWithModel(row: SeoDistributeInput, ctx: SeoDistributeContext): RulePlacement {
  const byRules = placeByRules(row.normalized, row.tier, ctx, row.volume !== null);
  const model = row.model;
  if (SEO_FINAL_RULES.has(byRules.rule)) return byRules;
  if (model && model.excludeReason !== null) {
    return placement('excluded', 'offtopic', 'model', { excludeReason: model.excludeReason });
  }
  // Модель знает героя строки, но страницы у него нет («невеста курца» при форме «курц» у Курца):
  // ответ модели главнее правила 2, если в строке есть слова сверх имени (`F09 | F09-9` Q2б).
  if (byRules.rule === 'entity' && byRules.nameOnly === false && model?.heroWithoutKey === true) {
    return placement('world', model.intent ?? 'character', 'model', { noPage: true });
  }
  if (byRules.rule !== 'fallback') return byRules;
  // Разделы, куда строку правила 8 не уводят ни модель, ни подсказка GSC (`F09-9`, калибровка):
  // вопрос — в описание, разбор героя — никуда, кроме мира.
  const isAllowed = (target: SeoTarget): boolean =>
    byRules.target === 'main_faq'
      ? target !== 'main_description'
      : byRules.target !== 'world' || target === 'world' || target === 'world_entity';
  if (!model || model.target === null || !isAllowed(model.target)) {
    const hint = row.gscHint && isAllowed(row.gscHint.target) ? row.gscHint : null;
    // Раздела модели нет — место по правилам (или подсказке GSC), намерение модели сохраняется
    // (ревью круг 5: после `target: null` у неизвестного раздела оно терялось).
    if (!hint || hint.target === byRules.target) {
      return model?.intent ? { ...byRules, intent: model.intent } : byRules;
    }
    return placement(hint.target, model?.intent ?? TARGET_INTENT[hint.target], 'gsc', {
      worldEntityId: hint.target === 'world_entity' ? hint.worldEntityId : null,
    });
  }
  const intent = model.intent ?? TARGET_INTENT[model.target];
  return placement(model.target, intent, 'model', {
    worldEntityId: model.target === 'world_entity' ? model.worldEntityId : null,
    noPage: model.target === 'world' && model.noPage,
  });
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
  const placed = rows.map((row) => placeWithModel(row, ctx));
  const candidates = placed
    .map((place, index) => ({ place, row: rows[index] }))
    .filter(({ place }) => place.metaRank !== null)
    .sort(
      (a, b) =>
        compareSeoVolume(a.row, b.row) ||
        (a.place.metaRank ?? 0) - (b.place.metaRank ?? 0) ||
        a.row.normalized.localeCompare(b.row.normalized),
    );
  const free = Math.max(0, SEO_META_LIMIT - lockedMeta);
  for (const { place } of candidates.slice(free)) place.target = 'main_description';
  return placed.map(stripRank);
}

/**
 * Позиции слов фразы, покрытые маркерами словаря (`markers`, правила `product.md` §4): для покрытия
 * (`seo-coverage.ts`) слова маркера вопроса («чем все кончилось», «how does … end») не обязательны
 * для «найден» (решение `F09 | F09-5 круг 3` E).
 */
export function markerPositions(words: readonly string[], markers: readonly string[]): Set<number> {
  const covered = new Set<number>();
  for (const marker of markers) {
    const needle = seoWords(marker);
    const at = indexOfSequence(words, needle);
    if (at !== -1) for (let i = at; i < at + needle.length; i++) covered.add(i);
  }
  return covered;
}

/**
 * Порядок строк раздела — один на вкладку «SEO», промпт и отметку «главный» (решение
 * `F09 | F09-5 круг 3` E): частота (`compareSeoVolume`), фраза, id. Только в коде: порядок фраз
 * в базе зависит от collation и с `localeCompare` может расходиться.
 */
export function compareSeoRank(
  a: Pick<SeoDistributeInput, 'volume' | 'tier'> & { phrase: string; id?: string },
  b: Pick<SeoDistributeInput, 'volume' | 'tier'> & { phrase: string; id?: string },
): number {
  return (
    compareSeoVolume(a, b) ||
    a.phrase.localeCompare(b.phrase, 'en') ||
    ((a.id ?? '') < (b.id ?? '') ? -1 : (a.id ?? '') > (b.id ?? '') ? 1 : 0)
  );
}

/**
 * Номера слов фразы, которые остаются после вырезания названия и затем автора — `rest` правил
 * раскладки (`placeByRules`) в позициях исходной фразы. Покрытие ищет маркеры только в них: слово
 * названия или автора маркером не считается (решение `F09 | F09-5 круг 6`).
 */
export function restIndices(
  words: readonly string[],
  book: { title: string; altTitles?: readonly string[]; author: string },
): number[] {
  const allTitles = [book.title, ...(book.altTitles ?? [])].map(seoWords);
  let indices = words.map((_, i) => i);
  const cut = (remove: readonly string[] | null) => {
    if (!remove) return;
    const at = indexOfSequence(
      indices.map((i) => words[i]),
      remove,
    );
    if (at !== -1) indices = [...indices.slice(0, at), ...indices.slice(at + remove.length)];
  };
  cut(matchedTitleWords(words, allTitles) ?? allTitles[0]);
  cut(seoWords(book.author));
  return indices;
}
