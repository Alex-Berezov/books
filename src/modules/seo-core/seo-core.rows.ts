import { Prisma } from '@prisma/client';
import type { SeoPlacement } from './seo-distribute';
import type { SeoGscHit } from './seo-gsc';

/**
 * Запись строк ядра, общая у сборки (`SeoCoreService.writeBuild`) и еженедельной подтяжки GSC
 * (`SeoGscSyncService`, `F09-8`): колонки GSC и сверка сущностей раскладки под замком ядра.
 */

/** Ответ GSC, запрошенный в `at`, не старше записанного в ядро; читается под замком ядра. */
export async function isGscNewer(
  tx: Prisma.TransactionClient,
  coreId: string,
  at: Date,
): Promise<boolean> {
  const { gscSyncedAt } = await tx.seoCore.findUniqueOrThrow({
    where: { id: coreId },
    select: { gscSyncedAt: true },
  });
  return gscSyncedAt === null || gscSyncedAt <= at;
}

/** Позиция GSC строки ядра: одна у вставки и у обновления, округляет база по `Decimal(6,2)` (`T244`). */
const gscPositionOf = (hit: SeoGscHit) => new Prisma.Decimal(hit.position);

/** Колонки GSC новой строки ядра (`F09-4`). */
export const gscColumns = (hit: SeoGscHit) => ({
  gscImpressions: hit.impressions,
  gscClicks: hit.clicks,
  gscPosition: gscPositionOf(hit),
});

/**
 * Колонки GSC строк ядра одной записью (L-020): значения у строк разные — `UPDATE … FROM unnest(...)`.
 * Закреплённые строки входят (`product.md` §3). Строка без запроса GSC получает пустые колонки:
 * прошлые показы устарели (решение `F09 | F09-8` Q10). Зовётся только после удачного ответа GSC.
 * Позиция - та же `gscPositionOf`, что во вставке, строкой без `toFixed` (`T244`, `LEGACY-520`).
 */
export async function writeGscColumns(
  tx: Prisma.TransactionClient,
  existing: ReadonlyArray<{ id: string; normalized: string }>,
  gscBy: ReadonlyMap<string, SeoGscHit>,
): Promise<void> {
  if (existing.length === 0) return;
  const ids = existing.map((row) => row.id);
  const hits = existing.map((row) => gscBy.get(row.normalized) ?? null);
  const impressions = hits.map((h) => h?.impressions ?? null);
  const clicks = hits.map((h) => h?.clicks ?? null);
  const positions = hits.map((h) => (h === null ? null : gscPositionOf(h).toString()));
  await tx.$executeRaw`
      UPDATE "SeoKeyword" AS k
      SET "gscImpressions" = v.impressions, "gscClicks" = v.clicks, "gscPosition" = v.position
      FROM unnest(${ids}::text[], ${impressions}::int[], ${clicks}::int[], ${positions}::numeric[])
        AS v(id, impressions, clicks, position)
      WHERE k."id" = v.id`;
}

/**
 * Раскладка с сущностями, сверенными под замком ядра по своим id (не по выборке с пределом: у версии
 * больше 500 сущностей живая не должна выпасть, ревью F09-3 круг 2).
 */
export async function withLiveEntities(
  tx: Prisma.TransactionClient,
  versionId: string,
  placed: readonly SeoPlacement[],
): Promise<SeoPlacement[]> {
  const referenced = [
    ...new Set(
      placed.flatMap((place) => (place.worldEntityId === null ? [] : [place.worldEntityId])),
    ),
  ];
  const visible = new Set(
    referenced.length === 0
      ? []
      : (
          await tx.bookWorldEntity.findMany({
            where: { id: { in: referenced }, bookVersionId: versionId, isVisible: true },
            select: { id: true },
          })
        ).map((e) => e.id),
  );
  return placed.map((place) => withLiveEntity(place, visible));
}

/**
 * Место с сущностью, которой под замком ядра уже нет среди видимых (удалили или скрыли за время
 * хода): `world` с «нет страницы» (Q5) — запрос не теряется и не падает на внешнем ключе.
 */
function withLiveEntity(place: SeoPlacement, visible: ReadonlySet<string>): SeoPlacement {
  if (place.worldEntityId === null || visible.has(place.worldEntityId)) return place;
  return { ...place, target: 'world', worldEntityId: null, noPage: true };
}
