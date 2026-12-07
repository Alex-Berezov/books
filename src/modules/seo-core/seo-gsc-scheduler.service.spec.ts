import { Logger } from '@nestjs/common';
import { BackgroundJobsRegistry } from '../background-jobs/background-jobs.registry';
import type { SeoProvidersConfig } from './providers/seo-providers.config';
import { SEO_GSC_TICK_MS, SeoGscSchedulerService } from './seo-gsc-scheduler.service';
import type { SeoGscSyncService } from './seo-gsc-sync.service';

describe('SeoGscSchedulerService (F09-8)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function scheduler(isOn: boolean, syncDue = jest.fn().mockResolvedValue(0)) {
    const registry = new BackgroundJobsRegistry();
    const service = new SeoGscSchedulerService(
      { syncDue } as unknown as SeoGscSyncService,
      { gsc: () => (isOn ? {} : null) } as unknown as SeoProvidersConfig,
      registry,
    );
    return { service, registry, syncDue };
  }

  it('without keys: DISABLED with a reason and no timer', async () => {
    const { service, registry, syncDue } = scheduler(false);
    service.onModuleInit();
    expect(registry.list()).toEqual([
      expect.objectContaining({
        name: 'seo-gsc-sync',
        state: 'DISABLED',
        reason: expect.stringContaining('GSC_SITE_URL') as unknown,
      }),
    ]);
    await jest.advanceTimersByTimeAsync(SEO_GSC_TICK_MS * 2);
    expect(syncDue).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('with keys: ACTIVE, a pass per tick, a failed pass keeps the schedule, stop ends it', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { service, registry, syncDue } = scheduler(
      true,
      jest.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue(0),
    );
    service.onModuleInit();
    expect(registry.list()).toEqual([expect.objectContaining({ state: 'ACTIVE' })]);
    await jest.advanceTimersByTimeAsync(SEO_GSC_TICK_MS);
    await jest.advanceTimersByTimeAsync(SEO_GSC_TICK_MS);
    expect(syncDue).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
    await service.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(SEO_GSC_TICK_MS * 2);
    expect(syncDue).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });
});
