import type { Prisma } from '@prisma/client';
import { FAQ_ITEM_ORDER, FAQ_ITEMS_MAX } from '../../shared/constants/faq';

type Tx = Prisma.TransactionClient;

/**
 * Пары, которые заменяет шаг записи хода `faq_write` (Q2): черновики модели. Одно условие на запись
 * (`writeLlmDrafts`) и на отказ их правки во время хода (`BookFaqService`, F09-7b круг 3).
 */
export const LLM_DRAFT = { origin: 'llm', status: 'draft' } as const satisfies Pick<
  Prisma.FaqItemWhereInput,
  'origin' | 'status'
>;

/** Пара хода `faq_write` к записи черновиком. */
export interface FaqDraftInput {
  question: string;
  answer: string;
  isSpoiler: boolean;
  keywordIds: readonly string[];
}

/** Итог записи хода: `index` — номер пары во входном списке. */
export interface FaqDraftWriteResult {
  written: number;
  rejected: Array<{ index: number; reason: 'NO_KEYWORDS' | 'LIMIT_FULL' }>;
}

/**
 * Из `keywordIds` — те, что сейчас строки ядра этой версии в разделе `main_faq` (решение арбитра
 * `F09 | F09-7a` Q10). Общая проверка ключей для ручных пар (`BookFaqService`) и хода `faq_write`.
 */
export async function ownFaqKeywordIds(
  tx: Pick<Tx, 'seoKeyword'>,
  bookVersionId: string,
  keywordIds: readonly string[],
): Promise<Set<string>> {
  const ids = [...new Set(keywordIds)];
  if (ids.length === 0) return new Set();
  const found = await tx.seoKeyword.findMany({
    where: { id: { in: ids }, target: 'main_faq', core: { bookVersionId } },
    select: { id: true },
    take: ids.length,
  });
  return new Set(found.map((k) => k.id));
}

/** Сколько пар у версии и какая позиция следующая «в конец». */
export async function faqTail(
  tx: Pick<Tx, 'faqItem'>,
  bookVersionId: string,
): Promise<{ count: number; nextPosition: number }> {
  const agg = await tx.faqItem.aggregate({
    where: { bookVersionId },
    _count: { _all: true },
    _max: { position: true },
  });
  return { count: agg._count._all, nextPosition: (agg._max.position ?? -1) + 1 };
}

/** Плотные позиции 0..n-1 в порядке `orderedIds`; пишутся только сдвинутые строки. */
export async function renumberFaqItems(
  tx: Pick<Tx, 'faqItem'>,
  rows: ReadonlyArray<{ id: string; position: number }>,
  orderedIds: readonly string[],
): Promise<void> {
  const positionOf = new Map(rows.map((r) => [r.id, r.position]));
  for (const [index, itemId] of orderedIds.entries()) {
    if (positionOf.get(itemId) === index) continue;
    await tx.faqItem.update({ where: { id: itemId }, data: { position: index } });
  }
}

/** Уплотнить позиции пар версии в порядке `FAQ_ITEM_ORDER` (после удаления). */
export async function compactFaqPositions(
  tx: Pick<Tx, 'faqItem'>,
  bookVersionId: string,
): Promise<void> {
  const rest = await tx.faqItem.findMany({
    where: { bookVersionId },
    select: { id: true, position: true },
    orderBy: FAQ_ITEM_ORDER,
    take: FAQ_ITEMS_MAX,
  });
  await renumberFaqItems(
    tx,
    rest,
    rest.map((r) => r.id),
  );
}

/**
 * Единственная запись пар хода `faq_write` (`F09-7a`, решение арбитра `F09 | F09-7a` Q9, Q10).
 * Зовётся внутри транзакции, где вызывающий уже взял `lockBookFaq`. Прежние черновики модели
 * (`llm` + `draft`) снимаются, позиции оставшихся уплотняются; у каждой новой пары остаются только
 * ключи `main_faq` своей версии — пара без них не пишется (`NO_KEYWORDS`), сверх предела версии
 * с учётом оставшихся — тоже (`LIMIT_FULL`). Остальные встают в конец черновиками модели.
 */
export async function writeLlmDrafts(
  tx: Prisma.TransactionClient,
  bookVersionId: string,
  pairs: readonly FaqDraftInput[],
): Promise<FaqDraftWriteResult> {
  await tx.faqItem.deleteMany({ where: { bookVersionId, ...LLM_DRAFT } });
  await compactFaqPositions(tx, bookVersionId);
  const tail = await faqTail(tx, bookVersionId);
  const own = await ownFaqKeywordIds(
    tx,
    bookVersionId,
    pairs.flatMap((p) => p.keywordIds),
  );

  const rejected: FaqDraftWriteResult['rejected'] = [];
  const data: Prisma.FaqItemCreateManyInput[] = [];
  for (const [index, pair] of pairs.entries()) {
    const keywordIds = [...new Set(pair.keywordIds.filter((id) => own.has(id)))];
    if (keywordIds.length === 0) {
      rejected.push({ index, reason: 'NO_KEYWORDS' });
      continue;
    }
    if (tail.count + data.length >= FAQ_ITEMS_MAX) {
      rejected.push({ index, reason: 'LIMIT_FULL' });
      continue;
    }
    data.push({
      bookVersionId,
      position: tail.nextPosition + data.length,
      question: pair.question,
      answer: pair.answer,
      isSpoiler: pair.isSpoiler,
      status: 'draft',
      origin: 'llm',
      keywordIds,
    });
  }
  if (data.length > 0) await tx.faqItem.createMany({ data });
  return { written: data.length, rejected };
}
