import { Prisma, SeoKeywordOrigin, SeoVolumeTier } from '@prisma/client';
import type { SeoModelVerdict } from '../../seo-core/seo-distribute';
import type { SeoVolumeSource } from '../../seo-core/providers/seo-providers.config';
import type { SeoGscHit } from '../../seo-core/seo-gsc';
import { SEO_VOLUME_REGION_FAILED_NOTE } from './seo-core-write.constants';
import { isRecord } from '../../../shared/prisma/json-record.util';

/**
 * Данные хода «Build SEO core» в `ContentDraft.data` (`F09-3`, `tech.md` §4). Одна задача — один шаг:
 * затравка → расширение → чистка → частота → разметка пакетами → запись. Оплаченное (ответ модели,
 * ответ DataForSEO) сохраняется в данных до следующего шага: обрыв не оплачивает вызов дважды.
 * Расширение (`F09-4`) — до трёх задач: модель, затем GSC, затем подсказки DataForSEO; выключенный
 * источник закрывается без запроса.
 */

/** Шаги хода по порядку (`tech.md` §4); номер шага — место в этом списке + 1. */
export const SEO_WRITE_STEPS = ['seed', 'expand', 'clean', 'volume', 'classify', 'write'] as const;
export type SeoWriteStepName = (typeof SEO_WRITE_STEPS)[number];

/** `skipped` — шаг без провайдера (частота: `tier` берёт разметка моделью, `tech.md` §4 шаг 4). */
export type SeoWriteStepStatus = 'pending' | 'done' | 'skipped';

export interface SeoWriteStep {
  name: SeoWriteStepName;
  status: SeoWriteStepStatus;
  /**
   * Итог шага числом: фраз затравки, фраз расширения, строк к разметке, измеренных, размеченных,
   * записанных.
   */
  count: number | null;
  /**
   * Пометки шага кодами через запятую (`F09-4`): `suggestions_ceiling`, `volume_none_fit`,
   * `volume_recent` — мерили меньше 90 дней назад, `volume_no_region` — у языка нет региона
   * DataForSEO (ключи есть), `volume_partial` — часть не спрошена (потолок U6 или отказ позднего куска), `volume_region_failed:<страна>`,
   * `volume_provider_failed` — удачный шаг; `SEO_PROVIDER_FAILED:<GSC|DataForSEO>` — отказ провайдера, шаг не прошёл
   * (сбрасывается `withStepDone`).
   */
  note?: string | null;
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
  /** Ответ расширения моделью до чистки: оплачен, ждёт шага 3. */
  expanded: string[] | null;
  /** Подсказки DataForSEO (`F09-4`): `null` — ещё не спрашивали; выключен или пропущен — `[]`. */
  suggested: string[] | null;
  /** GSC спрошен (или выключен) в этом расширении. */
  gscDone: boolean;
  /** Запросы GSC по страницам версии; `null` — GSC выключен (колонки и `gscSyncedAt` не трогаются). */
  gsc: SeoGscHit[] | null;
  /** Когда спросили GSC (ISO; `F09 | F09-8` R3, R10); ход до F09-8 — `null`. */
  gscAt: string | null;
  /** Частота DataForSEO по `normalized` (`F09-4`); `null` — провайдер выключен, частоту не трогаем. */
  volumes: Record<string, number | null> | null;
  /** Пакетов разметки всего и сделано. */
  batches: number;
  batchesDone: number;
  /** Факт трат хода на модель (USD, строкой без потери точности). */
  costUsd: string;
  /** Факт трат DataForSEO (`F09-4`, Q7): вне учёта LLM, под потолком U6. */
  providerCostUsd: string;
}

export const emptySeoWriteData = (): SeoWriteData => ({
  step: 1,
  steps: SEO_WRITE_STEPS.map((name) => ({ name, status: 'pending', count: null })),
  rows: [],
  expanded: null,
  suggested: null,
  gscDone: false,
  gsc: null,
  gscAt: null,
  volumes: null,
  batches: 0,
  batchesDone: 0,
  costUsd: '0',
  providerCostUsd: '0',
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
    // Ход, размеченный до F09-4, мог сохранить `main_meta` модели (тогда раздел был в списке):
    // теперь это раздел без места — пятёрку даёт только правило 7 (R3; ревью F09-4 круг 6).
    rows: d.rows.map((r) =>
      r.model && (r.model.target as string | null) === 'main_meta'
        ? { ...r, model: { ...r.model, target: null } }
        : r,
    ),
    expanded: Array.isArray(d.expanded) ? d.expanded : null,
    suggested: Array.isArray(d.suggested) ? d.suggested : null,
    gscDone: d.gscDone === true,
    gsc: Array.isArray(d.gsc) ? d.gsc : null,
    gscAt: typeof d.gscAt === 'string' ? d.gscAt : null,
    volumes: isRecord(d.volumes) ? d.volumes : null,
    batches: Number.isInteger(d.batches) ? (d.batches as number) : 0,
    batchesDone: Number.isInteger(d.batchesDone) ? (d.batchesDone as number) : 0,
    costUsd: d.costUsd,
    providerCostUsd: typeof d.providerCostUsd === 'string' ? d.providerCostUsd : '0',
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
    // Пометка паузы (отказ провайдера, потолок) к закрытому шагу не относится: сбрасывается здесь,
    // своя пометка удачного шага ставится после (`withStepNote`) — ревью F09-4 круг 1.
    steps: data.steps.map((s) => (s.name === name ? { ...s, status, count, note: null } : s)),
  };
}

/** Трата вызова в данные хода. */
export const addCost = (data: SeoWriteData, usd: Prisma.Decimal): string =>
  new Prisma.Decimal(data.costUsd).add(usd).toString();

/**
 * Что записать в `SeoCore.volumeSource` (решение `F09 | F09-4 круг 2` V1): шаг частоты пропущен
 * (провайдер выключен) — `estimate`; пришло хоть одно число — `dataforseo`; иначе (бюджет кончился,
 * ни одного числа) — `null`, прежнее значение остаётся.
 */
export function volumeSourceOf(data: SeoWriteData): SeoVolumeSource | null {
  if (data.steps.find((s) => s.name === 'volume')?.status === 'skipped') return 'estimate';
  const numbers = Object.values(data.volumes ?? {}).some((v) => v !== null);
  return numbers ? 'dataforseo' : null;
}

/** Шаг частоты закрыт без одной из стран языка: сумма занижена (решение `F09 | F09-8` R5). */
export const hasFailedRegion = (data: SeoWriteData): boolean =>
  data.steps.some((s) => s.name === 'volume' && s.note?.includes(SEO_VOLUME_REGION_FAILED_NOTE));

/** Трата DataForSEO в данные хода. */
export const addProviderCost = (data: SeoWriteData, usd: Prisma.Decimal): string =>
  new Prisma.Decimal(data.providerCostUsd).add(usd).toString();

/** Пометка шага `name` кодом, без смены статуса и номера шага. */
export function withStepNote(
  data: SeoWriteData,
  name: SeoWriteStepName,
  note: string | null,
): SeoWriteData {
  return { ...data, steps: data.steps.map((s) => (s.name === name ? { ...s, note } : s)) };
}
