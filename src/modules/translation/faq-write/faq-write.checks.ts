import type { Language } from '@prisma/client';
import { detectLanguage, FUNCTION_WORDS, sentencesOf, wordsOf } from '../check/language-detector';
import { findVerbatim, indexChapters, normalizeQuote } from '../draft-quality/quote-check';
import {
  FAQ_ANSWER_MAX,
  FAQ_ANSWER_SENTENCES_MAX,
  FAQ_CANDIDATES_MAX,
  FAQ_QUESTION_MAX,
  FAQ_QUOTE_MIN,
} from './faq-write.constants';
import type { FaqCandidate, FaqDrop, FaqDropReason } from './faq-write.data';
import type { FaqReviewItem, FaqReviewSource, FaqWriteItem } from './faq-write.prompts';
import type { FaqSource } from './faq-write.source';

/**
 * Проверки кода хода «Write FAQ» (решение `F09 | F09-7a` Q6, `product.md` §9): опора каждой пары —
 * глава отданного модели пересказа или блок анализа, цитата стоит в ней дословно (нормализация
 * пробелов и кавычек `quote-check.ts`, внутри одного абзаца), число в ответе есть в опоре или
 * в проверенном внешнем блоке анализа `F07-2`; вопрос и ответ на языке версии (детектор `F05-5`,
 * короткое «не уверен» — пройдено, как у метаданных `F05-6`), ответ не длиннее четырёх предложений,
 * вопрос не повторяет уже отвеченный. Не прошедшая пара не пишется, причина — в данных хода. Чисто:
 * без базы и модели.
 */

export interface FaqChecked {
  candidates: FaqCandidate[];
  dropped: FaqDrop[];
}

/**
 * Числа текста (год, тираж, номер) — с разделителями разрядов и дробной части: `1,000`, `2.5`
 * одно число, а не два. Знак после последней цифры (`1859.`) в число не входит. Слова-числа код
 * не видит — их ловит проверяющая.
 */
const numbersOf = (text: string): string[] => text.match(/\d+(?:[.,]\d+)*/g) ?? [];

/** Вопрос для сравнения: регистр, `ё`, знаки и пробелы не различаются. */
export const normalizeQuestion = (text: string): string =>
  (
    text
      .toLowerCase()
      .normalize('NFC')
      .replace(/ё/g, 'е')
      .match(/[\p{L}\p{N}]+/gu) ?? []
  ).join(' ');

/**
 * Предложений в ответе (`sentencesOf` детектора языка). Не считаются: отрезок из одной-двух букв
 * с точкой — инициал (`И. А. Гончаров`), и отрезок со строчной буквы — продолжение фразы после
 * сокращения (`т. е. об образе`, `e. g. the`).
 */
export const sentenceCount = (text: string): number =>
  sentencesOf(text).filter((s) => !/^\p{L}{1,2}\.$/u.test(s) && !/^\p{Ll}/u.test(s)).length;

/** Текст опоры пары из отданного модели; нет такой главы или блока — причина отказа. */
function supportText(
  item: Pick<FaqWriteItem, 'block' | 'chapter'>,
  source: FaqSource,
): { text: string } | { reason: FaqDropReason } {
  const block = item.block.trim();
  const hasBlock = block !== '';
  const hasChapter = item.chapter > 0;
  if (hasBlock === hasChapter) return { reason: 'NO_SUPPORT' };
  if (hasChapter) {
    const chapter = source.chapters.find((c) => c.number === item.chapter);
    return chapter ? { text: chapter.text } : { reason: 'CHAPTER_OUTSIDE' };
  }
  const found = source.analysis.find((b) => b.id === block);
  return found ? { text: found.text } : { reason: 'BLOCK_UNKNOWN' };
}

/**
 * Числа, которые ответ вправе назвать: из опоры, из внешних блоков анализа (`F07-2`, записаны
 * только с проверенным источником), из названия и автора и номер главы опоры этой пары («в главе
 * 3», когда пара опирается на главу 3). Номера других глав оглавления и пересказа — не разрешение:
 * иначе любое малое число проходило бы.
 */
function allowedNumbers(support: string, chapter: number, source: FaqSource): Set<string> {
  return new Set([
    ...numbersOf(support),
    ...source.analysis.filter((b) => b.external).flatMap((b) => numbersOf(b.text)),
    ...numbersOf(`${source.title} ${source.author}`),
    ...(chapter > 0 ? [String(chapter)] : []),
  ]);
}

/**
 * Язык текста уверенно не язык версии. Слова названия и автора не считаются (имена языка не дают);
 * короткий текст без признаков — «не уверен», это пройдено.
 */
function wrongLanguage(text: string, language: Language, exclude: ReadonlySet<string>): boolean {
  const found = detectLanguage(text, exclude).language;
  return found !== null && found !== language;
}

const namesOf = (source: Pick<FaqSource, 'title' | 'author'>): ReadonlySet<string> =>
  new Set(wordsOf(`${source.title} ${source.author}`).filter((w) => !FUNCTION_WORDS.has(w)));

