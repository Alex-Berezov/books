import { HttpException, NotFoundException } from '@nestjs/common';
import { seedSeoCandidates } from '../../seo-core/seo-seed';
import type { SeoBuildInput } from '../../seo-core/seo-core.service';
import { newVersionInput } from './seo-core-estimate';
import { Language, Prisma } from '@prisma/client';
import { hasSeoRegion } from '../../seo-core/regions';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { LlmBudgetService } from '../../llm/llm-budget.service';
import { LlmError } from '../../llm/llm.errors';
import type { LlmService } from '../../llm/llm.service';
import type { LlmTaskService } from '../../llm-worker/llm-task.service';
import { SEO_LEXICONS } from '../../seo-core/lexicon';
import type { SeoProvidersConfig } from '../../seo-core/providers/seo-providers.config';
import type { SeoCoreService } from '../../seo-core/seo-core.service';
import { SEO_EXPAND_MAX } from './seo-core-write.constants';
import type { SeoCoreWriteHandler } from './seo-core-write.handler';
import { SeoCoreWriteService } from './seo-core-write.service';

/**
 * Ход «Build SEO core» (`F09-3`): оценка сверху, старт с отбрасыванием прежнего хода, один строящийся
 * ход на версию (частичный уникальный индекс → 409 `DRAFT_IN_PROGRESS`), отмена.
 */
