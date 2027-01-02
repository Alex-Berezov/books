import { NotFoundException } from '@nestjs/common';
import type { AnalysisWriteService } from '../analysis-write/analysis-write.service';
import type { AutoTextReadService } from './auto-text-read.service';
import type { SummaryWriteService } from '../summary-write/summary-write.service';
import type { WorldWriteService } from '../world-write/world-write.service';
import type { SeoCoreWriteService } from '../seo-core-write/seo-core-write.service';
import type { SeoMetaWriteService } from '../seo-meta-write/seo-meta-write.service';
import type { FaqWriteService } from '../faq-write/faq-write.service';
import { TextReviseService } from '../text-revise/text-revise.service';
import { ContentDraftController } from './content-draft.controller';
import type { ContentDraftService } from './content-draft.service';

/**
 * Развилка общих ручек `content-drafts/:id/*` по виду строки (`F07-1b`, решение арбитра `F07 | F07-1`,
 * В6): пересказ идёт к сервису пересказа, как до `F07`; анализ и мир (`F08-4a`) - к своему; неизвестный
 * вид - 404.
 */

type Kind =
  | 'summary_write'
  | 'analysis_write'
  | 'world_write'
  | 'seo_core_write'
  | 'seo_meta_write'
  | 'faq_write'
  | 'text_revise';
const user = { user: { userId: 'u1' } };

function setup(kind: Kind | Error) {
  const methods = () => ({
    accept: jest.fn().mockResolvedValue({ via: 'x' }),
    discardItem: jest.fn().mockResolvedValue({ via: 'x' }),
    regenerate: jest.fn().mockResolvedValue({ via: 'x' }),
    discard: jest.fn().mockResolvedValue({ via: 'x' }),
    acceptAll: jest.fn().mockResolvedValue({ via: 'x' }),
    proposal: jest.fn().mockResolvedValue({ text: 'x' }),
  });
  const summary = methods();
  const analysis = methods();
  const world = methods();
  const seo = {
    ...methods(),
    start: jest.fn().mockResolvedValue({}),
    estimate: jest.fn().mockResolvedValue({}),
    latest: jest.fn().mockResolvedValue({ draft: null }),
  };
  const meta = {
    ...methods(),
    start: jest.fn().mockResolvedValue({}),
    estimate: jest.fn().mockResolvedValue({}),
    latest: jest.fn().mockResolvedValue({ draft: null }),
  };
  const faq = {
    ...methods(),
    start: jest.fn().mockResolvedValue({}),
    estimate: jest.fn().mockResolvedValue({}),
    latest: jest.fn().mockResolvedValue({ draft: null }),
  };
  const autoTextRead = {
    state: jest.fn().mockResolvedValue({ read: false }),
    mark: jest.fn().mockResolvedValue({ read: true }),
    unmark: jest.fn().mockResolvedValue(undefined),
  };
  // «Accept all» правки - настоящий метод сервиса: он отказывает без базы (В2).
  const revise = {
    ...methods(),
    acceptAll: jest.fn(() => TextReviseService.prototype.acceptAll()),
  };
  const drafts = {
    runKindOf:
      kind instanceof Error ? jest.fn().mockRejectedValue(kind) : jest.fn().mockResolvedValue(kind),
  };
  const controller = new ContentDraftController(
    drafts as unknown as ContentDraftService,
    summary as unknown as SummaryWriteService,
    analysis as unknown as AnalysisWriteService,
    world as unknown as WorldWriteService,
    seo as unknown as SeoCoreWriteService,
    meta as unknown as SeoMetaWriteService,
    autoTextRead as unknown as AutoTextReadService,
    faq as unknown as FaqWriteService,
    revise as unknown as TextReviseService,
  );
  const calls = {
    accept: () =>
      controller.accept('d1', 2, { confirmChapterChange: true, expectedPrint: 'p1' }, user),
    discardItem: () => controller.discardItem('d1', 2),
    regenerate: () => controller.regenerate('d1', 2, { remark: 'shorter' }, user),
    discardRun: () => controller.discardRun('d1'),
    acceptAll: () => controller.acceptAll('d1', undefined, user),
  };
  return {
    controller,
    summary,
    analysis,
    world,
    seo,
    meta,
    faq,
    revise,
    drafts,
    calls,
    autoTextRead,
  };
}

const ROUTES = [
  ['accept', 'accept'],
  ['discardItem', 'discardItem'],
  ['regenerate', 'regenerate'],
  ['discardRun', 'discard'],
  ['acceptAll', 'acceptAll'],
] as const;