/** Причина отказа пары или `null` — пара проходит. */
function dropReason(
  item: FaqWriteItem,
  source: FaqSource,
  exclude: ReadonlySet<string>,
): FaqDropReason | null {
  const question = item.question.trim();
  const answer = item.answer.trim();
  if (question === '' || answer === '') return 'EMPTY';
  if (question.length > FAQ_QUESTION_MAX || answer.length > FAQ_ANSWER_MAX) return 'TOO_LONG';
  if (sentenceCount(answer) > FAQ_ANSWER_SENTENCES_MAX) return 'TOO_MANY_SENTENCES';
  if ([question, answer].some((t) => wrongLanguage(t, source.language, exclude))) {
    return 'WRONG_LANGUAGE';
  }
  if (normalizeQuote(item.quote).length < FAQ_QUOTE_MIN) return 'NO_SUPPORT';
  const support = supportText(item, source);
  if ('reason' in support) return support.reason;
  const paragraphs = indexChapters(new Map([[0, support.text]])).get(0) ?? [];
  if (findVerbatim(item.quote, paragraphs) === null) return 'QUOTE_NOT_VERBATIM';
  const allowed = allowedNumbers(support.text, item.chapter, source);
  if (numbersOf(answer).some((n) => !allowed.has(n))) return 'FACT_UNSUPPORTED';
  return null;
}

/**
 * Пары ответа автора после проверок кода. Ключи — ссылки `k1…` на запросы `main_faq` версии:
 * чужая ссылка отбрасывается, пара без единого своего запроса не пишется. Вопрос, уже отвеченный
 * парой версии, которую ход не удаляет (`source.answered`), или парой выше в ответе — `DUPLICATE`.
 * Пар сверх `FAQ_CANDIDATES_MAX` не разбирается.
 */
export function checkWritten(items: readonly FaqWriteItem[], source: FaqSource): FaqChecked {
  const ids = new Map(source.keywords.map((k) => [k.ref, k.id]));
  const exclude = namesOf(source);
  const asked = new Set(source.answered.map(normalizeQuestion));
  const candidates: FaqCandidate[] = [];
  const dropped: FaqDrop[] = [];
  for (const item of items.slice(0, FAQ_CANDIDATES_MAX)) {
    const keywordIds = [...new Set(item.keys.flatMap((ref) => ids.get(ref.trim()) ?? []))];
    const normalized = normalizeQuestion(item.question);
    const reason =
      dropReason(item, source, exclude) ??
      (keywordIds.length === 0 ? 'NO_KEYWORDS' : null) ??
      (asked.has(normalized) ? 'DUPLICATE' : null);
    if (reason !== null) {
      dropped.push({ question: item.question.trim(), reason });
      continue;
    }
    asked.add(normalized);
    const block = item.block.trim();
    candidates.push({
      question: item.question.trim(),
      answer: item.answer.trim(),
      isSpoiler: item.isSpoiler,
      keywordIds,
      support: {
        block: block === '' ? null : block,
        chapter: block === '' ? item.chapter : null,
        quote: item.quote,
      },
    });
  }
  return { candidates, dropped };
}

/**
 * Вердикт проверяющей (Q6, Q9): сомнение — пара снимается; спойлер итоговый — автор ИЛИ
 * проверяющая. Пара без вердикта (форму держит `faqReviewErrors`) снимается: непроверенное не пишется.
 */
export function applyReview(
  candidates: readonly FaqCandidate[],
  review: readonly FaqReviewItem[],
): FaqChecked {
  const verdicts = new Map(review.map((r) => [r.n, r]));
  const kept: FaqCandidate[] = [];
  const dropped: FaqDrop[] = [];
  candidates.forEach((candidate, i) => {
    const verdict = verdicts.get(i + 1);
    if (!verdict || verdict.verdict !== 'ok') {
      dropped.push({ question: candidate.question, reason: 'REVIEW_DOUBT' });
      return;
    }
    kept.push({ ...candidate, isSpoiler: candidate.isSpoiler || verdict.spoiler });
  });
  return { candidates: kept, dropped };
}

/**
 * Тексты опор пар для проверяющей и внешние блоки анализа — без повторов. Опоры, которой больше
 * нет в версии (пересказ правили между шагами), здесь нет: проверяющая усомнится в паре.
 */
export function reviewSources(
  candidates: readonly FaqCandidate[],
  source: FaqSource,
): FaqReviewSource[] {
  const out = new Map<string, string>();
  for (const c of candidates) {
    if (c.support.chapter !== null) {
      const chapter = source.chapters.find((ch) => ch.number === c.support.chapter);
      if (chapter) out.set(`chapter ${chapter.number}`, chapter.text);
    } else {
      const block = source.analysis.find((b) => b.id === c.support.block);
      if (block) out.set(`block ${block.id}`, block.text);
    }
  }
  for (const block of source.analysis.filter((b) => b.external)) {
    out.set(`block ${block.id} [external, verified source]`, block.text);
  }
  return [...out].map(([id, text]) => ({ id, text }));
}
