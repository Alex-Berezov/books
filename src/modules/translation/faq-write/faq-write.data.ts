import { Prisma } from '@prisma/client';
import { isRecord } from '../../../shared/prisma/json-record.util';
import { oneOf, stringOf } from '../draft-quality/draft-record';

/**
 * Данные хода «Write FAQ» в `ContentDraft.data` (`F09-7a`, `tech.md` §8; решение `F09 | F09-7a`):
 * шаг `write` — пары модели после проверок кода, шаг `review` — проверяющая снимает пары, в которых
 * сомневается, шаг `save` — запись пар `draft` одной транзакцией. Одна задача — один шаг: оплаченный
 * ответ лежит в данных до следующего шага.
 */

export const FAQ_STEPS = ['write', 'review', 'save'] as const;
export type FaqStepName = (typeof FAQ_STEPS)[number];

/** `skipped` — проверять нечего (ни одна пара не прошла опору); `failed` — ответ не по форме. */
export type FaqStepStatus = 'pending' | 'done' | 'skipped' | 'failed';
export const FAQ_STEP_STATUSES: readonly FaqStepStatus[] = ['pending', 'done', 'skipped', 'failed'];

export interface FaqStep {
  name: FaqStepName;
  status: FaqStepStatus;
  /** Пометка шага: `none_passed`, `limit_full` или код отказа. */
  note: string | null;
}

/** Опора пары: блок анализа или глава пересказа (ровно одно) и дословная цитата из него. */
export interface FaqSupport {
  block: string | null;
  chapter: number | null;
  quote: string;
}

/** Пара, прошедшая проверки кода: `keywordIds` — id строк `SeoKeyword` раздела `main_faq`. */
export interface FaqCandidate {
  question: string;
  answer: string;
  isSpoiler: boolean;
  keywordIds: string[];
  support: FaqSupport;
}

/**
 * Почему пара не записана: `NO_SUPPORT` — нет опоры или цитата пуста/коротка; `CHAPTER_OUTSIDE` —
 * главы нет в отданном пересказе; `BLOCK_UNKNOWN` — нет такого блока анализа; `QUOTE_NOT_VERBATIM`
 * — цитаты нет дословно в тексте опоры; `FACT_UNSUPPORTED` — число вне текста и вне проверенных
 * внешних блоков; `NO_KEYWORDS` — пара не закрывает ни одного запроса `main_faq` (при записи — ни
 * одного запроса `main_faq` версии); `EMPTY`, `TOO_LONG` — вопрос или ответ; `TOO_MANY_SENTENCES` —
 * в ответе больше четырёх предложений; `WRONG_LANGUAGE` — вопрос или ответ уверенно не на языке
 * версии; `DUPLICATE` — тот же вопрос уже есть у пары версии, которую ход не удаляет, или у пары
 * выше в ответе; `REVIEW_DOUBT` — сомнение проверяющей; `LIMIT_FULL` — предел пар версии занят.
 */
export const FAQ_DROP_REASONS = [
  'NO_SUPPORT',
  'CHAPTER_OUTSIDE',
  'BLOCK_UNKNOWN',
  'QUOTE_NOT_VERBATIM',
  'FACT_UNSUPPORTED',
  'NO_KEYWORDS',
  'EMPTY',
  'TOO_LONG',
  'TOO_MANY_SENTENCES',
  'WRONG_LANGUAGE',
  'DUPLICATE',
  'REVIEW_DOUBT',
  'LIMIT_FULL',
] as const;
export type FaqDropReason = (typeof FAQ_DROP_REASONS)[number];

export interface FaqDrop {
  question: string;
  reason: FaqDropReason;
}

export interface FaqWriteData {
  /** Следующий шаг (1…3); `FAQ_STEPS.length + 1` — ход закончен. */
  step: number;
  steps: FaqStep[];
  candidates: FaqCandidate[];
  dropped: FaqDrop[];
  /** Пар записано шагом `save`; до него — `null`. */
  written: number | null;
  /** Факт трат хода на модель (USD строкой). */
  costUsd: string;
}