describe('ContentDraftController: the fork by the kind of the run (F07-1b)', () => {
  // F10-1 (задание п.10-11): «Accept», «Discard» и «Discard run» правки - в её сервис;
  // «Regenerate» и содержимое предложения - 404; «Accept all» - 409 TEXT_REVISE_ONE_BY_ONE.
  it.each([
    ['accept', 'accept', ['d1', 2, expect.objectContaining({ expectedPrint: 'p1' })]],
    ['discardItem', 'discardItem', ['d1', 2]],
    ['discardRun', 'discard', ['d1']],
  ] as const)('%s of a revise run goes to the revise service', async (route, method, args) => {
    const { summary, analysis, world, revise, calls } = setup('text_revise');
    await calls[route]();
    expect(revise[method]).toHaveBeenCalledTimes(1);
    expect(revise[method]).toHaveBeenCalledWith(...args);
    for (const service of [summary, analysis, world])
      expect(service[method]).not.toHaveBeenCalled();
  });

  it('accept of a revise run passes the print and the reader', async () => {
    const { controller, revise } = setup('text_revise');
    await controller.accept('d1', 2, { expectedPrint: 'p1', readConfirmed: true }, user);
    expect(revise.accept).toHaveBeenCalledTimes(1);
    expect(revise.accept).toHaveBeenCalledWith('d1', 2, { expectedPrint: 'p1', readerId: 'u1' });
  });

  it('regenerate and proposal of a revise run are 404; accept-all is 409 one by one', async () => {
    const { controller, revise, summary, calls } = setup('text_revise');
    await expect(calls.regenerate()).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.proposal('d1', 2)).rejects.toBeInstanceOf(NotFoundException);
    expect(revise.regenerate).not.toHaveBeenCalled();
    await expect(calls.acceptAll()).rejects.toMatchObject({
      response: { code: 'TEXT_REVISE_ONE_BY_ONE' },
      status: 409,
    });
    expect(summary.acceptAll).not.toHaveBeenCalled();
  });

  it.each(ROUTES)(
    '%s of a summary run goes to the summary service, as before',
    async (route, method) => {
      const { summary, analysis, calls, drafts } = setup('summary_write');
      await calls[route]();
      expect(summary[method]).toHaveBeenCalledTimes(1);
      expect(analysis[method]).not.toHaveBeenCalled();
      expect(drafts.runKindOf).toHaveBeenCalledTimes(1);
    },
  );

  it.each(ROUTES)('%s of an analysis run goes to the analysis service', async (route, method) => {
    const { summary, analysis, world, calls } = setup('analysis_write');
    await calls[route]();
    expect(analysis[method]).toHaveBeenCalledTimes(1);
    expect(summary[method]).not.toHaveBeenCalled();
    expect(world[method]).not.toHaveBeenCalled();
  });

  // F08-4a, решение арбитра `F08 | F08-4` Q10: до таблицы по виду ход мира уходил бы в сервис пересказа.
  it.each(ROUTES)('%s of a world run goes to the world service', async (route, method) => {
    const { summary, analysis, world, calls } = setup('world_write');
    await calls[route]();
    expect(world[method]).toHaveBeenCalledTimes(1);
    expect(summary[method]).not.toHaveBeenCalled();
    expect(analysis[method]).not.toHaveBeenCalled();
  });

  // F09-3, решение арбитра `F09 | F09-3` Q2: у хода «Build SEO core» предложений нет - ручки
  // предложений отвечают ему 404, отмена хода идёт в его сервис.
  it('discardRun of an SEO core run goes to the SEO core service', async () => {
    const { summary, analysis, world, seo, calls } = setup('seo_core_write');
    await calls.discardRun();
    expect(seo.discard).toHaveBeenCalledTimes(1);
    expect(seo.discard).toHaveBeenCalledWith('d1');
    expect(summary.discard).not.toHaveBeenCalled();
    expect(analysis.discard).not.toHaveBeenCalled();
    expect(world.discard).not.toHaveBeenCalled();
  });

  it.each(ROUTES.filter(([route]) => route !== 'discardRun'))(
    '%s of an SEO core run is 404: the run has no proposals, no service is touched',
    async (route, method) => {
      const { summary, analysis, world, seo, calls } = setup('seo_core_write');
      await expect(calls[route]()).rejects.toBeInstanceOf(NotFoundException);
      for (const service of [summary, analysis, world, seo]) {
        expect(service[method]).not.toHaveBeenCalled();
      }
    },
  );

  // F09-6, решение арбитра `F09 | F09-6` Q3: ход «Generate meta from core» без предложений - отмена
  // в его сервис, ручки предложений 404.
  it('discardRun of a meta run goes to the meta service', async () => {
    const { summary, analysis, world, seo, meta, calls } = setup('seo_meta_write');
    await calls.discardRun();
    expect(meta.discard).toHaveBeenCalledTimes(1);
    expect(meta.discard).toHaveBeenCalledWith('d1');
    for (const service of [summary, analysis, world, seo]) {
      expect(service.discard).not.toHaveBeenCalled();
    }
  });

  it.each(ROUTES.filter(([route]) => route !== 'discardRun'))(
    '%s of a meta run is 404: the run has no proposals, no service is touched',
    async (route, method) => {
      const { summary, analysis, world, seo, meta, calls } = setup('seo_meta_write');
      await expect(calls[route]()).rejects.toBeInstanceOf(NotFoundException);
      for (const service of [summary, analysis, world, seo, meta]) {
        expect(service[method]).not.toHaveBeenCalled();
      }
    },
  );

  it('the meta run routes: start passes the limit as a Decimal and the user', async () => {
    const { controller, meta } = setup('seo_meta_write');
    await controller.seoMetaStart('v1', { limitUsd: 0.3 } as never, user);
    const [versionId, limit, userId] = meta.start.mock.calls[0] as [
      string,
      { toString(): string },
      string,
    ];
    expect([versionId, limit.toString(), userId]).toEqual(['v1', '0.3', 'u1']);
    await controller.seoMetaStart('v1', {} as never, user);
    expect(meta.start).toHaveBeenLastCalledWith('v1', undefined, 'u1', false);
    // F09-9 п.7b, решение `F09 | F09-9 п.7b` 5а: ход «только мета» — флагом тела и строки запроса.
    await controller.seoMetaStart('v1', { metaOnly: true } as never, user);
    expect(meta.start).toHaveBeenLastCalledWith('v1', undefined, 'u1', true);
    await controller.seoMetaEstimate('v1', {});
    await controller.seoMetaLatest('v1');
    expect(meta.estimate).toHaveBeenCalledTimes(1);
    expect(meta.latest).toHaveBeenCalledTimes(1);
    expect(meta.estimate).toHaveBeenCalledWith('v1', false);
    await controller.seoMetaEstimate('v1', { metaOnly: true });
    expect(meta.estimate).toHaveBeenLastCalledWith('v1', true);
    expect(meta.latest).toHaveBeenCalledWith('v1');
  });

  // F09-7a, решение арбитра `F09 | F09-7a` Q4: ход «Write FAQ» без предложений - отмена в его
  // сервис, ручки предложений 404.
  it('discardRun of an FAQ run goes to the FAQ service', async () => {
    const { summary, analysis, world, seo, meta, faq, calls } = setup('faq_write');
    await calls.discardRun();
    expect(faq.discard).toHaveBeenCalledTimes(1);
    expect(faq.discard).toHaveBeenCalledWith('d1');
    for (const service of [summary, analysis, world, seo, meta]) {
      expect(service.discard).not.toHaveBeenCalled();
    }
  });

  it.each(ROUTES.filter(([route]) => route !== 'discardRun'))(
    '%s of an FAQ run is 404: the run has no proposals, no service is touched',
    async (route, method) => {
      const { summary, analysis, world, seo, meta, faq, calls } = setup('faq_write');
      await expect(calls[route]()).rejects.toBeInstanceOf(NotFoundException);
      for (const service of [summary, analysis, world, seo, meta, faq]) {
        expect(service[method]).not.toHaveBeenCalled();
      }
    },
  );

  it('the FAQ run routes: start passes the limit as a Decimal and the user', async () => {
    const { controller, faq } = setup('faq_write');
    await controller.faqStart('v1', { limitUsd: 0.4 } as never, user);
    const [versionId, limit, userId] = faq.start.mock.calls[0] as [
      string,
      { toString(): string },
      string,
    ];
    expect([versionId, limit.toString(), userId]).toEqual(['v1', '0.4', 'u1']);
    await controller.faqStart('v1', {} as never, user);
    expect(faq.start).toHaveBeenLastCalledWith('v1', undefined, 'u1');
    await controller.faqEstimate('v1');
    await controller.faqLatest('v1');
    expect(faq.estimate).toHaveBeenCalledWith('v1');
    expect(faq.latest).toHaveBeenCalledWith('v1');
  });

  it('the SEO core run routes: start passes the limit as a Decimal and the user, in this order', async () => {
    const { controller, seo } = setup('seo_core_write');
    await controller.seoCoreStart('v1', { limitUsd: 0.5 } as never, user);
    expect(seo.start).toHaveBeenCalledTimes(1);
    const [versionId, limit, userId] = seo.start.mock.calls[0] as [
      string,
      { toString(): string },
      string,
    ];
    expect([versionId, limit.toString(), userId]).toEqual(['v1', '0.5', 'u1']);
    await controller.seoCoreStart('v1', {} as never, user);
    expect(seo.start).toHaveBeenLastCalledWith('v1', undefined, 'u1');
    await controller.seoCoreEstimate('v1');
    await controller.seoCoreLatest('v1');
    expect(seo.estimate).toHaveBeenCalledWith('v1');
    expect(seo.latest).toHaveBeenCalledWith('v1');
  });

  it('the proposal content of an SEO core run is 404', async () => {
    const { controller, analysis, world } = setup('seo_core_write');
    await expect(controller.proposal('d1', 2)).rejects.toBeInstanceOf(NotFoundException);
    expect(analysis.proposal).not.toHaveBeenCalled();
    expect(world.proposal).not.toHaveBeenCalled();
  });

  it('the world service gets the print of the proposal, the remark and the user', async () => {
    const { world, calls } = setup('world_write');
    await calls.accept();
    await calls.regenerate();
    expect(world.accept).toHaveBeenCalledTimes(1);
    expect(world.accept).toHaveBeenCalledWith('d1', 2, 'p1');
    expect(world.regenerate).toHaveBeenCalledTimes(1);
    expect(world.regenerate).toHaveBeenCalledWith('d1', 2, 'shorter', 'u1');
  });

  it('the arguments reach the service of the kind: the summary one gets the chapter confirmation, the remark and the user', async () => {
    const summary = setup('summary_write');
    await summary.calls.accept();
    await summary.calls.regenerate();
    expect(summary.summary.accept).toHaveBeenCalledTimes(1);
    expect(summary.summary.accept).toHaveBeenCalledWith('d1', 2, true, {
      expectedPrint: 'p1',
      readerId: null,
    });
    expect(summary.summary.regenerate).toHaveBeenCalledTimes(1);
    expect(summary.summary.regenerate).toHaveBeenCalledWith('d1', 2, 'shorter', 'u1');
    const analysis = setup('analysis_write');
    await analysis.calls.accept();
    await analysis.calls.regenerate();
    expect(analysis.analysis.accept).toHaveBeenCalledTimes(1);
    expect(analysis.analysis.accept).toHaveBeenCalledWith('d1', 2, {
      expectedPrint: 'p1',
      readerId: null,
    });
    expect(analysis.analysis.regenerate).toHaveBeenCalledTimes(1);
    expect(analysis.analysis.regenerate).toHaveBeenCalledWith('d1', 2, 'shorter', 'u1');
  });

  it.each(ROUTES)(
    '%s of an unknown or foreign kind is 404 and no service is touched',
    async (route, method) => {
      const { summary, analysis, calls } = setup(new NotFoundException('Run not found'));
      await expect(calls[route]()).rejects.toBeInstanceOf(NotFoundException);
      expect(summary[method]).not.toHaveBeenCalled();
      expect(analysis[method]).not.toHaveBeenCalled();
    },
  );
});

