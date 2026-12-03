import type { Prisma } from '@prisma/client';

/**
 * Транзакции записи сборки и группового действия: запись тысяч строк не укладывается в 5 с
 * по умолчанию, а групповое действие ждёт замка ядра (L-020).
 */
export const SEO_CORE_TX = { timeout: 30_000, maxWait: 10_000 };

/**
 * Замок ядра версии (`L-019`, решение `F09 | F09-3` Q10): ядро создаётся при первой записи, его строка
 * берётся `FOR UPDATE` первым шагом каждого писателя — ручное добавление, правка, групповое действие
 * и запись сборки. Потолок строк и закреплённые строки `main_meta` читаются уже под замком: два
 * параллельных писателя встают в очередь, а не считают по одному снимку.
 */
export async function lockSeoCore(
  tx: Prisma.TransactionClient,
  versionId: string,
): Promise<{ id: string }> {
  const core = await tx.seoCore.upsert({
    where: { bookVersionId: versionId },
    create: { bookVersionId: versionId },
    update: {},
    select: { id: true },
  });
  await lockCoreRow(tx, core.id);
  return core;
}

/**
 * Замок существующего ядра версии — для пересчёта отметок покрытия (`SeoUsageService`): ядра нет —
 * `null`, пересчёт его не создаёт. Тот же `FOR UPDATE`, что у писателей ядра.
 */
export async function lockExistingSeoCore(
  tx: Prisma.TransactionClient,
  versionId: string,
): Promise<{ id: string } | null> {
  const core = await tx.seoCore.findUnique({
    where: { bookVersionId: versionId },
    select: { id: true },
  });
  if (core) await lockCoreRow(tx, core.id);
  return core;
}

async function lockCoreRow(tx: Prisma.TransactionClient, coreId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "SeoCore" WHERE "id" = ${coreId} FOR UPDATE`;
}
