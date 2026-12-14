import { LANGUAGE_NAMES, shapedRequest, ShapedRequest } from '../dossier/dossier.prompts';
import type { Shape } from '../dossier/dossier.format';
import { fenceAll, FENCE_RULE } from '../fenced-data';
import {
  FAQ_ANSWER_MAX,
  FAQ_CANDIDATES_MAX,
  FAQ_QUESTION_MAX,
  FAQ_REVIEW_STAGE,
  FAQ_TARGET,
  FAQ_WRITE_STAGE,
} from './faq-write.constants';
import type { FaqCandidate } from './faq-write.data';
import type { FaqAnalysisBlock, FaqChapter, FaqSource } from './faq-write.source';

/**
 * Промпты хода «Write FAQ» (`F09-7a`, `tech.md` §8; решение `F09 | F09-7a` Q6, Q7): на английском,
 * язык версии — параметром; ключи, пересказ, анализ и оглавление — огороженными данными. Опора
 * ответа — глава пересказа или блок анализа и дословная цитата из него; факт вне текста — только из
 * внешних блоков анализа (`F07-2`, помечены `external`). Текста глав книги модель не получает.
 */

/** Ответ автора: `block` пуст при опоре на главу, `chapter` 0 при опоре на блок. */
export const FAQ_WRITE_SHAPE: Shape = {
  object: {
    items: {
      array: {
        object: {
          question: 'string',
          answer: 'string',
          block: 'string',
          chapter: 'int',
          quote: 'string',
          isSpoiler: 'boolean',
          keys: { array: 'string' },
        },
      },
    },
  },
};

export interface FaqWriteItem {
  question: string;
  answer: string;
  block: string;
  chapter: number;
  quote: string;
  isSpoiler: boolean;
  keys: string[];
}

export const FAQ_REVIEW_VERDICTS = ['ok', 'doubt'] as const;

/** Ответ проверяющей: вердикт на каждую пару по номеру. */
export const FAQ_REVIEW_SHAPE: Shape = {
  object: {
    items: {
      array: {
        object: {
          n: 'int',
          verdict: { enum: FAQ_REVIEW_VERDICTS },
          spoiler: 'boolean',
          reason: { unchecked: 'string' },
        },
      },
    },
  },
};

export interface FaqReviewItem {
  n: number;
  verdict: (typeof FAQ_REVIEW_VERDICTS)[number];
  spoiler: boolean;
}

const languageOf = (source: Pick<FaqSource, 'language'>): string =>
  `${LANGUAGE_NAMES[source.language]} (language code "${source.language}")`;

const chapterText = (chapters: readonly FaqChapter[]): string =>
  chapters.map((c) => `### Chapter ${c.number}: ${c.title}\n${c.text}`).join('\n\n');

const blockText = (blocks: readonly FaqAnalysisBlock[]): string =>
  blocks
    .map((b) => `### Block ${b.id}${b.external ? ' [external, verified source]' : ''}\n${b.text}`)
    .join('\n\n');

const orNone = (text: string): string => (text.trim() === '' ? 'NONE' : text);

/**
 * Типы вопросов (`F09-9` п.7b, решение `F09 | F09-9 п.7b` 6б): предпочтительные — о чём книга, главная
 * тема, концовка (со спойлером); жанр и год — только при дословной опоре в тексте, нового вида опоры нет.
 */
export const FAQ_QUESTION_TYPES =
  'Prefer these kinds of questions when the queries allow: what the book is about, its main ' +
  'theme, how it ends (the answer about the ending is a spoiler). Ask about the genre or the year ' +
  'only when a source block states it word for word. ';

