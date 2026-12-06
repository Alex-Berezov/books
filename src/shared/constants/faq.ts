import type { FaqItemStatus, Prisma } from '@prisma/client';

/**
 * Пар FAQ на версию не больше двенадцати (`product.md` §9; решение арбитра `F09 | F09-7a` Q9):
 * держат ручное добавление (13-я пара — 409), ход `faq_write` и публичная выдача (`take`).
 */
export const FAQ_ITEMS_MAX = 12;

/** Ключей ядра у одной пары: запросы раздела `main_faq`, которые она закрывает. */
export const FAQ_ITEM_KEYWORDS_MAX = 50;

/**
 * Порядок пар версии: позиция, при равенстве — id (решение арбитра `F09 | F09-7a` Q8). Один на
 * админку, публичный обзор и пересчёт покрытия `main_faq`. Изменяемый массив, а не `as const`:
 * `orderBy` Prisma не принимает кортеж только для чтения.
 */
export const FAQ_ITEM_ORDER: Prisma.FaqItemOrderByWithRelationInput[] = [
  { position: 'asc' },
  { id: 'asc' },
];

/**
 * Отказ правки и отметки «прочитано» черновой пары модели (`llm` + `draft`), пока ход `faq_write`
 * версии строится: его шаг записи заменит такие пары, и правка пропала бы молча (решение арбитра
 * `F09 | F09-7b` круг 3).
 */
export const SEO_FAQ_RUN_BUILDING = 'SEO_FAQ_RUN_BUILDING';

/** Наружу (обзор книги, покрытие `main_faq`) выходят только пары, отмеченные редактором «прочитано». */
export const FAQ_PUBLIC_STATUS = 'read' satisfies FaqItemStatus;
