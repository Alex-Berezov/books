import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { BackgroundJobsRegistry } from '../background-jobs/background-jobs.registry';
import { SeoProvidersConfig } from './providers/seo-providers.config';
import { SeoGscSyncService } from './seo-gsc-sync.service';

/** Пауза между проходами. Недельный срок версии — в базе: таймер на неделю сбрасывал бы каждый выкат. */
export const SEO_GSC_TICK_MS = 10 * 60 * 1000;

/**
 * Планировщик подтяжки GSC (`F09-8`) — таймер в процессе, как `WorldMentionsSchedulerService`. Своего
 * выключателя нет: без ключей GSC таймер не заводится, и механизм виден `DISABLED`.
 */
@Injectable()
export class SeoGscSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SeoGscSchedulerService.name);
  private readonly stop = new AbortController();
  private timer: NodeJS.Timeout | null = null;
  /** Идущий проход: остановка модуля его прерывает и дожидается. */
  private running: Promise<void> | null = null;

  constructor(
    private readonly sync: SeoGscSyncService,
    private readonly providers: SeoProvidersConfig,
    private readonly backgroundJobs: BackgroundJobsRegistry,
  ) {}

  onModuleInit(): void {
    const job = {
      name: 'seo-gsc-sync',
      purpose: 'Weekly refresh of Search Console queries in the SEO cores of published versions',
    };
    if (!this.providers.gsc()) {
      this.backgroundJobs.register({
        ...job,
        state: 'DISABLED',
        reason: 'GSC_SERVICE_ACCOUNT_JSON or GSC_SITE_URL is not set or not valid',
      });
      return;
    }
    this.scheduleNext();
    this.backgroundJobs.register({
      ...job,
      state: 'ACTIVE',
      schedule: `every ${SEO_GSC_TICK_MS / 60_000}m, each version once a week`,
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.stop.abort();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running;
  }

  private scheduleNext(): void {
    if (this.stop.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.running = this.tick().finally(() => {
        this.running = null;
        this.scheduleNext();
      });
    }, SEO_GSC_TICK_MS);
    this.timer.unref?.();
  }

  /** Исключение прохода не останавливает расписание. */
  async tick(): Promise<void> {
    try {
      const synced = await this.sync.syncDue(this.stop.signal);
      if (synced > 0) this.logger.log(`GSC queries refreshed for ${synced} versions`);
    } catch (e: unknown) {
      this.logger.error(`GSC sync failed: ${e instanceof Error ? e.name : 'unknown error'}`);
    }
  }
}
