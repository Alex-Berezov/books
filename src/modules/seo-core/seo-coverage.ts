import type { Language } from '@prisma/client';
import { isRecord } from '../../shared/prisma/json-record.util';
import { SEO_LEXICONS } from './lexicon';
import {
  isSignificantSeoWord,
  normalizeSeoPhrase,
  seoWords,
  type SeoBookNames,
} from './seo-normalize';
import { markerPositions, restIndices } from './seo-distribute';
import { seoStem } from './seo-stem';

/** Дословный запрос больше стольких раз на странице — переспам (`product.md` §6, §7). */
export const SEO_EXACT_REPEAT_LIMIT = 2;
/** Доля слов ключей в тексте страницы выше этой — переспам (`product.md` §7). */
export const SEO_DENSITY_LIMIT = 0.03;

/** Ключ для покрытия: фраза и главный ли он. */
export interface SeoCoverageInput {
  id: string;
  phrase: string;
  primary: boolean;
}

/** Покрытие одного ключа: найден ли в тексте раздела и сколько раз дословно (максимум на странице). */
export interface SeoKeywordCoverage {
  id: string;
  phrase: string;
  primary: boolean;
  found: boolean;
  exact: number;
}

/** Предупреждения покрытия (`product.md` §7): не блокируют «прочитано». */
export type SeoCoverageWarning =
  | { kind: 'overuse'; phrase: string; exact: number }
  | { kind: 'density'; page: number; share: number }
  | { kind: 'primary_missing'; phrase: string };

/** Сводка покрытия раздела: для `data` хода и для `SeoKeyword.usage`. */
export interface SeoCoverage {
  primaryUsed: number;
  primaryTotal: number;
  keywords: SeoKeywordCoverage[];
  warnings: SeoCoverageWarning[];
}

/**
 * Короче скольких букв основа сравнивается только целиком (решение `F09 | F09-5 круг 1` S1):
 * «облом» (5) находит «обломов», а «book» (4) не находит «booking».
 */
export const SEO_STEM_PREFIX_MIN = 5;

/**
 * Основы совпадают: равны или одна — начало другой не короче `SEO_STEM_PREFIX_MIN` букв. Snowball
 * не сводит склонение имён («Обломов» → «облом», «Обломова» → «обломов»), а имя героя в ключах —
 * частый случай.
 */
function sameStem(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= SEO_STEM_PREFIX_MIN && long.startsWith(short);
}

/**
 * Конец предложения: точка, вопрос, восклицание, многоточие (и закрывающие кавычки или скобки за
 * ними) или перевод строки.
 */
