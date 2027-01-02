import { Prisma } from '@prisma/client';
import { isRecord } from '../../../shared/prisma/json-record.util';
import type { SeoPromptKeywords } from '../../seo-core/prompt-keywords';
import { SeoCoverage, seoCoverageOf } from '../../seo-core/seo-coverage';
import {
  AnalysisTarget,
  blockPrint,
  factField,
  STEP_TARGETS,
} from '../analysis-write/analysis-write.data';
import { DRAFT_DATA_INVALID } from '../content-draft/content-draft.constants';
import { intOf, oneOf, remarksReader, reviewReader, stringOf } from '../draft-quality/draft-record';
import { QualityLoopResume, ReviewState } from '../draft-quality/quality-loop';
import { DRAFT_REMARK_CODES, DraftRemark } from '../draft-quality/text-checks';
import { fieldPrint, REVIEW_KINDS } from '../summary-write/summary-write.data';

/**
 * Данные хода «Revise» в `ContentDraft.data` (`F10-1`; `features/F10-text-revision/tech.md` §2):
 * `{ items }`, цель - элемент со своей операцией (решение арбитра `F10 | F10-1` В1). Форма
 * проверяется на чтении, как у ходов пересказа и анализа: элемент не той формы остаётся на своём
 * месте заглушкой «не удалось» и пишется назад как был (адрес ручек и задач - индекс).
 */

/**
 * Блоки анализа, которые правит ход: шаги 1-4 хода анализа (`STEP_TARGETS`, решение арбитра
 * `F10 | F10-1` В9); шаг 5 и `sources` не правятся.
 */
export const REVISE_BLOCKS: readonly AnalysisTarget[] = ([1, 2, 3, 4] as const).flatMap(
  (step) => STEP_TARGETS[step],
);

/** Часть пересказа: «Очень кратко», полный или раздел по номеру. */
export type ReviseSummaryTarget =
  | { kind: 'summary'; part: 'brief' | 'full' }
  | { kind: 'summary'; part: 'section'; number: number };

export type ReviseTarget = ReviseSummaryTarget | { kind: 'analysis'; block: AnalysisTarget };

/** Цель - подполе `facts.*` анализа: его значение строка, а не JSON-блок (`factField`). */
export const isFactBlock = (target: ReviseTarget): boolean =>
  target.kind === 'analysis' && factField(target.block) !== null;

/** Цель из тела запроса или из данных хода; не из списка хода - `null`. */
export function reviseTargetOf(v: unknown): ReviseTarget | null {
  if (!isRecord(v)) return null;
  if (v.kind === 'summary') {
    if (v.part === 'brief' || v.part === 'full') return { kind: 'summary', part: v.part };
    const number = intOf(v.number);
    return v.part === 'section' && number !== null && number >= 1
      ? { kind: 'summary', part: 'section', number }
      : null;
  }
  if (v.kind === 'analysis') {
    const block = oneOf(REVISE_BLOCKS, v.block);
    return block ? { kind: 'analysis', block } : null;
  }
  return null;
}

/**
 * Ключ цели: одна цель один раз в запросе и одна живая цель на открытую строку (решение арбитра
 * `F10 | F10-1 круг 1 Q4`).
 */
export const reviseTargetKey = (t: ReviseTarget): string =>
  t.kind === 'analysis'
    ? `analysis:${t.block}`
    : t.part === 'section'
      ? `summary:section:${t.number}`
      : `summary:${t.part}`;

/**
 * Судьба цели: `building` - правка идёт своей операцией; `proposed` - предложение «было / стало»;
 * `accepted`/`discarded` - решение редактора; `failed` - правка не удалась, текст не тронут;
 * `stale` - «Accept» нашёл текст изменённым после старта (409 кода вида).
 */
export const REVISE_OUTCOMES = [
  'building',
  'proposed',
  'accepted',
  'discarded',
  'failed',
  'stale',
] as const;
export type ReviseOutcome = (typeof REVISE_OUTCOMES)[number];

/** Живая цель: открытая строка версии держит её (В1). */
export const isLiveOutcome = (outcome: ReviseOutcome): boolean =>
  outcome === 'building' || outcome === 'proposed';

export const REVISE_VERDICTS = ['ok', 'flags', 'failed'] as const;
export type ReviseVerdict = (typeof REVISE_VERDICTS)[number];

export interface ReviseItem {
  target: ReviseTarget;
  /** Массовый ход цели (`F10-4`); у одиночной правки всегда `null` (решение арбитра `F10 | F10-1` В5). */
  runId: null;
  /** Операция цели - своя у каждой (`ContentDraft.operationId` уникален: у строки - операция первой). */
  operationId: string;
  /**
   * Отпечаток сохранённого текста на старте: у пересказа - тот же, что сверяет «Accept» хода
   * (`fieldPrint` поля, `sectionPrint` раздела), у анализа - `blockPrint` значения блока.
   */
  basePrint: string;
  /** Сохранённый текст на старте: HTML пересказа или значение блока анализа. */
  before: unknown;
  remark: string | null;
  /** Невзятые ключи раздела на входе; раздел пересказа и версия без ядра - `null`. */
  keywords: SeoPromptKeywords | null;
  /** Предложение: HTML пересказа или значение блока; нет - `null`. */
  after: unknown;
  remarks: DraftRemark[];
  review: ReviewState | null;
  verdict: ReviseVerdict | null;
  authorModel: string | null;
  attempt: 1 | 2;
  coverageBefore: SeoCoverage | null;
  coverageAfter: SeoCoverage | null;
  outcome: ReviseOutcome;
  failedReason: string | null;
  /** Правка идёт: отметка операции для «Continue» и отмены (`REGEN_OPERATION_PATH`); иначе `null`. */
  regen: { operationId: string } | null;
  /** Оплаченный текст круга до итога: «Continue» не платит за него второй раз. */
  pending: QualityLoopResume<string> | null;
  /** Элемент не той формы - сохранён как был. */
  broken?: unknown;
}

