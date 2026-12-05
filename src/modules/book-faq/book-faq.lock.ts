import type { Prisma } from '@prisma/client';

// Пространство имён двухаргументного `pg_advisory_xact_lock`; занятые — в перечне у `RECHECK_SCAN_LOCK_KEY`
// (`rights-recheck-scheduler.service.ts`).
const BOOK_FAQ_LOCK_NAMESPACE = 831_427_009;

// Явные границы (`L-020`): писатель, дождавшийся замка, не должен падать P2028 на дефолтных 5 секундах.
export const BOOK_FAQ_TX_OPTIONS = { timeout: 30_000, maxWait: 10_000 } as const;

/**
 * Замок пар FAQ версии на транзакции: добавление (счёт до предела и позиция в конец), удаление
 * с уплотнением позиций, порядок и запись хода `faq_write` идут в одну очередь, поэтому предел 12
 * и плотные позиции не считаются по устаревшему снимку.
 */
export async function lockBookFaq(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  bookVersionId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT true AS locked
    FROM pg_advisory_xact_lock(${BOOK_FAQ_LOCK_NAMESPACE}::int4, hashtext(${bookVersionId}::text))`;
}
