import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { GscClient } from './providers/gsc.client';
import { pause, SeoProviderError } from './providers/provider-http';
import { type GscCredentials, SeoProvidersConfig } from './providers/seo-providers.config';
import { SEO_CORE_MAX_KEYWORDS, SEO_GSC_PHRASES_MAX, SEO_GSC_ROWS_MAX } from './seo-core.limits';
import { lockExistingSeoCore, SEO_CORE_TX } from './seo-core.lock';
import { gscColumns, isGscNewer, withLiveEntities, writeGscColumns } from './seo-core.rows';
import { SeoCoreService } from './seo-core.service';
import { distributeSeoCore } from './seo-distribute';
import { rankedGscHits } from './seo-gsc';
import { SeoUsageService } from './seo-usage.service';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Как часто обновляются запросы GSC одной версии (`product.md` §8). */
export const SEO_GSC_SYNC_EVERY_MS = 7 * DAY_MS;
/** Версий за проход и пауза между ними: порция под квоту API. */
export const SEO_GSC_SYNC_BATCH = 10;
export const SEO_GSC_SYNC_PAUSE_MS = 2_000;
/** Отказов подряд, после которых проход кончается: отвечает не версия, а сам GSC. */
export const SEO_GSC_SYNC_MAX_FAILURES = 3;
/**
 * Отказавшая версия ждёт сутки: её `gscSyncedAt` не сдвинут, и без отсрочки она стояла бы первой
 * в каждом проходе. Отсрочка в памяти процесса — перезапуск лишь повторит попытку.
 */
export const SEO_GSC_SYNC_RETRY_MS = DAY_MS;

/**
 * Еженедельная подтяжка GSC (`F09-8`; `tech.md` §9): опубликованные версии с собранным ядром (решение
 * `F09 | F09-8` Q6), давно не обновлявшиеся — первыми. Прежним строкам меняются только колонки GSC,
 * новые запросы раскладываются правилами кода без модели (Q7). `writeBuild` не подходит: он
 * раскладывает заново все незакреплённые строки без ответа модели и пишет `builtAt`, `lastCostUsd`.
 */
@Injectable()
export class SeoGscSyncService {
  private readonly logger = new Logger(SeoGscSyncService.name);
  private readonly retryAt = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly providers: SeoProvidersConfig,
    private readonly gsc: GscClient,
    private readonly seoCore: SeoCoreService,
    private readonly seoUsage: SeoUsageService,
  ) {}

  /** Один проход; сколько версий обновлено. GSC выключен — ни запросов, ни записи. */
  async syncDue(signal: AbortSignal): Promise<number> {
    const credentials = this.providers.gsc();
    if (!credentials) return 0;
    const now = Date.now();
    for (const [id, at] of this.retryAt) if (at <= now) this.retryAt.delete(id);
    const before = new Date(now - SEO_GSC_SYNC_EVERY_MS);
    const due = await this.prisma.seoCore.findMany({
      where: {
        bookVersionId: { notIn: [...this.retryAt.keys()] },
        bookVersion: { status: 'published' },
        builtAt: { not: null },
        OR: [{ gscSyncedAt: null }, { gscSyncedAt: { lt: before } }],
      },
      select: { bookVersionId: true },
      orderBy: { gscSyncedAt: { sort: 'asc', nulls: 'first' } },
      take: SEO_GSC_SYNC_BATCH,
    });
    let synced = 0;
    let failures = 0;
    for (const [index, { bookVersionId }] of due.entries()) {
      try {
        if (index > 0) await pause(SEO_GSC_SYNC_PAUSE_MS, signal);
        if (await this.syncVersion(bookVersionId, credentials, signal)) synced++;
        failures = 0;
      } catch (error) {
        // Остановка процесса — не отказ версии.
        if (signal.aborted) return synced;
        this.retryAt.set(bookVersionId, Date.now() + SEO_GSC_SYNC_RETRY_MS);
        this.logger.warn(`GSC sync of version ${bookVersionId} failed: ${failureText(error)}`);
        if (++failures >= SEO_GSC_SYNC_MAX_FAILURES) return synced;
      }
    }
    return synced;
  }

  /**
   * Запрос к GSC — до транзакции; ядра уже нет (удалили за время запроса) или сборка записала ответ новее —
   * `false`. `gscSyncedAt` — время запроса, как у сборки (решение `F09 | F09-8` R3).
   */
  private async syncVersion(
    versionId: string,
    credentials: GscCredentials,
    signal: AbortSignal,
  ): Promise<boolean> {
    const input = await this.seoCore.buildInput(versionId);
    const gscAt = new Date();
    const rows = await this.gsc.queriesForPages(credentials, input.bookPath, { signal });
    const hits = rankedGscHits(rows, input);
    const gscBy = new Map(hits.map((hit) => [hit.normalized, hit] as const));
    const done = await this.prisma.$transaction(async (tx) => {
      const core = await lockExistingSeoCore(tx, versionId);
      if (!core || !(await isGscNewer(tx, core.id, gscAt))) return false;
      const existing = await tx.seoKeyword.findMany({
        where: { coreId: core.id },
        select: { id: true, normalized: true, target: true, origin: true },
        take: SEO_CORE_MAX_KEYWORDS,
      });
      await writeGscColumns(tx, existing, gscBy);
      const known = new Set(existing.map((row) => row.normalized));
      // Место в ядре и потолок строк GSC (решение `F09 | F09-8` R6): ядро остаётся открытым редактору.
      const room = Math.min(
        SEO_GSC_PHRASES_MAX,
        SEO_CORE_MAX_KEYWORDS - existing.length,
        SEO_GSC_ROWS_MAX - existing.filter((row) => row.origin === 'gsc').length,
      );
      const fresh = hits.filter((hit) => !known.has(hit.normalized)).slice(0, Math.max(0, room));
      if (fresh.length > 0) {
        // Прежние строки не перекладываются: места пятёрки заняты всеми строками `main_meta`.
        const placed = distributeSeoCore(
          fresh.map((hit) => ({
            normalized: hit.normalized,
            volume: null,
            tier: null,
            gscHint: hit.hint,
          })),
          input.ctx,
          existing.filter((row) => row.target === 'main_meta').length,
        );
        const live = await withLiveEntities(tx, versionId, placed);
        await tx.seoKeyword.createMany({
          data: fresh.map((hit, i) => ({
            coreId: core.id,
            phrase: hit.phrase,
            normalized: hit.normalized,
            origin: 'gsc' as const,
            ...gscColumns(hit),
            ...live[i],
          })),
          skipDuplicates: true,
        });
      }
      await tx.seoCore.update({ where: { id: core.id }, data: { gscSyncedAt: gscAt } });
      return true;
    }, SEO_CORE_TX);
    if (done) await this.seoUsage.refreshAllQuietly(versionId);
    return done;
  }
}

/** Причина в журнал без тела ответа и ключей: у отказа провайдера — `detail`, иначе имя ошибки. */
const failureText = (error: unknown): string => {
  if (error instanceof SeoProviderError) return error.detail;
  return error instanceof Error ? error.name : 'unknown error';
};
