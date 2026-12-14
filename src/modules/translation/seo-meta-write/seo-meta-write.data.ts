import { Prisma } from '@prisma/client';
import { isRecord } from '../../../shared/prisma/json-record.util';
import { oneOf, stringOf } from '../draft-quality/draft-record';

/**
 * Данные хода «Generate meta from core» в `ContentDraft.data` (`F09-6`, `tech.md` §7; решение
 * `F09 | F09-6` Q3): описание версии по ключам `main_description`, затем мета главной по ключам
 * `main_meta` по новому описанию (`F09-9` п.7b). Одна задача — один шаг; ответ модели сохраняется до следующего шага, обрыв
 * не оплачивает вызов дважды. Ход ничего не пишет в версию: результат — предложение, редактор
 * принимает его в форму версии и сохраняет сам (Q2).
 */

/**
 * Шаги хода по порядку; номер шага — место в этом списке + 1. Сначала описание, мета — по нему
 * (`F09-9` п.7b, предложение промптов, слово владельца D8).
 */
export const SEO_META_STEPS = ['description', 'meta'] as const;
export type SeoMetaStepName = (typeof SEO_META_STEPS)[number];

/**
 * `skipped` — раздел ядра шага пуст, модель не звалась (решение `F09 | F09-6` Q9); `failed` — ответ
 * модели не по форме или длине после замечаний (Q12). В обоих случаях поле шага в предложении
 * остаётся `null`, ход идёт к следующему шагу.
 */
export type SeoMetaStepStatus = 'pending' | 'done' | 'skipped' | 'failed';

export interface SeoMetaStep {
  name: SeoMetaStepName;
  status: SeoMetaStepStatus;
  /** Код пометки: `no_keywords` — раздел ядра пуст; `no_source` — у описания нет опоры; `meta_only` — ход только меты; `SEO_META_INVALID_RESPONSE` — шаг упал. */
  note: string | null;
}

/** Предложение хода: поля, которые редактор принимает в форму версии (только эти, тема №3). */
export interface SeoMetaProposal {
  metaTitle: string | null;
  metaDescription: string | null;
  /** Описание версии простым текстом, абзацы через пустую строку. */
  description: string | null;
}

export interface SeoMetaData {
  /** Следующий шаг (1…2); `SEO_META_STEPS.length + 1` — ход закончен. */
  step: number;
  steps: SeoMetaStep[];
  proposal: SeoMetaProposal;
  /** Факт трат хода на модель (USD строкой). */
  costUsd: string;
}

/** Пометка шага: раздел ядра пуст, модель не звалась. */
export const SEO_META_NO_KEYWORDS_NOTE = 'no_keywords';

/**
 * Пометка шага описания: у версии нет ни описания, ни пересказа — опоры нет, модель не звалась (Q13).
 * Ручная копия — `books-front/components/admin/books/SeoTab/seoMeta.utils.ts` (`NO_SOURCE_NOTE`).
 */
export const SEO_META_NO_SOURCE_NOTE = 'no_source';

/**
 * Пометка шага описания у хода «только мета» (README `F09` D9, решение `F09 | F09-9 п.7b` 5а): появилось
 * аудио — перегенерируется только мета, опора — сохранённое описание версии.
 * Ручная копия — `books-front/components/admin/books/SeoTab/seoMeta.utils.ts` (`META_ONLY_NOTE`).
 */
export const SEO_META_ONLY_NOTE = 'meta_only';

export const emptySeoMetaData = (): SeoMetaData => ({
  step: 1,
  steps: SEO_META_STEPS.map((name) => ({ name, status: 'pending', note: null })),
  proposal: { metaTitle: null, metaDescription: null, description: null },
  costUsd: '0',
});

/** Данные хода «только мета»: описание пропущено с `meta_only`, ход начинается с меты. */
export const metaOnlySeoMetaData = (): SeoMetaData =>
  withMetaStepDone(emptySeoMetaData(), 'description', 'skipped', {}, SEO_META_ONLY_NOTE);

/** Статусы шага: **тот** список — чтение `data` и enum контракта (`SeoMetaWriteStepResponseDto`). */
export const SEO_META_STEP_STATUSES: readonly SeoMetaStepStatus[] = [
  'pending',
  'done',
  'skipped',
  'failed',
];

function isStep(v: unknown): v is SeoMetaStep {
  return (
    isRecord(v) &&
    oneOf(SEO_META_STEPS, v.name) !== null &&
    oneOf(SEO_META_STEP_STATUSES, v.status) !== null
  );
}

/** Данные строки хода; не той формы — пустые на шаге 1. */
export function readSeoMetaData(raw: unknown): SeoMetaData {
  if (!isRecord(raw)) return emptySeoMetaData();
  const d = raw;
  if (
    !Number.isInteger(d.step) ||
    !Array.isArray(d.steps) ||
    !d.steps.every(isStep) ||
    typeof d.costUsd !== 'string'
  ) {
    return emptySeoMetaData();
  }
  const p = isRecord(d.proposal) ? d.proposal : {};
  return {
    step: d.step as number,
    steps: d.steps.map((s) => ({ name: s.name, status: s.status, note: stringOf(s.note) })),
    proposal: {
      metaTitle: stringOf(p.metaTitle),
      metaDescription: stringOf(p.metaDescription),
      description: stringOf(p.description),
    },
    costUsd: d.costUsd,
  };
}

export const seoMetaDataJson = (data: SeoMetaData): Prisma.InputJsonValue =>
  data as unknown as Prisma.InputJsonValue;

/** Имя шага по номеру; номер вне хода — `null`. */
export const seoMetaStepName = (step: number): SeoMetaStepName | null =>
  SEO_META_STEPS[step - 1] ?? null;

/** Шаг `name` закрыт; следующий — по порядку. */
export function withMetaStepDone(
  data: SeoMetaData,
  name: SeoMetaStepName,
  status: Exclude<SeoMetaStepStatus, 'pending'>,
  patch: Partial<SeoMetaData> = {},
  note: string | null = null,
): SeoMetaData {
  return {
    ...data,
    ...patch,
    step: SEO_META_STEPS.indexOf(name) + 2,
    steps: data.steps.map((s) => (s.name === name ? { ...s, status, note } : s)),
  };
}

/** Трата вызова в данные хода. */
export const addMetaCost = (data: SeoMetaData, usd: Prisma.Decimal): string =>
  new Prisma.Decimal(data.costUsd).add(usd).toString();
