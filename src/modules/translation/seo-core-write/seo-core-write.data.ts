import { Prisma, SeoKeywordOrigin, SeoVolumeTier } from '@prisma/client';
import type { SeoModelVerdict } from '../../seo-core/seo-distribute';

/**
 * Данные хода «Build SEO core» в `ContentDraft.data` (`F09-3`, `tech.md` §4). Одна задача — один шаг:
 * затравка → расширение → чистка → частота → разметка пакетами → запись. Оплаченное (ответ модели)
 * сохраняется в данных до следующего шага: обрыв не оплачивает вызов дважды.
 */

/** Шаги хода по порядку (`tech.md` §4); номер шага — место в этом списке + 1. */
export const SEO_WRITE_STEPS = ['seed', 'expand', 'clean', 'volume', 'classify', 'write'] as const;
export type SeoWriteStepName = (typeof SEO_WRITE_STEPS)[number];

/** `skipped` — шаг без провайдера (частота: `tier` берёт разметка моделью, `tech.md` §4 шаг 4). */
export type SeoWriteStepStatus = 'pending' | 'done' | 'skipped';

export interface SeoWriteStep {
  name: SeoWriteStepName;
  status: SeoWriteStepStatus;
  /** Итог шага числом: фраз затравки, фраз модели, строк к разметке, размеченных, записанных. */
  count: number | null;
}

/** Строка сборки: фраза, откуда, оценка частоты и ответ модели (после разметки). */
export interface SeoWriteRow {
  phrase: string;
  normalized: string;
  origin: SeoKeywordOrigin;
  tier: SeoVolumeTier | null;
  /** Нет названия, автора и имени сущности: модель проверяет на чужое произведение (шаг 3). */
  check: boolean;
  /** Строка идёт к модели (не пиратская и не «читать онлайн» без читалки). */
  classify: boolean;
  model: SeoModelVerdict | null;
}

export interface SeoWriteData {
  /** Следующий шаг (1…6); `SEO_WRITE_STEPS.length + 1` — ход записан. */
  step: number;
  steps: SeoWriteStep[];
  rows: SeoWriteRow[];
  /** Ответ расширения до чистки: оплачен, ждёт шага 3. */
  expanded: string[] | null;
  /** Пакетов разметки всего и сделано. */
  batches: number;
  batchesDone: number;
  /** Факт трат хода (USD, строкой без потери точности). */
  costUsd: string;
}

export const emptySeoWriteData = (): SeoWriteData => ({
  step: 1,
  steps: SEO_WRITE_STEPS.map((name) => ({ name, status: 'pending', count: null })),
  rows: [],
  expanded: null,
  batches: 0,
  batchesDone: 0,
  costUsd: '0',
});

/** Данные строки хода; не той формы (снятый вид, ручная правка базы) — пустые на шаге 1. */
export function readSeoWriteData(raw: unknown): SeoWriteData {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return emptySeoWriteData();
  const d = raw as Partial<SeoWriteData>;
  if (
    !Number.isInteger(d.step) ||
    !Array.isArray(d.steps) ||
    !Array.isArray(d.rows) ||
    typeof d.costUsd !== 'string'
  ) {
    return emptySeoWriteData();
  }
  return {
    step: d.step as number,
    steps: d.steps,
    rows: d.rows,
    expanded: Array.isArray(d.expanded) ? d.expanded : null,
    batches: Number.isInteger(d.batches) ? (d.batches as number) : 0,
    batchesDone: Number.isInteger(d.batchesDone) ? (d.batchesDone as number) : 0,
    costUsd: d.costUsd,
  };
}

export const seoWriteDataJson = (data: SeoWriteData): Prisma.InputJsonValue =>
  data as unknown as Prisma.InputJsonValue;

/** Имя шага по номеру; номер вне хода — `null`. */
export const seoStepName = (step: number): SeoWriteStepName | null =>
  SEO_WRITE_STEPS[step - 1] ?? null;

/** Шаг `name` закончен с итогом `count`; следующий шаг — `next` (по умолчанию следующий по порядку). */
export function withStepDone(
  data: SeoWriteData,
  name: SeoWriteStepName,
  status: Exclude<SeoWriteStepStatus, 'pending'>,
  count: number | null,
  patch: Partial<SeoWriteData> = {},
): SeoWriteData {
  return {
    ...data,
    ...patch,
    step: SEO_WRITE_STEPS.indexOf(name) + 2,
    steps: data.steps.map((s) => (s.name === name ? { ...s, status, count } : s)),
  };
}

/** Трата вызова в данные хода. */
export const addCost = (data: SeoWriteData, usd: Prisma.Decimal): string =>
  new Prisma.Decimal(data.costUsd).add(usd).toString();