export interface ReviseData {
  items: ReviseItem[];
}

const remarksOf = remarksReader(DRAFT_REMARK_CODES);
const reviewOf = reviewReader(REVIEW_KINDS);

function keywordsOf(v: unknown): SeoPromptKeywords | null {
  if (!isRecord(v) || !Array.isArray(v.primary) || !Array.isArray(v.secondary)) return null;
  const strings = (list: unknown[]) => list.filter((s): s is string => typeof s === 'string');
  return { primary: strings(v.primary), secondary: strings(v.secondary) };
}

function pendingOf(v: unknown): QualityLoopResume<string> | null {
  if (!isRecord(v)) return null;
  const draft = stringOf(v.draft);
  const authorModel = stringOf(v.authorModel);
  const attempt = v.attempt === 1 || v.attempt === 2 ? v.attempt : null;
  if (draft === null || !authorModel || !attempt) return null;
  const checked = isRecord(v.checked) ? v.checked : null;
  const review = checked ? reviewOf(checked.review) : null;
  return {
    draft,
    attempt,
    authorModel,
    ...(checked && review ? { checked: { remarks: remarksOf(checked.remarks), review } } : {}),
  };
}

function brokenItem(v: unknown): ReviseItem {
  const r = isRecord(v) ? v : {};
  return {
    target: reviseTargetOf(r.target) ?? { kind: 'summary', part: 'full' },
    runId: null,
    operationId: stringOf(r.operationId) ?? '',
    basePrint: '',
    before: null,
    remark: null,
    keywords: null,
    after: null,
    remarks: [],
    review: null,
    verdict: 'failed',
    authorModel: null,
    attempt: 1,
    coverageBefore: null,
    coverageAfter: null,
    outcome: 'failed',
    failedReason: DRAFT_DATA_INVALID,
    regen: null,
    pending: null,
    broken: v ?? null,
  };
}

function itemOf(v: unknown): ReviseItem {
  if (!isRecord(v)) return brokenItem(v);
  const target = reviseTargetOf(v.target);
  const operationId = stringOf(v.operationId);
  const basePrint = stringOf(v.basePrint);
  const outcome = oneOf(REVISE_OUTCOMES, v.outcome);
  if (!target || !operationId || !basePrint || !outcome) return brokenItem(v);
  const regenOperation = isRecord(v.regen) ? stringOf(v.regen.operationId) : null;
  return {
    target,
    runId: null,
    operationId,
    basePrint,
    before: v.before ?? null,
    remark: stringOf(v.remark),
    keywords: keywordsOf(v.keywords),
    after: v.after ?? null,
    remarks: remarksOf(v.remarks),
    review: reviewOf(v.review),
    verdict: oneOf(REVISE_VERDICTS, v.verdict),
    authorModel: stringOf(v.authorModel),
    attempt: v.attempt === 2 ? 2 : 1,
    coverageBefore: seoCoverageOf(v.coverageBefore),
    coverageAfter: seoCoverageOf(v.coverageAfter),
    outcome,
    failedReason: stringOf(v.failedReason),
    regen: regenOperation ? { operationId: regenOperation } : null,
    pending: pendingOf(v.pending),
  };
}

/** Данные хода из `ContentDraft.data`; не той формы - без целей. */
export function readReviseData(data: unknown): ReviseData {
  const d = isRecord(data) ? data : {};
  return { items: Array.isArray(d.items) ? d.items.map(itemOf) : [] };
}

/** Данные хода в `ContentDraft.data`: элемент не той формы уходит назад как был прочитан. */
export const reviseDataJson = (data: ReviseData): Prisma.InputJsonValue =>
  ({
    items: data.items.map((item) => ('broken' in item ? item.broken : item)),
  }) as unknown as Prisma.InputJsonValue;

/** Копия данных с правкой одной цели. */
export const withReviseItem = (
  data: ReviseData,
  index: number,
  patch: Partial<ReviseItem>,
): ReviseData => ({
  items: data.items.map((item, i) => (i === index ? { ...item, ...patch } : item)),
});

/** Отпечаток предложения: `expectedPrint` «Accept» - им же сверяется, что редактор видел его. */
export function afterPrint(item: Pick<ReviseItem, 'target' | 'after'>): string | null {
  if (item.after === null) return null;
  return item.target.kind === 'analysis'
    ? blockPrint(item.after)
    : fieldPrint(typeof item.after === 'string' ? item.after : null);
}