describe('SeoCoreWriteService (F09-3)', () => {
  const OPERATION = {
    id: 'op-1',
    kind: 'draft',
    status: 'active',
    limitUsd: new Prisma.Decimal(1),
    reservedUsd: new Prisma.Decimal(0),
    spentUsd: new Prisma.Decimal(0),
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const ROW = {
    id: 'd1',
    kind: 'seo_core_write',
    status: 'building',
    bookVersionId: 'v1',
    language: 'ru',
    operationId: 'op-1',
    failedReason: null,
    data: {},
    createdAt: new Date(0),
    updatedAt: new Date(0),
    operation: OPERATION,
  };

  const budget = { ceilingReached: jest.fn() };

  function setup(
    opts: {
      unlocked?: number;
      createError?: Error;
      dataForSeo?: boolean;
      gsc?: boolean;
      data?: object | null;
      isVolumeRecent?: boolean;
      language?: 'ru' | 'en';
    } = {},
  ) {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      contentDraft: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn(() =>
          opts.createError ? Promise.reject(opts.createError) : Promise.resolve({ ...ROW }),
        ),
      },
      llmOperation: { create: jest.fn().mockResolvedValue({ id: 'op-1' }) },
    };
    const prisma = {
      contentDraft: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ ...ROW, data: opts.data === undefined ? ROW.data : opts.data }),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      seoKeyword: {
        count: jest.fn((args: { where: { editorLocked: boolean } }) =>
          Promise.resolve(args.where.editorLocked ? 0 : (opts.unlocked ?? 0)),
        ),
      },
      $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const estimator = (usd: string) => ({
      enabled: true,
      maxTokens: 8000,
      contextLength: null,
      estimate: jest.fn(() => new Prisma.Decimal(usd)),
    });
    const expand = estimator('0.01');
    const classify = estimator('0.002');
    const llm = {
      assertEnabled: jest.fn(),
      stageCallEstimator: jest.fn((stage: string) =>
        Promise.resolve(stage === 'seo_core_expand' ? expand : classify),
      ),
      operationData: jest.fn((input: { limitUsd: Prisma.Decimal }) =>
        Promise.resolve({ kind: 'draft', limitUsd: input.limitUsd }),
      ),
    };
    budget.ceilingReached.mockReset().mockResolvedValue(false);
    const tasks = {
      enqueue: jest.fn().mockResolvedValue(undefined),
      cancelOperation: jest.fn(async (_id: string, fn: (t: typeof tx) => Promise<void>) => fn(tx)),
    };
    const seoCore = {
      isVolumeRecent: jest.fn().mockResolvedValue(opts.isVolumeRecent ?? false),
      buildInput: jest.fn().mockResolvedValue({
        language: opts.language ?? 'en',
        ctx: {
          lexicon: SEO_LEXICONS.ru,
          title: 'обломов',
          author: '',
          hasReader: true,
          entities: [],
        },
        title: 'Обломов',
        author: 'Иван Гончаров',
        altTitles: [],
        year: null,
        entities: [],
        templates: Array.from({ length: 50 }, (_, i) => ({ phrase: `t${i}`, normalized: `t${i}` })),
      }),
    };
    const handler = { expandData: jest.fn().mockResolvedValue({ themes: [] }) };
    const service = new SeoCoreWriteService(
      prisma as unknown as PrismaService,
      llm as unknown as LlmService,
      budget as unknown as LlmBudgetService,
      tasks as unknown as LlmTaskService,
      seoCore as unknown as SeoCoreService,
      handler as unknown as SeoCoreWriteHandler,
      {
        dataForSeo: () => (opts.dataForSeo ? { login: 'l', password: 'p' } : null),
        dataForSeoFor: (language: Language) =>
          opts.dataForSeo && hasSeoRegion(language) ? { login: 'l', password: 'p' } : null,
        gsc: () => (opts.gsc ? { clientEmail: 'e', privateKey: 'k', siteUrl: 's' } : null),
      } as unknown as SeoProvidersConfig,
    );
    return { service, prisma, tx, llm, tasks, expand };
  }

  it('estimate: seed + model + unlocked rows in batches of 100, every call × 2, limit × 1.5', async () => {
    const { service } = setup({ unlocked: 51 });
    const dto = await service.estimate('v1');
    // 50 шаблонов + 300 модели + 51 незакреплённая = 401 → 5 пакетов
    expect(dto.queries).toBe(50 + SEO_EXPAND_MAX + 51);
    expect(dto.batches).toBe(5);
    // (0.01 + 0.002 × 5) × 2 = 0.04
    expect(dto.stageUsd).toBe('0.04000000');
    expect(dto.suggestedLimitUsd).toBe('0.06000000');
  });

  // F09-4: доля DataForSEO в оценке — подсказки по затравкам и замер всего списка, не выше $0.30.
  it('estimate: DataForSEO share is 0 without keys and within the ceiling with them', async () => {
    const off = setup({ unlocked: 0 });
    expect((await off.service.estimate('v1')).providerUsd).toBe('0.00000000');
    const on = setup({ unlocked: 0, dataForSeo: true });
    // 50 шаблонов + 300 модели + 100 подсказок + 200 GSC = 650 фраз: одна задача en ($0.075) и две
    // затравки подсказок (название + автор, название) по $0.02
    expect((await on.service.estimate('v1')).providerUsd).toBe('0.11500000');
    const big = setup({ unlocked: 4000, dataForSeo: true });
    expect((await big.service.estimate('v1')).providerUsd).toBe('0.30000000');
    // ru без региона DataForSEO (решение `F09 | F09-9` 12.12.2026): ключи есть, платить нечего.
    const ru = setup({ unlocked: 0, dataForSeo: true, language: 'ru' });
    expect((await ru.service.estimate('v1')).providerUsd).toBe('0.00000000');
  });

  // F09-8 (решение `F09 | F09-8` Q4): частоту мерили меньше 90 дней назад - платить нечего.
  it('estimate: a recent volume costs no DataForSEO and adds no suggestions', async () => {
    const recent = setup({ unlocked: 0, dataForSeo: true, isVolumeRecent: true });
    const dto = await recent.service.estimate('v1');
    expect(dto.providerUsd).toBe('0.00000000');
    expect(dto.queries).toBe(50 + SEO_EXPAND_MAX);
  });

  // F09-8 (Q5): строка «SEO core» оценки запуска - LLM и DataForSEO вместе, версии языка ещё нет.
  it('upperUsd: LLM plus DataForSEO per language; a disabled stage is null, not a refusal', async () => {
    const off = await setup().service.upperUsd('v1', ['ru', 'en']);
    expect([...(off?.keys() ?? [])]).toEqual(['ru', 'en']);
    expect(off?.get('en')?.gt(0)).toBe(true);
    const on = await setup({ dataForSeo: true }).service.upperUsd('v1', ['en']);
    expect(
      on
        ?.get('en')
        ?.sub(off?.get('en') ?? 0)
        .toString(),
    ).toBe('0.119'); // ещё пакет разметки 0.004, две затравки 0.04, замер 0.075
    const ruOn = await setup({ dataForSeo: true }).service.upperUsd('v1', ['ru']);
    expect(ruOn?.get('ru')?.toString()).toBe(off?.get('ru')?.toString());
    // GSC бесплатен, но его 200 запросов идут в разметку: ещё два пакета по 0.002 × 2.
    const gsc = await setup({ gsc: true }).service.upperUsd('v1', ['en']);
    expect(
      gsc
        ?.get('en')
        ?.sub(off?.get('en') ?? 0)
        .toString(),
    ).toBe('0.008');
    const disabled = setup();
    disabled.expand.enabled = false;
    await expect(disabled.service.upperUsd('v1', ['en'])).resolves.toBeNull();
    const noPrice = setup();
    noPrice.llm.stageCallEstimator.mockRejectedValue(new LlmError('LLM_NO_PRICE', 'x'));
    await expect(noPrice.service.upperUsd('v1', ['en'])).resolves.toBeNull();
    const broken = setup();
    broken.llm.stageCallEstimator.mockRejectedValue(new Error('db'));
    await expect(broken.service.upperUsd('v1', ['en'])).rejects.toThrow('db');
  });

  it('newVersionInput: the lexicon and the templates of the target language, no world of the source', () => {
    const source = {
      language: 'ru',
      title: 'Oblomov',
      author: 'Ivan Goncharov',
      altTitles: [],
      ctx: { lexicon: SEO_LEXICONS.ru, entities: [{ id: 'e1' }] },
      entities: [{ id: 'e1' }],
      templates: [],
    } as unknown as SeoBuildInput;
    const es = newVersionInput(source, 'es');
    expect(es).toMatchObject({ language: 'es', entities: [], ctx: { entities: [] } });
    expect(es.ctx.lexicon).toBe(SEO_LEXICONS.es);
    expect(es.templates).toEqual(
      seedSeoCandidates(SEO_LEXICONS.es, 'Oblomov', 'Ivan Goncharov', [], []),
    );
    expect(es.templates).not.toEqual(newVersionInput(source, 'fr').templates);
  });

  it('start by the autostart: the operation carries the translation run; a live run wins over the refusals', async () => {
    const link = { translationRunLanguageId: 'l1', translationRunId: 'r1' };
    const { service, llm, tx } = setup();
    await service.start('v1', undefined, 'u1', link);
    expect(llm.operationData).toHaveBeenCalledTimes(1);
    expect(llm.operationData).toHaveBeenCalledWith(
      expect.objectContaining({ translationRunId: 'r1' }),
    );
    expect(tx.contentDraft.updateMany).not.toHaveBeenCalled();
    const live = setup();
    live.prisma.contentDraft.findFirst.mockResolvedValueOnce({ status: 'ready' });
    budget.ceilingReached.mockResolvedValue(true);
    const refusal = await live.service.start('v1', undefined, 'u1', link).catch((e: unknown) => e);
    expect((refusal as HttpException).getResponse()).toMatchObject({
      code: 'AUTOSTART_SKIPPED_EXISTING',
    });
  });

  // F09-8 (Q2): отказ старта автосборки - строка `failed` без данных хода; вкладка её читает.
  it('get: a failed autostart row without data reads with its reason', async () => {
    const { service, prisma } = setup();
    prisma.contentDraft.findUnique.mockResolvedValue({
      ...ROW,
      status: 'failed',
      failedReason: 'LLM_CEILING_REACHED',
      data: null,
    });
    await expect(service.get('d1')).resolves.toMatchObject({
      status: 'failed',
      failedReason: 'LLM_CEILING_REACHED',
      costUsd: '0.00000000',
    });
  });

  it('start: discards the previous run, one row and the seo_core_write task in one transaction', async () => {
    const { service, tx, tasks, llm } = setup();
    await service.start('v1', undefined, 'u1');
    expect(tx.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.contentDraft.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ kind: 'seo_core_write' }) as unknown,
        data: { status: 'discarded' },
      }),
    );
    expect(tx.contentDraft.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: 'seo_core_write', operationId: 'op-1' }) as unknown,
    });
    expect(tasks.enqueue).toHaveBeenCalledTimes(1);
    expect(tx.contentDraft.create).toHaveBeenCalledTimes(1);
    expect(tasks.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'seo_core_write', payload: { draftId: 'd1' } }),
      tx,
    );
    expect(llm.operationData).toHaveBeenCalledTimes(1);
    expect(llm.operationData).toHaveBeenCalledWith(
      expect.objectContaining({
        contentKind: 'seo_core_write',
        limitUsd: expect.anything() as unknown,
      }),
    );
  });

  it('start: a second building run on the version is 409 DRAFT_IN_PROGRESS (unique index, L-019)', async () => {
    const error = new Prisma.PrismaClientKnownRequestError('dup', {
      code: 'P2002',
      clientVersion: 'x',
    });
    const { service } = setup({ createError: error });
    const refusal = await service.start('v1', undefined, 'u1').catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(HttpException);
    expect((refusal as HttpException).getStatus()).toBe(409);
    expect((refusal as HttpException).getResponse()).toMatchObject({
      code: 'DRAFT_IN_PROGRESS',
      message: 'An SEO core run is already being built',
    });
  });

  it.each([
    ['LLM_DISABLED: no key', 'disabled'],
    ['LLM_CEILING_REACHED', 'ceiling'],
  ] as const)('start refuses %s before any row or task', async (_, refusal) => {
    const { service, llm, tx, tasks } = setup();
    if (refusal === 'disabled') {
      llm.assertEnabled.mockImplementation(() => {
        throw new HttpException('LLM_DISABLED', 503);
      });
    } else {
      budget.ceilingReached.mockResolvedValueOnce(true);
    }
    await expect(service.start('v1', undefined, 'u1')).rejects.toBeInstanceOf(HttpException);
    expect(tx.contentDraft.create).not.toHaveBeenCalled();
    expect(tasks.enqueue).not.toHaveBeenCalled();
  });

  // Ревью круг 4: в разметку идут и запросы GSC, и подсказки — оценка и лимит LLM их учитывают.
  it('estimate: GSC and DataForSEO add their phrases to the classification', async () => {
    const plain = await setup({ unlocked: 0 }).service.estimate('v1');
    const both = await setup({ unlocked: 0, dataForSeo: true, gsc: true }).service.estimate('v1');
    expect(plain).toMatchObject({ queries: 350, batches: 4 });
    expect(both).toMatchObject({ queries: 650, batches: 7 });
    // 650 + 0 закреплённых — одна задача en, две затравки
    expect(both.providerUsd).toBe('0.11500000');
    // 950 фраз (300 незакреплённых) против 1250 с GSC — одна задача против двух
    const noGsc = await setup({ unlocked: 500, dataForSeo: true }).service.estimate('v1');
    const withGsc = await setup({ unlocked: 500, dataForSeo: true, gsc: true }).service.estimate(
      'v1',
    );
    expect([noGsc.providerUsd, withGsc.providerUsd]).toEqual(['0.11500000', '0.19000000']);
  });

  // Ревью круг 4: ответ хода несёт траты DataForSEO и пометку шага, старые данные — 0 и null.
  it('get: providerCostUsd and step notes; an old run reads as no spend and no note', async () => {
    const steps = [{ name: 'volume', status: 'done', count: 3, note: 'volume_partial' }];
    const fresh = setup({
      data: { step: 7, steps, rows: [], costUsd: '0.02', providerCostUsd: '0.15' },
    });
    const dto = await fresh.service.get('d1');
    expect(dto.providerCostUsd).toBe('0.15000000');
    expect(dto.costUsd).toBe('0.02000000');
    expect(dto.steps[0].note).toBe('volume_partial');
    const old = setup({
      data: {
        step: 7,
        steps: [{ name: 'volume', status: 'skipped', count: null }],
        rows: [],
        costUsd: '0.02',
      },
    });
    const oldDto = await old.service.get('d1');
    expect(oldDto.providerCostUsd).toBe('0.00000000');
    expect(oldDto.steps[0].note).toBeNull();
  });

  it('latest: the newest run that is not discarded, or null', async () => {
    const { service, prisma } = setup();
    await expect(service.latest('v1')).resolves.toEqual({ draft: null });
    expect(prisma.contentDraft.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.contentDraft.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { bookVersionId: 'v1', kind: 'seo_core_write', status: { not: 'discarded' } },
        orderBy: { createdAt: 'desc' },
      }),
    );
  });

  it('discard: a ready run becomes discarded without cancelling an operation', async () => {
    const { service, prisma, tasks } = setup();
    prisma.contentDraft.findUnique.mockResolvedValue({ ...ROW, status: 'ready' });
    await service.discard('d1');
    expect(tasks.cancelOperation).not.toHaveBeenCalled();
    expect(prisma.contentDraft.updateMany).toHaveBeenCalledTimes(1);
  });

  it('discard: a building run cancels its operation and becomes discarded', async () => {
    const { service, tasks, tx, prisma } = setup();
    await service.discard('d1');
    expect(tasks.cancelOperation).toHaveBeenCalledTimes(1);
    expect(tasks.cancelOperation).toHaveBeenCalledWith('op-1', expect.any(Function));
    expect(tx.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: 'building' },
      data: { status: 'discarded' },
    });
    expect(prisma.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: { not: 'discarded' } },
      data: { status: 'discarded' },
    });
  });

  it('get and discard of a row of another kind are 404', async () => {
    const { service, prisma, tasks } = setup();
    prisma.contentDraft.findUnique.mockResolvedValue({ ...ROW, kind: 'world_write' });
    await expect(service.get('d1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.discard('d1')).rejects.toBeInstanceOf(NotFoundException);
    expect(tasks.cancelOperation).not.toHaveBeenCalled();
  });
});
