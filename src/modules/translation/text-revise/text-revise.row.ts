import { ContentDraft, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { DRAFT_TX_OPTIONS } from '../content-draft/content-draft.constants';
import { readReviseData, ReviseData, reviseDataJson } from './text-revise.data';

/**
 * Строка хода «Revise» под замком (`F10-1`, решение арбитра `F10 | F10-1` В1): старт дописывает
 * цели, задачи целей пишут свои итоги, «Accept» и «Discard» - решения, и все эти записи идут под
 * `SELECT … FOR UPDATE` строки: цели одной строки не теряют чужих записей.
 */

export const TEXT_REVISE_KIND = 'text_revise' as const;

export type LockedRow = { row: ContentDraft; data: ReviseData };

/** Строка хода под `FOR UPDATE` в транзакции `tx`; нет строки или она не этого вида - `null`. */
export async function lockedRow(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<LockedRow | null> {
  await tx.$queryRaw`SELECT "id" FROM "ContentDraft" WHERE "id" = ${id} FOR UPDATE`;
  const row = await tx.contentDraft.findUnique({ where: { id } });
  if (!row || row.kind !== TEXT_REVISE_KIND) return null;
  return { row, data: readReviseData(row.data) };
}

/** Запись данных строки тем же `tx`. */
export async function saveRow(
  tx: Prisma.TransactionClient,
  id: string,
  data: ReviseData,
): Promise<void> {
  await tx.contentDraft.update({ where: { id }, data: { data: reviseDataJson(data) } });
}

/**
 * Правка данных строки под замком своей транзакцией: `fn` вернул `null` - не писать. Строки нет -
 * `null`; иначе - данные после правки (или прежние).
 */
export async function mutateRow(
  prisma: PrismaService,
  id: string,
  fn: (current: LockedRow) => ReviseData | null,
): Promise<ReviseData | null> {
  return prisma.$transaction(async (tx) => {
    const current = await lockedRow(tx, id);
    if (!current) return null;
    const next = fn(current);
    if (next) await saveRow(tx, id, next);
    return next ?? current.data;
  }, DRAFT_TX_OPTIONS);
}
