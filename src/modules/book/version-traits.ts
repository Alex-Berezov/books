import { Prisma } from '@prisma/client';
import { ANALYSES_WITH_CORE_COUNT, SUMMARIES_WITH_TEXT_COUNT } from './book-card';

/**
 * Что версия даёт на сайте (`F09-9` п.7b, решение `F09 | F09-9 п.7b` 4а, 8; README `F09` D9): один
 * расчёт на ход «Generate meta from core» и шаблон меты без ядра. Читалка — текстовая версия с главами
 * (как `hasReader` правила ключей ядра), аудио — версия с аудиоглавами, пересказ и анализ — те же
 * счётчики, что у карточек и карты сайта (`SUMMARIES_WITH_TEXT_COUNT`, `ANALYSES_WITH_CORE_COUNT`).
 */
export const VERSION_TRAITS_COUNT = {
  select: {
    chapters: true,
    audioChapters: true,
    summaries: SUMMARIES_WITH_TEXT_COUNT,
    analyses: ANALYSES_WITH_CORE_COUNT,
  },
} as const satisfies Prisma.BookVersionCountOutputTypeDefaultArgs;

/** Поля версии под `versionTraits`: в `select` или `include` выборки версии. */
export const VERSION_TRAITS_SELECT = {
  type: true,
  _count: VERSION_TRAITS_COUNT,
} as const satisfies Prisma.BookVersionSelect;

export interface VersionTraits {
  hasReader: boolean;
  hasAudio: boolean;
  hasSummary: boolean;
  hasAnalysis: boolean;
}

type TraitsRow = Prisma.BookVersionGetPayload<{ select: typeof VERSION_TRAITS_SELECT }>;

export function versionTraits(row: TraitsRow): VersionTraits {
  return {
    hasReader: row.type === 'text' && row._count.chapters > 0,
    hasAudio: row._count.audioChapters > 0,
    hasSummary: row._count.summaries > 0,
    hasAnalysis: row._count.analyses > 0,
  };
}

/**
 * «Бесплатно» обещается, только если на сайте есть что читать или слушать (решение `F09 | F09-9 п.7b`
 * 4а): у версии-ссылки (`referral`) без глав и аудио на сайте нечего взять бесплатно.
 */
export const isFreeOnSite = (traits: VersionTraits): boolean => traits.hasReader || traits.hasAudio;