/** Пометка: ни одна пара не прошла опору и проверку — писать нечего, ход `ready` (Q9). */
export const FAQ_NONE_PASSED_NOTE = 'none_passed';
/** Пометка: предел пар версии занят парами `read` и ручными — новые не пишутся (Q9). */
export const FAQ_LIMIT_FULL_NOTE = 'limit_full';

export const emptyFaqWriteData = (): FaqWriteData => ({
  step: 1,
  steps: FAQ_STEPS.map((name) => ({ name, status: 'pending', note: null })),
  candidates: [],
  dropped: [],
  written: null,
  costUsd: '0',
});

function isStep(v: unknown): v is FaqStep {
  return (
    isRecord(v) && oneOf(FAQ_STEPS, v.name) !== null && oneOf(FAQ_STEP_STATUSES, v.status) !== null
  );
}

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === 'string');

function candidateOf(v: unknown): FaqCandidate | null {
  if (!isRecord(v) || !isRecord(v.support)) return null;
  const s = v.support;
  if (
    typeof v.question !== 'string' ||
    typeof v.answer !== 'string' ||
    typeof v.isSpoiler !== 'boolean' ||
    !isStrings(v.keywordIds) ||
    typeof s.quote !== 'string'
  ) {
    return null;
  }
  return {
    question: v.question,
    answer: v.answer,
    isSpoiler: v.isSpoiler,
    keywordIds: v.keywordIds,
    support: {
      block: stringOf(s.block),
      chapter: Number.isInteger(s.chapter) ? (s.chapter as number) : null,
      quote: s.quote,
    },
  };
}

function dropOf(v: unknown): FaqDrop | null {
  if (!isRecord(v) || typeof v.question !== 'string') return null;
  const reason = oneOf(FAQ_DROP_REASONS, v.reason);
  return reason === null ? null : { question: v.question, reason };
}

/** Данные строки хода; не той формы — пустые на шаге 1. */
export function readFaqWriteData(raw: unknown): FaqWriteData {
  if (!isRecord(raw)) return emptyFaqWriteData();
  const d = raw;
  if (
    !Number.isInteger(d.step) ||
    !Array.isArray(d.steps) ||
    !d.steps.every(isStep) ||
    typeof d.costUsd !== 'string'
  ) {
    return emptyFaqWriteData();
  }
  const list = <T>(v: unknown, read: (x: unknown) => T | null): T[] =>
    Array.isArray(v) ? v.flatMap((x) => read(x) ?? []) : [];
  return {
    step: d.step as number,
    steps: d.steps.map((s) => ({ name: s.name, status: s.status, note: stringOf(s.note) })),
    candidates: list(d.candidates, candidateOf),
    dropped: list(d.dropped, dropOf),
    written: Number.isInteger(d.written) ? (d.written as number) : null,
    costUsd: d.costUsd,
  };
}

export const faqWriteDataJson = (data: FaqWriteData): Prisma.InputJsonValue =>
  data as unknown as Prisma.InputJsonValue;

/** Имя шага по номеру; номер вне хода — `null`. */
export const faqStepName = (step: number): FaqStepName | null => FAQ_STEPS[step - 1] ?? null;

/**
 * Шаг записи (`save`) хода ещё впереди: строящийся ход заменит черновики модели версии. Пройден —
 * ход только закрывается (`finishRun`) или стоит на паузе после записи, заменять ему нечего.
 * Данные не по форме читаются как начало хода — запись впереди.
 */
export const faqSaveAhead = (raw: unknown): boolean =>
  readFaqWriteData(raw).step <= FAQ_STEPS.indexOf('save') + 1;

/** Шаг `name` закрыт; следующий — по порядку. */
export function withFaqStepDone(
  data: FaqWriteData,
  name: FaqStepName,
  status: Exclude<FaqStepStatus, 'pending'>,
  patch: Partial<FaqWriteData> = {},
  note: string | null = null,
): FaqWriteData {
  return {
    ...data,
    ...patch,
    step: FAQ_STEPS.indexOf(name) + 2,
    steps: data.steps.map((s) => (s.name === name ? { ...s, status, note } : s)),
  };
}

/** Трата вызова в данные хода. */
export const addFaqCost = (data: FaqWriteData, usd: Prisma.Decimal): string =>
  new Prisma.Decimal(data.costUsd).add(usd).toString();
