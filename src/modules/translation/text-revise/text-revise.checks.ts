import { Language } from '@prisma/client';
import { stableJson } from '../../../shared/json/stable-json';
import { BOOK_ANALYSIS_LIMITS } from '../../book-analysis/dto/book-analysis-blocks.dto';
import { INFLECTING, wordForm } from '../check/mechanical-check';
import { wordsIn } from '../final-check/final-check-code';
import { isRecord } from '../../../shared/prisma/json-record.util';
import { sanitizeRichHtml } from '../../../shared/sanitize/rich-html';
import { isServiceField, jsonTexts, pageText } from '../../seo-core/seo-pages';
import { sentencesOf } from '../check/language-detector';
import { htmlToParagraphs } from '../content-draft/content-draft.text';
import {
  codeRemark,
  DraftRemark,
  QUOTE_MIN_WORDS,
  quotedFragments,
  wordCount,
} from '../draft-quality/text-checks';
import {
  checkLength,
  firstSentenceOf,
  firstSentenceRemarks,
  SUMMARY_LENGTH,
} from '../summary-write/summary-checks';
import { isFactBlock, ReviseTarget } from './text-revise.data';

/**
 * Проверки правки кодом (`F10-1`; `features/F10-text-revision/product.md` §4, `tech.md` §3 п.3):
 * сохранность элементов было/стало (`REVISE_LOST_ELEMENT`), длина ±15 % (`REVISE_LENGTH`) и доля
 * изменённых предложений (`REVISE_TOO_WIDE`) у текстов от трёх предложений без замечания (решения
 * арбитра `F10 | F10-1` В7, В8), пределы хода у «Очень кратко» (`LENGTH_OUT`), переспам
 * (`REVISE_OVERSPAM`), первое предложение full и brief (`STRUCTURE_BROKEN`, `F10-1a`), ответ факта одной строкой. Чистые функции: вход - было, стало и то, с чем их сверяют.
 */

/** Длина стала больше или меньше было на эту долю - `REVISE_LENGTH` (`product.md` §4). */
export const REVISE_LENGTH_SHARE = 0.15;
/** Правок от текстов стольких предложений (`product.md` §4): короче - пределы их хода. */
export const REVISE_MIN_SENTENCES = 3;
/** Доля изменённых предложений без замечания (В7): больше `max(2, ceil(0.3·N))` - `REVISE_TOO_WIDE`. */
export const REVISE_WIDE_SHARE = 0.3;
export const REVISE_WIDE_MIN = 2;

/** Теги, которые правка может добавлять и снимать: абзац и перенос строки. */
const FREE_TAGS: ReadonlySet<string> = new Set(['p', 'br']);
const TAG = /<([a-z][a-z0-9-]*)\b[^>]*>/giu;
const MEDIA_SRC = /<(?:img|audio|video|iframe|source)\b[^>]*?\ssrc\s*=\s*["']([^"']*)["']/giu;
const LINK_HREF = /<a\b[^>]*?\shref\s*=\s*["']([^"']*)["']/giu;

/** Видимый текст цели строками абзацев: HTML пересказа - `pageText`, блок анализа - его тексты. */
export function visibleText(target: ReviseTarget, value: unknown): string {
  if (target.kind === 'summary') return typeof value === 'string' ? pageText(value) : '';
  return jsonTexts(value).map(pageText).join('\n');
}

/** Предложения текста по абзацам - одна разбивка на счёт `N`, долю правок и показ «было / стало». */
export function reviseSentences(text: string): string[] {
  return text.split('\n').flatMap(sentencesOf);
}

/**
 * Текст «от трёх предложений» (`product.md` §4, README U5): только у него длину правки меряет доля
 * ±15 % - и код, и проверяющая (решения арбитра `F10 | F10-1` В8, круг 3); у короткого - пределы хода.
 */
export const reviseLongText = (target: ReviseTarget, value: unknown): boolean =>
  reviseSentences(visibleText(target, value)).length >= REVISE_MIN_SENTENCES;