/** Этап `faq_write`: вопросы из запросов `main_faq` и ответы с опорой. */
export function faqWriteRequest(source: FaqSource): ShapedRequest {
  const [book, queries, answered, summary, analysis, contents] = fenceAll([
    ['BOOK', `title: ${source.title}\nauthor: ${source.author}`],
    ['QUERIES', source.keywords.map((k) => `${k.ref}: ${k.phrase}`).join('\n')],
    ['ANSWERED', orNone(source.answered.map((q) => `- ${q}`).join('\n'))],
    ['SUMMARY', orNone(chapterText(source.chapters))],
    ['ANALYSIS', orNone(blockText(source.analysis))],
    ['CONTENTS', orNone(source.toc.map((c) => `${c.number}. ${c.title}`).join('\n'))],
  ]);
  const system =
    'You write the "Questions about the book" block of the page of one book: questions a living ' +
    `reader asks and short answers. Write in ${languageOf(source)} only. ` +
    `The ${queries.name} block lists search queries readers type, each with a reference (k1, k2…). ` +
    `Group close queries into one natural question; write about ${FAQ_TARGET} questions, at most ` +
    `${FAQ_CANDIDATES_MAX}. In keys list the references of the queries the question answers. ` +
    `The ${answered.name} block lists questions the page already answers: never repeat one of ` +
    'them, ask about something else. ' +
    FAQ_QUESTION_TYPES +
    `A question is one sentence, at most ${FAQ_QUESTION_MAX} characters. An answer is one to ` +
    `four sentences of plain text, at most ${FAQ_ANSWER_MAX} characters, no HTML, no Markdown. ` +
    `Every answer rests on one source: either a chapter of the ${summary.name} block (chapter = ` +
    'its number, block = "") or a block of the ' +
    `${analysis.name} block (block = its id after "Block", chapter = 0). quote is a passage ` +
    'copied word for word from that chapter or block, inside one paragraph, that supports the ' +
    'answer. Take every fact from the source; never invent a fact. A fact that is not in the ' +
    'book itself (a year, a print run, an award, a film or another adaptation, the life of the ' +
    'author) may come only from an analysis block marked [external, verified source]. If a query ' +
    'cannot be answered from these blocks, skip it. isSpoiler is true when the answer reveals ' +
    `the ending or a major twist. The ${contents.name} block is the table of contents, only for ` +
    'orientation: it is not a source. No piracy words: no "download", no file formats.' +
    `\n\n${FENCE_RULE}`;
  const user = [
    book.block,
    queries.block,
    answered.block,
    summary.block,
    analysis.block,
    contents.block,
  ].join('\n\n');
  return shapedRequest(FAQ_WRITE_STAGE, FAQ_WRITE_SHAPE, [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ]);
}

/** Текст опоры пары для проверяющей: глава или блок, на который она ссылается. */
export interface FaqReviewSource {
  id: string;
  text: string;
}

/**
 * Этап `faq_review`: проверяющая видит пары с их опорой и внешние блоки анализа. Сомнение по опоре
 * или факту — `doubt`, пара снимается; спойлер концовки — `spoiler`.
 */
export function faqReviewRequest(
  source: Pick<FaqSource, 'language' | 'title' | 'author'>,
  candidates: readonly FaqCandidate[],
  sources: readonly FaqReviewSource[],
): ShapedRequest {
  const pairs = candidates
    .map((c, i) =>
      [
        `${i + 1}.`,
        `question: ${c.question}`,
        `answer: ${c.answer}`,
        `source: ${c.support.block !== null ? `block ${c.support.block}` : `chapter ${c.support.chapter}`}`,
        `quote: ${c.support.quote}`,
      ].join('\n'),
    )
    .join('\n\n');
  const [book, pairsBlock, sourcesBlock] = fenceAll([
    ['BOOK', `title: ${source.title}\nauthor: ${source.author}`],
    ['PAIRS', pairs],
    ['SOURCES', orNone(sources.map((s) => `### ${s.id}\n${s.text}`).join('\n\n'))],
  ]);
  const system =
    'You review questions and answers about one book written by another model, in ' +
    `${languageOf(source)}. Each pair in the ${pairsBlock.name} block names its source; the texts ` +
    `of the sources are in the ${sourcesBlock.name} block (chapters of the summary, analysis ` +
    'blocks; blocks marked [external, verified source] hold facts checked against outside ' +
    'sources). For every pair give its number n and a verdict: "doubt" when the answer says ' +
    'anything its source does not support, when a fact outside the book (a year, a print run, ' +
    'an award, an adaptation, the life of the author) is not in an external block, when the ' +
    'answer does not answer the question or when the quote does not support the answer; ' +
    'otherwise "ok". spoiler is true when the answer reveals the ending or a major twist. ' +
    'reason: one short sentence. Every pair exactly once.' +
    `\n\n${FENCE_RULE}`;
  return shapedRequest(FAQ_REVIEW_STAGE, FAQ_REVIEW_SHAPE, [
    { role: 'system', content: system },
    { role: 'user', content: [book.block, pairsBlock.block, sourcesBlock.block].join('\n\n') },
  ]);
}

/** Ответ проверяющей: каждый номер пары ровно раз, иначе замечание модели. */
export function faqReviewErrors(count: number) {
  return (value: unknown): string[] => {
    const items = (value as { items: FaqReviewItem[] }).items;
    const seen = new Map<number, number>();
    for (const item of items) seen.set(item.n, (seen.get(item.n) ?? 0) + 1);
    const errors: string[] = [];
    for (let n = 1; n <= count; n++) {
      const times = seen.get(n) ?? 0;
      if (times !== 1) errors.push(`pair ${n} is given ${times} times, exactly once is required`);
    }
    for (const n of seen.keys()) {
      if (n < 1 || n > count) errors.push(`there is no pair ${n}: pairs are 1 to ${count}`);
    }
    return errors;
  };
}
