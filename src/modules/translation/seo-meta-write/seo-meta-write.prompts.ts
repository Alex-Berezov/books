import { Language } from '@prisma/client';
import { LANGUAGE_NAMES, shapedRequest, ShapedRequest } from '../dossier/dossier.prompts';
import type { Shape } from '../dossier/dossier.format';
import { numberValues, supportedNumbers } from '../draft-quality/numbers';
import { fenceAll, FENCE_RULE } from '../fenced-data';
import { keywordBlock, withSeoRule, type SeoPromptKeywords } from '../../seo-core/prompt-keywords';
import {
  SEO_DESCRIPTION_MAX,
  SEO_META_DESCRIPTION_MAX,
  SEO_META_TITLE_MAX,
  SEO_META_WRITE_STAGE,
} from './seo-meta-write.constants';

/**
 * Промпты хода «Generate meta from core» (`F09-6`, `tech.md` §7): на английском, язык версии —
 * параметром; данные книги — огороженными блоками. Опора (решение `F09 | F09-6` Q4): название,
 * автор, нынешнее описание версии и пересказ, если есть; текста глав модель не получает. Правило
 * ключей — общее `seoKeywordRule` (`product.md` §6): факты книги важнее ключа.
 */

/**
 * Цель длины ниже предела (живая проверка F09-6): модель промахивается мимо предела на 1-5 %, и
 * замечание срезает по нескольку знаков — оба повтора выходили за предел. Предел проверяет код.
 */
const SEO_META_DESCRIPTION_AIM = '120 to 145';
const SEO_DESCRIPTION_AIM = '700 to 1000';

/** Данные книги и ключи раздела для одного вызова. */
export interface SeoMetaInput {
  language: Language;
  title: string;
  author: string;
  /** Нынешнее описание версии простым текстом; пустое — `''`. */
  description: string;
  /** Краткий и начало полного пересказа простым текстом; пересказа нет — `''`. */
  summary: string;
  keys: SeoPromptKeywords;
}

const NONE = 'NONE';
const orNone = (text: string): string => (text.trim() === '' ? NONE : text);

export const SEO_META_SHAPE: Shape = { object: { title: 'string', description: 'string' } };
export const SEO_DESCRIPTION_SHAPE: Shape = { object: { description: 'string' } };

/** Общее у двух вызовов: язык, правило опоры и огороженные блоки книги и ключей. */
function blocks(input: SeoMetaInput) {
  const language = `${LANGUAGE_NAMES[input.language]} (language code "${input.language}")`;
  const [book, description, summary, keys] = fenceAll([
    ['BOOK', [`title: ${input.title}`, `author: ${input.author}`].join('\n')],
    ['DESCRIPTION', orNone(input.description)],
    ['SUMMARY', orNone(input.summary)],
    keywordBlock(input.keys),
  ]);
  const facts =
    `Write in ${language} only. Take every fact from the ${book.name}, ${description.name} and ` +
    `${summary.name} blocks; never invent a fact, a character, a quotation or an assessment that ` +
    'is not there. A keyword about something these blocks do not state (a film or another ' +
    "adaptation, the history of writing, the author's life, reviews, how hard the book is to read) " +
    'is skipped: a keyword never brings a fact into the text. Every number and year in the text ' +
    'must stand in these blocks. No spoilers of the ending. No piracy words: no "download", no file formats, ' +
    'no "free download". Plain text: no HTML, no Markdown, no quotation marks around the whole text.';
  const user =
    `The book is in the ${book.name} block, its current description in the ${description.name} ` +
    `block and its summary in the ${summary.name} block.\n${book.block}\n\n${description.block}` +
    `\n\n${summary.block}\n\n${keys.block}`;
  return { facts, user, keysName: keys.name };
}

/**
 * У описания версии есть опора — описание или пересказ (решение `F09 | F09-6` Q13). Одно правило
 * на обработчик (шаг пропускается), оценку (вызов не считается, 409 `SEO_META_NOTHING_TO_WRITE`)
 * и промпт меты (запрет на сюжет).
 */
export const hasDescriptionSource = (
  book: Pick<SeoMetaInput, 'description' | 'summary'>,
): boolean => book.description.trim() !== '' || book.summary.trim() !== '';

/**
 * Описания и пересказа нет — опора меты только название и автор (решение `F09 | F09-6` Q13): о чём
 * книга, сказать нечем, и модель прямо получает запрет на сюжет.
 */