/**
 * Ответ автора: у пересказа - HTML, очищенный тем же `sanitizeRichHtml`, что ход пересказа
 * (`summaryHtml`): проверки, предложение, его отпечаток и «Accept» видят один и тот же HTML без
 * атрибутов-обработчиков; у анализа - значение блока JSON; не JSON - `undefined`.
 */
export function readRevised(target: ReviseTarget, raw: string): unknown {
  if (target.kind === 'summary') return sanitizeRichHtml(raw.trim());
  // Подполе `facts.*` - короткая строка: ответ - простой текст, JSON-строка в кавычках тоже годится.
  if (isFactBlock(target)) return plainFact(raw);
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** Ответ по факту: текст как есть; строка JSON в кавычках разбирается в саму строку. */
function plainFact(raw: string): string {
  const text = raw.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      // не строка JSON - текст как есть
    }
  }
  return text;
}

/**
 * Ответ по факту - одна строка простого текста не длиннее поля (`BOOK_ANALYSIS_LIMITS.title`):
 * пустой, многострочный, с разметкой или JSON - не правка факта, «Accept» записал бы его в поле.
 */
function factAnswerRefusal(text: string): string | null {
  if (text === '') return 'The answer is empty: answer with the revised text of the fact.';
  if (/[\r\n]/u.test(text)) return 'The fact is one line: answer without line breaks.';
  if (/<[a-z/!]/iu.test(text)) return 'The fact is plain text: answer without markup.';
  if (/^[{[]/u.test(text)) return 'The fact is plain text: answer without JSON.';
  if (text.length > BOOK_ANALYSIS_LIMITS.title) {
    return `The fact has ${text.length} characters; keep it within ${BOOK_ANALYSIS_LIMITS.title}.`;
  }
  return null;
}

/** Что сверяет код: было, замечание, имена героев, источник длины «Очень кратко», переспам. */
export interface ReviseCheckInput {
  target: ReviseTarget;
  /** Язык версии: склоняются ли имена (`INFLECTING`). */
  language: Language;
  before: unknown;
  remark: string | null;
  /** Имена героев анализа версии. */
  names: readonly string[];
  /** «Очень кратко»: слов сохранённого полного - пределы хода (`lengthBounds`). */
  briefSource: number | null;
  /** Новые предупреждения переспама на странице со стало (`seoCoverage`); нет ключей - пусто. */
  overspam: (after: unknown) => string[];
}

/** Мультимножество строк: сколько раз каждая. */
function counts(list: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of list) out.set(s, (out.get(s) ?? 0) + 1);
  return out;
}

/** Чего из `was` нет в `now` с учётом повторов. */
function missing(was: readonly string[], now: readonly string[]): string[] {
  const left = counts(now);
  const out: string[] = [];
  for (const s of was) {
    const n = left.get(s) ?? 0;
    if (n > 0) left.set(s, n - 1);
    else out.push(s);
  }
  return out;
}

const matches = (re: RegExp, html: string): string[] =>
  [...html.matchAll(re)].map((m) => m[1] ?? '');

const quotes = (text: string): string[] =>
  quotedFragments(text).filter((q) => wordCount(q) >= QUOTE_MIN_WORDS);

const tags = (html: string): string[] =>
  matches(TAG, html)
    .map((t) => t.toLowerCase())
    .filter((t) => !FREE_TAGS.has(t));

/**
 * Скелет блока анализа: строки текста - пустые, остальное как есть (ключи, числа, служебные поля,
 * длины списков). Правка меняет только строковые листья текста (В9).
 */
function skeleton(value: unknown, field: string | null = null): unknown {
  if (typeof value === 'string') return field !== null && isServiceField(field) ? value : '';
  if (Array.isArray(value)) return value.map((v) => skeleton(v, field));
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, skeleton(v, k)]));
  }
  return value;
}