/**
 * С хода мира (`F08-4a`) у предложения два владельца - ход анализа и ход мира: вид строки выбирает
 * общая развилка `byKind`, а не сервис анализа одной выборкой (было `F07-1b`, решение А). Строка
 * пересказа получает 404 сразу после выборки вида.
 */
describe('GET content-drafts/:id/items/:index (F07-1b, decision А; F08-4a)', () => {
  it('a summary run has no proposal content - 404 as before, no service reads the row again', async () => {
    const { controller, analysis, summary, world } = setup('summary_write');
    await expect(controller.proposal('d1', 2)).rejects.toBeInstanceOf(NotFoundException);
    expect(analysis.proposal).not.toHaveBeenCalled();
    expect(summary.proposal).not.toHaveBeenCalled();
    expect(world.proposal).not.toHaveBeenCalled();
  });

  it('an analysis run goes to the analysis service', async () => {
    const { controller, analysis, world } = setup('analysis_write');
    await expect(controller.proposal('d1', 2)).resolves.toEqual({ text: 'x' });
    expect(analysis.proposal).toHaveBeenCalledTimes(1);
    expect(analysis.proposal).toHaveBeenCalledWith('d1', 2);
    expect(world.proposal).not.toHaveBeenCalled();
  });

  it('a world run goes to the world service', async () => {
    const { controller, analysis, world } = setup('world_write');
    await controller.proposal('d1', 3);
    expect(world.proposal).toHaveBeenCalledTimes(1);
    expect(world.proposal).toHaveBeenCalledWith('d1', 3);
    expect(analysis.proposal).not.toHaveBeenCalled();
  });

  it('an unknown kind is 404 and no service is touched', async () => {
    const { controller, analysis, world } = setup(new NotFoundException('Run not found'));
    await expect(controller.proposal('d1', 2)).rejects.toBeInstanceOf(NotFoundException);
    expect(analysis.proposal).not.toHaveBeenCalled();
    expect(world.proposal).not.toHaveBeenCalled();
  });
});