const noSourceRule = (input: SeoMetaInput): string =>
  !hasDescriptionSource(input)
    ? 'The DESCRIPTION and SUMMARY blocks are empty: write the meta description from the title and ' +
      'the author only and say nothing about the plot, the characters or the themes. '
    : '';

/** Системное сообщение: правила вызова, правило ключей (`tech.md` §6), правило ограды. */
const rules = (system: string, keysName: string, keys: SeoPromptKeywords): string =>
  `${withSeoRule(system, { name: keysName, keys })}\n\n${FENCE_RULE}`;

/** Этап `seo_meta_write`, ключи `main_meta`:заголовок и мета-описание главной страницы книги. */
export function seoMetaRequest(input: SeoMetaInput): ShapedRequest {
  const { facts, user, keysName } = blocks(input);
  const system =
    'You write the HTML title and the meta description of the main page of one book. ' +
    `The title is at most ${SEO_META_TITLE_MAX} characters and names the book; add its author ` +
    'only if the title still fits. ' +
    `The meta description is one or two sentences, at most ${SEO_META_DESCRIPTION_MAX} ` +
    `characters (aim for ${SEO_META_DESCRIPTION_AIM}: the limit is hard), about the book ` +
    'itself: what it is about and who wrote it. Never promise what the ' +
    'page or the website contains: no words about reading it online, a summary, an analysis, ' +
    'characters or other sections, unless such words are among the keywords. ' +
    noSourceRule(input) +
    facts;
  return shapedRequest(SEO_META_WRITE_STAGE, SEO_META_SHAPE, [
    { role: 'system', content: rules(system, keysName, input.keys) },
    { role: 'user', content: user },
  ]);
}

/** Этап `seo_meta_write`, ключи `main_description`: описание версии для карточки книги. */
export function seoDescriptionRequest(input: SeoMetaInput): ShapedRequest {
  const { facts, user, keysName } = blocks(input);
  const system =
    'You write the description of one book for its page on a website: what the book is about ' +
    'and who wrote it; two or three short paragraphs separated by an empty line, ' +
    `at most ${SEO_DESCRIPTION_MAX} characters in all (aim for ${SEO_DESCRIPTION_AIM}: the limit ` +
    'is hard). Keep every fact of the current description ' +
    'that is still true. No praise or assessment the blocks do not make (such as "classic", ' +
    '"unforgettable", "one of the greatest") and no words addressed to the reader (such as "you", ' +
    '"rewards every visit"). ' +
    facts;
  return shapedRequest(SEO_META_WRITE_STAGE, SEO_DESCRIPTION_SHAPE, [
    { role: 'system', content: rules(system, keysName, input.keys) },
    { role: 'user', content: user },
  ]);
}

/**
 * Числа и годы ответа вне опоры (`F09-9` п.8, решение `F09 | F09-9` Q3а: кодом, имена собственные —
 * нет): их нет ни в названии и авторе, ни в описании, ни в пересказе, отданных модели. Число из
 * ключа опорой не считается: ключ не приносит факта. В последней попытке — та же ошибка: число вне
 * опоры в предложение не идёт, шаг падает. `texts` — то, что уйдёт в предложение (после обрезки).
 */
export function unsupportedNumberErrors(input: SeoMetaInput, texts: readonly string[]): string[] {
  const allowed = new Set(
    [input.title, input.author, input.description, input.summary].flatMap(supportedNumbers),
  );
  const extra = [...new Set(texts.flatMap(numberValues))].filter((n) => !allowed.has(n));
  return extra.length === 0
    ? []
    : [
        `these numbers are not in the book blocks: ${extra.join(', ')}; remove every statement ` +
          'that needs them',
      ];
}

/**
 * Замечание о длине называет, сколько знаков убрать (живая проверка F09-6): на «N characters, at
 * most M» модель срезала по 10-15 знаков, и двух повторов не хватало на перебор в 40.
 */
function overLimit(field: string, text: string, max: number): string | null {
  return text.length > max
    ? `${field} is ${text.length} characters, at most ${max}: remove at least ` +
        `${text.length - max} characters, rewrite it shorter rather than trimming words`
    : null;
}

/** Длина меты (`tech.md` §7): ошибки уходят модели замечанием (`extraErrors` у `callShaped`). */
export function seoMetaLengthErrors(value: unknown): string[] {
  const v = value as { title: string; description: string };
  const title = v.title.trim();
  const description = v.description.trim();
  const errors: string[] = [];
  if (title === '') errors.push('title is empty');
  const titleOver = overLimit('title', title, SEO_META_TITLE_MAX);
  if (titleOver !== null) errors.push(titleOver);
  if (description === '') errors.push('description is empty');
  const descriptionOver = overLimit('description', description, SEO_META_DESCRIPTION_MAX);
  if (descriptionOver !== null) errors.push(descriptionOver);
  return errors;
}