/** Текст ключевых цитат блока по порядку: цитата неизменна дословно (`tech.md` §3 п.3). */
function keyQuoteTexts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((q) => (isRecord(q) && typeof q.text === 'string' ? q.text : ''));
}

/**
 * Сколько раз имя (одно слово или несколько подряд) стоит в тексте: по словам, с учётом повторов.
 * Форма слова имени - общее правило модуля `wordForm` (механика перевода, `checkNames`; решение
 * арбитра `F10 | F10-1a круг 3`): ru склоняется по основе, прочие языки - целым словом, апостроф
 * режет слово («Ann's» - «ann», «s»). Его промахи (ё, й, короткие имена) одинаковы для было и стало.
 */
export function nameCount(text: string, name: string, language: Language): number {
  const parts = wordsIn(name);
  if (parts.length === 0) return 0;
  const words = wordsIn(text);
  const inflecting = INFLECTING.has(language);
  const sameWord = (word: string, part: string) => wordForm(part, word, inflecting);
  let found = 0;
  for (let at = 0; at + parts.length <= words.length; ) {
    if (parts.every((part, offset) => sameWord(words[at + offset], part))) {
      found += 1;
      at += parts.length;
    } else {
      at += 1;
    }
  }
  return found;
}

const lost = (where: string, note: string) => codeRemark('REVISE_LOST_ELEMENT', where, note);

/** `REVISE_LOST_ELEMENT`: цитаты, имена, медиа, ссылки, разметка; у анализа - скелет и цитаты. */
export function lostElements(input: ReviseCheckInput, after: unknown): DraftRemark[] {
  const { target, before } = input;
  if (after === undefined) return [lost('answer', 'The answer is not the JSON of the block.')];
  if (isFactBlock(target)) {
    const refusal = factAnswerRefusal(typeof after === 'string' ? after : '');
    if (refusal) return [lost('answer', refusal)];
  }
  const was = visibleText(target, before);
  const now = visibleText(target, after);
  const remarks: DraftRemark[] = [];
  for (const q of missing(quotes(was), quotes(now))) {
    remarks.push(lost(q, 'A quotation was lost or changed: keep every quotation word for word.'));
  }
  for (const q of missing(quotes(now), quotes(was))) {
    remarks.push(lost(q, 'A new quotation was added: a revision never adds quotations.'));
  }
  for (const name of input.names) {
    const wasCount = nameCount(was, name, input.language);
    if (wasCount > 0 && nameCount(now, name, input.language) < wasCount) {
      remarks.push(lost(name, 'A name of a character was lost: keep every name.'));
    }
  }
  if (target.kind === 'summary') {
    const html = (v: unknown) => (typeof v === 'string' ? v : '');
    for (const [re, what] of [
      [MEDIA_SRC, 'A media element'],
      [LINK_HREF, 'A link'],
    ] as const) {
      for (const src of missing(matches(re, html(before)), matches(re, html(after)))) {
        remarks.push(lost(src, `${what} was lost or changed: keep it as it is.`));
      }
    }
    const paragraphs = (v: unknown) =>
      matches(TAG, html(v)).filter((t) => t.toLowerCase() === 'p').length;
    if (paragraphs(before) > 0 && paragraphs(after) === 0) {
      remarks.push(lost('p', 'Every paragraph was removed: keep the text in paragraphs.'));
    }
    const tagsWas = tags(html(before));
    const tagsNow = tags(html(after));
    const changed = [...missing(tagsWas, tagsNow), ...missing(tagsNow, tagsWas)];
    if (changed.length > 0) {
      remarks.push(lost(changed.join(', '), 'The markup changed: keep every tag of the text.'));
    }
    return remarks;
  }
  if (stableJson(skeleton(before)) !== stableJson(skeleton(after))) {
    remarks.push(
      lost(
        target.block,
        'The form of the block changed: keep every element, key and field; change only texts.',
      ),
    );
  }
  if (target.block === 'keyQuotes') {
    const wasQuotes = keyQuoteTexts(before);
    const nowQuotes = keyQuoteTexts(after);
    wasQuotes.forEach((q, i) => {
      if (nowQuotes[i] !== q) {
        remarks.push(lost(q, 'A key quotation changed: keep its text word for word.'));
      }
    });
  }
  return remarks;
}