const SENTENCE_END = /[.!?…;]+["»”')\]]*(?=\s|$)|\n+/u;

/**
 * Элизия в начале слова (`l'étranger`, `d'Artagnan`, `qu'il`): Snowball не снимает её, и основа
 * «l'étrang» не совпала бы с «étrang». Для основы приставка отбрасывается; дословный счёт её
 * сохраняет.
 */
const ELISION = /^(?:[a-z]|qu)'(?=\p{L})/u;

const stemOf = (word: string, language: Language): string =>
  seoStem(word.replace(ELISION, ''), language);

/**
 * Значимые слова ключа: служебные слова языка и слова короче трёх букв не требуются (тот же
 * признак, что у сборки ядра). Слова совпавших маркеров словаря - вопроса, пересказа, жанра разбора
 * и цитат («чем все кончилось», «краткое содержание», «анализ», «quotes») - тоже: это намерение
 * поиска, а не слова текста (решения `F09 | F09-5 круг 3` E, `живая проверка`, `круг 6 PM`). Слова
 * темы («символы», «themes») нужны. Слово названия или автора (`book`) маркером не считается
 * (служебные и короткие слова в нём - по общему признаку): «the plot against america» требует «plot»
 * (`круг 6`). Ключ только из таких
 * слов требует их все.
 */
function significantWords(
  normalized: string,
  language: Language,
  book: SeoBookNames | null,
): string[] {
  const words = seoWords(normalized);
  const lexicon = SEO_LEXICONS[language];
  const functionWords = new Set(lexicon.functionWords);
  // Маркеры ищутся в словах вне названия и автора — в `rest` раскладки (`restIndices`).
  const rest = book ? restIndices(words, book) : words.map((_, i) => i);
  // Форма вопроса («в чем», `questionIntent`) снимается как `question` (решения арбитра 26.12.2026, круг 3).
  const intent = new Set(
    [
      ...markerPositions(
        rest.map((i) => words[i]),
        [
          ...lexicon.question,
          ...lexicon.questionIntent,
          ...lexicon.summary,
          ...lexicon.analysisIntent,
          ...lexicon.quote,
        ],
      ),
    ].map((j) => rest[j]),
  );

  const significant = words.filter(
    (w, i) => isSignificantSeoWord(w, functionWords) && !intent.has(i),
  );
  return significant.length > 0 ? significant : words;
}

/** Начала вхождений фразы `phrase` (слова) в предложении `words` целыми словами. */
function exactStarts(words: readonly string[], phrase: readonly string[]): number[] {
  const starts: number[] = [];
  if (phrase.length === 0) return starts;
  for (let i = 0; i + phrase.length <= words.length; i++) {
    if (phrase.every((w, j) => words[i + j] === w)) {
      starts.push(i);
      i += phrase.length - 1;
    }
  }
  return starts;
}

/**
 * Покрытие раздела ключами (`product.md` §7, `tech.md` §6) — код без модели. `pages` — видимые
 * тексты публичных страниц раздела (`seo-pages.ts`): дословные повторы и доля слов ключей
 * считаются на каждой странице отдельно (решение `F09 | F09-5` Q10). Ключ найден, если все его
 * значимые основы стоят в одном предложении одной из первых `foundPages` страниц: словоформа
 * и порядок слов свободны, слова ключа в разных предложениях — не найден. Остальные страницы —
 * только переспам (у пересказа — разделы, решение `F09 | F09-5 круг 1` S5). Дословный повтор —
 * тоже внутри одного предложения: стык абзацев или заголовка с текстом повтором не считается.
 * Доля — слова страницы, покрытые дословными вхождениями хоть одного ключа, каждое слово один раз
 * (вложенные ключи не считают его дважды).
 */
export function seoCoverage(
  pages: readonly string[],
  language: Language,
  keywords: readonly SeoCoverageInput[],
  foundPages = pages.length,
  ownNames: ReadonlySet<string> = new Set(),
  book: SeoBookNames | null = null,
): SeoCoverage {
  const prepared = pages.map((page) =>
    page
      .split(SENTENCE_END)
      .map((s) => seoWords(normalizeSeoPhrase(s)))
      .filter((words) => words.length > 0)
      .map((words) => ({ words, stems: words.map((w) => stemOf(w, language)) })),
  );
  const phrases = keywords.map((k) => seoWords(normalizeSeoPhrase(k.phrase)));
  // Ключ, равный имени или форме сущности своей страницы (`ownNames`, нормализованные), вне лимита
  // повторов и доли (решение `F09 | F09-5 круг 3` D); «найден» и «главный» — как обычно.
  const limited = keywords.map((k) => !ownNames.has(normalizeSeoPhrase(k.phrase)));
  const result: SeoKeywordCoverage[] = keywords.map((k, i) => {
    const normalized = normalizeSeoPhrase(k.phrase);
    const stems = significantWords(normalized, language, book).map((w) => stemOf(w, language));
    const found =
      stems.length > 0 &&
      prepared
        .slice(0, foundPages)
        .some((sentences) =>
          sentences.some((s) => stems.every((stem) => s.stems.some((w) => sameStem(w, stem)))),
        );
    const exact = Math.max(
      0,
      ...prepared.map((sentences) =>
        sentences.reduce((sum, s) => sum + exactStarts(s.words, phrases[i]).length, 0),
      ),
    );
    return { id: k.id, phrase: k.phrase, primary: k.primary, found, exact };
  });
  const warnings: SeoCoverageWarning[] = [];
  for (const [i, k] of result.entries()) {
    if (limited[i] && k.exact > SEO_EXACT_REPEAT_LIMIT) {
      warnings.push({ kind: 'overuse', phrase: k.phrase, exact: k.exact });
    }
  }
  prepared.forEach((sentences, page) => {
    let total = 0;
    let covered = 0;
    for (const s of sentences) {
      const mark = new Array<boolean>(s.words.length).fill(false);
      for (const [i, phrase] of phrases.entries()) {
        if (!limited[i]) continue;
        for (const start of exactStarts(s.words, phrase))
          mark.fill(true, start, start + phrase.length);
      }
      total += s.words.length;
      covered += mark.filter(Boolean).length;
    }
    if (total === 0) return;
    const share = covered / total;
    if (share > SEO_DENSITY_LIMIT) {
      warnings.push({ kind: 'density', page, share: Math.round(share * 1000) / 1000 });
    }
  });
  for (const k of result) {
    if (k.primary && !k.found) warnings.push({ kind: 'primary_missing', phrase: k.phrase });
  }
  const primary = result.filter((k) => k.primary);
  return {
    primaryUsed: primary.filter((k) => k.found).length,
    primaryTotal: primary.length,
    keywords: result,
    warnings,
  };
}

const isWarning = (w: unknown): boolean => {
  if (!isRecord(w)) return false;
  switch (w.kind) {
    case 'overuse':
      return typeof w.phrase === 'string' && typeof w.exact === 'number';
    case 'density':
      return typeof w.page === 'number' && typeof w.share === 'number';
    case 'primary_missing':
      return typeof w.phrase === 'string';
    default:
      return false;
  }
};

/**
 * Сводка покрытия из данных хода (`data.seoCoverage`) — одна проверка формы на все ходы: пишет её
 * только код (`SeoUsageService.draftCoverage`); не той формы — `null`, следующая запись хода
 * поставит её заново.
 */
export function seoCoverageOf(v: unknown): SeoCoverage | null {
  if (!isRecord(v)) return null;
  const ok =
    typeof v.primaryUsed === 'number' &&
    typeof v.primaryTotal === 'number' &&
    Array.isArray(v.keywords) &&
    v.keywords.every(
      (k) =>
        isRecord(k) &&
        typeof k.id === 'string' &&
        typeof k.phrase === 'string' &&
        typeof k.primary === 'boolean' &&
        typeof k.found === 'boolean' &&
        typeof k.exact === 'number',
    ) &&
    Array.isArray(v.warnings) &&
    v.warnings.every(isWarning);
  return ok ? (v as unknown as SeoCoverage) : null;
}

/** Поле `seoCoverage` данных хода при чтении: не той формы — поля нет. */
export function seoCoverageField(v: unknown): { seoCoverage?: SeoCoverage } {
  const seoCoverage = seoCoverageOf(v);
  return seoCoverage ? { seoCoverage } : {};
}

/**
 * Данные хода с новой сводкой — одно правило на все ходы: сводка есть — ставится; ключей не стало
 * (`null`) — прежняя сводка снимается (решение `F09 | F09-5 круг 2` B: «нет поля — нет ключей»).
 * Менять нечего — `null`, запись не нужна.
 */
export function withSeoCoverage<T extends { seoCoverage?: SeoCoverage }>(
  data: T,
  coverage: SeoCoverage | null,
): T | null {
  if (coverage) return { ...data, seoCoverage: coverage };
  if (data.seoCoverage === undefined) return null;
  const rest = { ...data };
  delete rest.seoCoverage;
  return rest;
}

/**
 * То же для сводок по сущностям (ход мира): ключ с `null` снимается, без сводок — поля нет.
 */
export function withEntityCoverage<T extends { seoCoverage?: Record<string, SeoCoverage> }>(
  data: T,
  coverage: ReadonlyMap<string, SeoCoverage | null>,
): T | null {
  const next: Record<string, SeoCoverage> = { ...data.seoCoverage };
  let changed = false;
  for (const [key, c] of coverage) {
    if (c) {
      next[key] = c;
      changed = true;
    } else if (key in next) {
      delete next[key];
      changed = true;
    }
  }
  if (!changed) return null;
  const rest = { ...data };
  delete rest.seoCoverage;
  return Object.keys(next).length > 0 ? { ...rest, seoCoverage: next } : rest;
}