/**
 * Ошибки ответа шага `meta` (решение `F09 | F09-6` Q14): в последней попытке (`last` от
 * `callShaped` — по номеру попытки, а не по числу ответов в форме) единственная ошибка «meta
 * description длиннее предела» не ошибка — текст обрежет `clipMetaDescription`.
 */
export function seoMetaErrors(value: unknown, last: boolean): string[] {
  const errors = seoMetaLengthErrors(value);
  if (!last || errors.length !== 1) return errors;
  const description = (value as { description: string }).description.trim();
  return description.length > SEO_META_DESCRIPTION_MAX ? [] : errors;
}

/** Знаки конца предложения для обрезки меты. */
const SENTENCE_END = /[.!?…]/;
/** Обрезка по предложению не короче этого (Q14): иначе описание сведётся к обрывку. */
const CLIP_SENTENCE_MIN = 70;

/**
 * Meta description в пределе (Q14): длиннее — по границе последнего целого предложения, если
 * остаётся не меньше 70 знаков; иначе по границе слова, не длиннее 154 знаков, плюс «…».
 */
export function clipMetaDescription(text: string): string {
  const t = text.trim();
  if (t.length <= SEO_META_DESCRIPTION_MAX) return t;
  for (let i = SEO_META_DESCRIPTION_MAX - 1; i >= CLIP_SENTENCE_MIN - 1; i--) {
    if (SENTENCE_END.test(t[i]) && /\s/.test(t[i + 1])) return t.slice(0, i + 1);
  }
  const head = t.slice(0, SEO_META_DESCRIPTION_MAX - 1);
  const space = head.lastIndexOf(' ');
  const cut = (space > 0 ? head.slice(0, space) : head).replace(/[\s,;:—–-]+$/u, '');
  return `${cut}…`;
}

/** Длина описания версии: пустое или длиннее предела — замечание модели. */
export function seoDescriptionLengthErrors(value: unknown): string[] {
  const text = (value as { description: string }).description.trim();
  if (text === '') return ['description is empty'];
  const over = overLimit('description', text, SEO_DESCRIPTION_MAX);
  return over === null ? [] : [over];
}

/** Обрезка описания не короче этого (решение `F09 | F09-6` Q17): иначе от описания остаётся обрывок. */
const CLIP_DESCRIPTION_MIN = 500;
/** Граница абзацев в описании — пустая строка (`seoDescriptionRequest`). */
const PARAGRAPH_BREAK = /\n\s*\n/;

/**
 * Описание версии длиннее предела (решение `F09 | F09-6` Q17): целые абзацы с конца, пока текст
 * не уложится в `SEO_DESCRIPTION_MAX` (не короче `CLIP_DESCRIPTION_MIN`), иначе по последней границе
 * предложения в 500–1200; не вышло — `null`. По слову не режет и «…» не дописывает: описание
 * показывается целиком, это не сниппет. В пределе — текст как есть.
 */
export function clipSeoDescription(text: string): string | null {
  const t = text.trim();
  if (t.length <= SEO_DESCRIPTION_MAX) return t;
  const paragraphs = t.split(PARAGRAPH_BREAK).map((p) => p.trim());
  for (let n = paragraphs.length - 1; n >= 1; n--) {
    const head = paragraphs.slice(0, n).join('\n\n');
    if (head.length > SEO_DESCRIPTION_MAX) continue;
    if (head.length >= CLIP_DESCRIPTION_MIN) return head;
    break;
  }
  for (let i = SEO_DESCRIPTION_MAX - 1; i >= CLIP_DESCRIPTION_MIN - 1; i--) {
    if (SENTENCE_END.test(t[i]) && /\s/.test(t[i + 1])) return t.slice(0, i + 1);
  }
  return null;
}

/**
 * Ошибки ответа шага `description` (решение `F09 | F09-6` Q17): в последней попытке единственная
 * ошибка «description длиннее предела» не ошибка, если `clipSeoDescription` укладывает текст.
 */
export function seoDescriptionErrors(value: unknown, last: boolean): string[] {
  const errors = seoDescriptionLengthErrors(value);
  if (!last || errors.length !== 1) return errors;
  const text = (value as { description: string }).description;
  return text.trim().length > SEO_DESCRIPTION_MAX && clipSeoDescription(text) !== null
    ? []
    : errors;
}