/**
 * Изменённых предложений (В7): правленое = пара удалённое+добавленное и считается одним изменением,
 * непарные удалённые и добавленные - по одному; итог - `max(удалённых, добавленных)` (решение
 * арбитра `F10 | F10-1 круг 1 Q7`).
 */
export function changedSentences(was: readonly string[], now: readonly string[]): number {
  return Math.max(missing(was, now).length, missing(now, was).length);
}

/**
 * Первое предложение правки - не длиннее `FIRST_SENTENCE_MAX_CHARS` (`checkStructure` хода пересказа):
 * оно идёт в description страницы. Правка его не меняла - замечания нет: правило велит оставлять
 * прочие предложения слово в слово, и длинное первое предложение сохранённого текста не её вина.
 */
function firstSentenceCheck(before: unknown, after: string): DraftRemark[] {
  const first = firstSentenceOf(htmlToParagraphs(after));
  const was = firstSentenceOf(htmlToParagraphs(typeof before === 'string' ? before : ''));
  return first === was ? [] : firstSentenceRemarks(first);
}

/** Проверки правки кодом - все сразу (`QualityLoopSpec.codeCheck`). */
export function reviseCodeCheck(input: ReviseCheckInput, raw: string): DraftRemark[] {
  const after = readRevised(input.target, raw);
  const remarks = lostElements(input, after);
  if (after === undefined) return remarks;
  const was = visibleText(input.target, input.before);
  const now = visibleText(input.target, after);
  const brief = input.target.kind === 'summary' && input.target.part === 'brief';
  if (input.target.kind === 'summary' && (brief || input.target.part === 'full')) {
    remarks.push(...firstSentenceCheck(input.before, typeof after === 'string' ? after : ''));
  }
  if (brief) {
    // «Очень кратко» - пределы своего хода всегда, доли предложений нет (README U5, В8). Без
    // сохранённого полного - абсолютные пределы хода (`fullFrom`: как от длинного полного), не слова
    // самого текста (решение арбитра `F10 | F10-1a п.1`).
    remarks.push(
      ...checkLength(
        'brief',
        htmlToParagraphs(typeof after === 'string' ? after : ''),
        input.briefSource ?? SUMMARY_LENGTH.brief.fullFrom,
      ),
    );
  } else {
    const sentences = reviseSentences(was);
    const hasRemark = (input.remark ?? '').trim() !== '';
    if (!hasRemark && reviseLongText(input.target, input.before)) {
      const wordsWas = wordCount(was);
      const wordsNow = wordCount(now);
      if (wordsWas > 0 && Math.abs(wordsNow - wordsWas) / wordsWas > REVISE_LENGTH_SHARE) {
        remarks.push(
          codeRemark(
            'REVISE_LENGTH',
            `${wordsNow} words`,
            `The text had ${wordsWas} words and now has ${wordsNow}: keep the length within 15%.`,
          ),
        );
      }
      const changed = changedSentences(sentences, reviseSentences(now));
      const limit = Math.max(REVISE_WIDE_MIN, Math.ceil(REVISE_WIDE_SHARE * sentences.length));
      if (changed > limit) {
        remarks.push(
          codeRemark(
            'REVISE_TOO_WIDE',
            `${changed} sentences`,
            `${changed} of ${sentences.length} sentences changed; change at most ${limit}: only the sentences a keyword or the remark needs.`,
          ),
        );
      }
    }
  }
  for (const warning of input.overspam(after)) {
    remarks.push(
      codeRemark('REVISE_OVERSPAM', warning, 'Keywords are overused: write each one less often.'),
    );
  }
  return remarks;
}