describe('versions/:id/drafts/:kind/read (T184)', () => {
  it('the run kind of the route picks the auto-text kind; the mark carries the user', async () => {
    const { controller, autoTextRead } = setup('summary_write');
    await controller.readState('v1', 'summary_write');
    await controller.markRead(
      'v1',
      'analysis_write',
      { autoTextAt: '2026-11-12T10:00:00.000Z' },
      { user: { userId: 'admin-1' } },
    );
    await controller.unmarkRead('v1', 'summary_write');
    expect(autoTextRead.state).toHaveBeenCalledTimes(1);
    expect(autoTextRead.state).toHaveBeenCalledWith('v1', 'summary');
    expect(autoTextRead.mark).toHaveBeenCalledTimes(1);
    expect(autoTextRead.mark).toHaveBeenCalledWith(
      'v1',
      'analysis',
      'admin-1',
      '2026-11-12T10:00:00.000Z',
    );
    expect(autoTextRead.unmark).toHaveBeenCalledTimes(1);
    expect(autoTextRead.unmark).toHaveBeenCalledWith('v1', 'summary');
  });
});

describe('ContentDraftController: the «read» confirmation of Accept (T196)', () => {
  const confirm = { expectedPrint: 'p', readerId: 'u1' };

  it('readConfirmed becomes the reader of the request', async () => {
    const summary = setup('summary_write');
    await summary.controller.accept('d1', 2, { expectedPrint: 'p', readConfirmed: true }, user);
    expect(summary.summary.accept).toHaveBeenCalledTimes(1);
    expect(summary.summary.accept).toHaveBeenCalledWith('d1', 2, false, confirm);
    const items = [{ index: 2, print: 'p' }];
    await summary.controller.acceptAll('d1', { readConfirmed: true, items }, user);
    expect(summary.summary.acceptAll).toHaveBeenCalledTimes(1);
    expect(summary.summary.acceptAll).toHaveBeenCalledWith('d1', { items, readerId: 'u1' });
    const analysis = setup('analysis_write');
    await analysis.controller.acceptAll('d1', { readConfirmed: false, items }, user);
    expect(analysis.analysis.acceptAll).toHaveBeenCalledTimes(1);
    expect(analysis.analysis.acceptAll).toHaveBeenCalledWith('d1', { items, readerId: null });
  });

  it('«accept-all» of a world run passes items to the world service: it refuses them itself', async () => {
    const world = setup('world_write');
    const items = [{ index: 2, print: 'p' }];
    await world.controller.acceptAll('d1', { readConfirmed: true, items }, user);
    expect(world.world.acceptAll).toHaveBeenCalledTimes(1);
    expect(world.world.acceptAll).toHaveBeenCalledWith('d1', items);
    await world.controller.acceptAll('d1', { items: [] }, user);
    expect(world.world.acceptAll).toHaveBeenCalledTimes(2);
    expect(world.world.acceptAll).toHaveBeenLastCalledWith('d1', []);
  });

  it('«accept-all» of a world run without items passes none: the run accepts all (T218)', async () => {
    const world = setup('world_write');
    await world.controller.acceptAll('d1', {}, user);
    expect(world.world.acceptAll).toHaveBeenCalledTimes(1);
    expect(world.world.acceptAll).toHaveBeenCalledWith('d1', undefined);
  });
});
