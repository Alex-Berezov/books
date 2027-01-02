import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { BookAnalysisService } from '../../book-analysis/book-analysis.service';
import { BookSummarySectionsService } from '../../book-summary/book-summary-sections.service';
import { BookSummaryService } from '../../book-summary/book-summary.service';
import { LlmBudgetService } from '../../llm/llm-budget.service';
import { LlmService } from '../../llm/llm.service';
import { LlmTaskService } from '../../llm-worker/llm-task.service';
import { SeoUsageService } from '../../seo-core/seo-usage.service';
import { AnalysisWriteFields } from '../analysis-write/analysis-write.fields';
import { SummaryWriteFields } from '../summary-write/summary-write.fields';
import { stageEstimatorFor } from '../llm-model-checks';
import { ReviseItem } from './text-revise.data';
import { TextReviseHandler } from './text-revise.handler';
import { parseTargets, targetLimits, TextReviseService } from './text-revise.service';

// Деньги старта без модели: оценщик автора - по очереди целей, проверяющая - ноль.
jest.mock('../llm-model-checks', () => ({ stageEstimatorFor: jest.fn() }));
jest.mock('../draft-quality/regen-review', () => {
  const { Prisma: P } = jest.requireActual<typeof import('@prisma/client')>('@prisma/client');
  return {
    regenReview: jest.fn(() =>
      Promise.resolve({
        models: ['r/m'],
        estimator: { estimate: () => new P.Decimal(0), maxTokens: 1 },
      }),
    ),
  };
});
jest.mock('./text-revise.loop', () => ({
  reviseLoopInput: jest.fn(() => Promise.resolve({ author: {}, review: () => ({}) })),
}));
jest.mock('./text-revise.prompts', () => ({
  ...jest.requireActual<object>('./text-revise.prompts'),
  reviseAuthorRequest: jest.fn(() => ({ messages: [] })),
}));
const estimator = stageEstimatorFor as jest.MockedFunction<typeof stageEstimatorFor>;

/**
 * Старт «Revise» до денег (`F10-1`, задание п.4-5; решение арбитра `F10 | F10-1` В3): проверки целей
 * и отбор невзятых ключей. Старт останавливается на `assertEnabled` - дальше база и модель, их
 * держит e2e `test/text-revise.e2e-spec.ts`.
 */

const STOP = new Error('stop before money');

const usage = (found: boolean) => ({
  found,
  exact: found ? 1 : 0,
  primary: false,
  checkedAt: '2027-01-01T00:00:00.000Z',
});
const key = (phrase: string, mark: ReturnType<typeof usage> | null, i: number) => ({
  id: `k${i}`,
  phrase,
  volume: 100 - i,
  tier: 'high',
  usage: mark,
});

function setup(
  options: {
    core?: boolean;
    keys?: Array<ReturnType<typeof key>>;
    afterRefresh?: Array<ReturnType<typeof key>>;
  } = {},
) {
  const keys = jest.fn().mockResolvedValue(options.keys ?? []);
  if (options.afterRefresh)
    keys.mockResolvedValueOnce(options.keys).mockResolvedValue(options.afterRefresh);
  const prisma = {
    bookVersion: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'v1',
        language: 'en',
        title: 'Book',
        author: 'Author',
        alternativeTitles: [],
      }),
    },
    bookSummary: {
      findUnique: jest.fn().mockResolvedValue({
        summary: '<p>Saved full text.</p>',
        brief: '<p>Saved brief.</p>',
        hasText: true,
        briefHasText: true,
      }),
    },
    bookSummarySection: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ title: 'One', text: '<p>Section text.</p>', readerChapter: 1 }),
    },
    seoCore: {
      findUnique: jest.fn().mockResolvedValue(options.core === false ? null : { id: 'c1' }),
    },
    seoKeyword: { findMany: keys },
    contentDraft: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    llmOperation: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn().mockRejectedValue(STOP),
  };
  const seoUsage = {
    refresh: jest.fn().mockResolvedValue(undefined),
    refreshQuietly: jest.fn().mockResolvedValue(undefined),
  };
  const llm = {
    assertEnabled: jest.fn((): void => {
      throw STOP;
    }),
    operationData: jest.fn((d: object) => Promise.resolve(d)),
  };
  const budget = { ceilingReached: jest.fn().mockResolvedValue(false) };
  const tasks = {
    cancelOperation: jest.fn(async (_id: string, after: (tx: unknown) => Promise<void>) => {
      await after({});
      return true;
    }),
  };
  const handler = {
    clearRegenMark: jest.fn<Promise<void>, [string, unknown]>().mockResolvedValue(undefined),
  };
  const summaries = { writeGuarded: jest.fn() };
  const service = new TextReviseService(
    prisma as unknown as PrismaService,
    llm as unknown as LlmService,
    budget as unknown as LlmBudgetService,
    tasks as unknown as LlmTaskService,
    seoUsage as unknown as SeoUsageService,
    handler as unknown as TextReviseHandler,
    {} as SummaryWriteFields,
    {} as AnalysisWriteFields,
    summaries as unknown as BookSummaryService,
    {} as BookSummarySectionsService,
    {} as BookAnalysisService,
  );
  return { service, prisma, seoUsage, llm, keys, budget, tasks, handler, summaries };
}

const start = (s: TextReviseService, targets: unknown[], remark?: string) =>
  s.start('v1', { targets, remark }, 'u1');

const reasonOf = async (p: Promise<unknown>) => {
  const error = await p.catch((e: unknown) => e);
  return (error as { response?: { code?: string; reason?: string } }).response;
};

describe('TextReviseService start checks (F10-1)', () => {
  it('an unknown target - 400 TEXT_REVISE_TARGET_UNKNOWN; step 5 is not a target', async () => {
    const { service } = setup();
    for (const target of [
      { kind: 'summary', part: 'chapter' },
      { kind: 'summary', part: 'section' },
      { kind: 'analysis', block: 'sources' },
      { kind: 'world' },
    ]) {
      await expect(reasonOf(start(service, [target]))).resolves.toMatchObject({
        code: 'TEXT_REVISE_TARGET_UNKNOWN',
      });
    }
  });

  it('no saved text - 409 TEXT_REVISE_NO_TEXT', async () => {
    const { service, prisma } = setup();
    prisma.bookSummary.findUnique.mockResolvedValue({
      summary: '<p></p>',
      brief: null,
      hasText: false,
      briefHasText: false,
    });
    await expect(
      reasonOf(start(service, [{ kind: 'summary', part: 'full' }])),
    ).resolves.toMatchObject({ code: 'TEXT_REVISE_NO_TEXT' });
  });

  describe('400 TEXT_REVISE_NOTHING_TO_DO: the reasons in their order (В3)', () => {
    it('a section without a remark - no_keys_for_target, before the core is even read', async () => {
      const { service, prisma } = setup({ core: false });
      await expect(
        reasonOf(start(service, [{ kind: 'summary', part: 'section', number: 1 }])),
      ).resolves.toMatchObject({ code: 'TEXT_REVISE_NOTHING_TO_DO', reason: 'no_keys_for_target' });
      expect(prisma.seoCore.findUnique).not.toHaveBeenCalled();
    });

    it('no core and no remark - no_seo_core', async () => {
      const { service } = setup({ core: false });
      await expect(
        reasonOf(start(service, [{ kind: 'summary', part: 'brief' }])),
      ).resolves.toMatchObject({ reason: 'no_seo_core' });
    });

    it('a core with no keys of this section - no_keys_for_target', async () => {
      const { service } = setup({ keys: [] });
      await expect(
        reasonOf(start(service, [{ kind: 'summary', part: 'brief' }])),
      ).resolves.toMatchObject({ reason: 'no_keys_for_target' });
    });

    it('every key is taken - all_keys_taken', async () => {
      const { service } = setup({ keys: [key('a b', usage(true), 0), key('c d', usage(true), 1)] });
      await expect(
        reasonOf(start(service, [{ kind: 'summary', part: 'brief' }])),
      ).resolves.toMatchObject({ reason: 'all_keys_taken' });
    });

    it('full whose untaken keys are only the primary ones (they go to the brief) - no_keys_for_target (Q6)', async () => {
      // Первый по рангу - главный (`SEO_PRIMARY_LIMIT`), он один не взят: полному идут только
      // дополнительные (U14) - этой цели ключей нет, а не «все взяты».
      const keysOf = () => [key('main key', usage(false), 0), key('c d', usage(true), 1)];
      const { service, llm } = setup({ keys: keysOf() });
      await expect(
        reasonOf(start(service, [{ kind: 'summary', part: 'full' }])),
      ).resolves.toMatchObject({ code: 'TEXT_REVISE_NOTHING_TO_DO', reason: 'no_keys_for_target' });
      // «Очень кратко» тот же главный ключ получает - старт идёт дальше.
      const brief = setup({ keys: keysOf() });
      await expect(start(brief.service, [{ kind: 'summary', part: 'brief' }])).rejects.toBe(STOP);
      expect(brief.llm.assertEnabled).toHaveBeenCalledTimes(1);
      expect(llm.assertEnabled).not.toHaveBeenCalled();
    });

    it('with a remark: a section and a version without a core go on', async () => {
      const { service, llm } = setup({ core: false });
      await expect(
        start(
          service,
          [
            { kind: 'summary', part: 'section', number: 1 },
            { kind: 'summary', part: 'full' },
          ],
          'Shorter please',
        ),
      ).rejects.toBe(STOP);
      expect(llm.assertEnabled).toHaveBeenCalledTimes(1);
    });
  });

  it('a section gets no keys even with a remark: the keys of other sections never go in', async () => {
    const { service, keys } = setup({ keys: [key('a b', usage(false), 0)] });
    await expect(
      start(service, [{ kind: 'summary', part: 'section', number: 1 }], 'Fix it'),
    ).rejects.toBe(STOP);
    expect(keys).not.toHaveBeenCalled();
  });

  it('a key with no usage mark - the marks are recounted before the selection', async () => {
    const { service, seoUsage, keys } = setup({
      keys: [key('a b', null, 0)],
      afterRefresh: [key('a b', usage(true), 0)],
    });
    // После пересчёта ключ взят - отбор по свежим отметкам, а не «невзятый по отсутствию отметки».
    await expect(
      reasonOf(start(service, [{ kind: 'summary', part: 'brief' }])),
    ).resolves.toMatchObject({ reason: 'all_keys_taken' });
    expect(seoUsage.refresh).toHaveBeenCalledTimes(1);
    expect(seoUsage.refresh).toHaveBeenCalledWith('v1', 'summary');
    expect(keys).toHaveBeenCalledTimes(2);
    expect(seoUsage.refresh.mock.invocationCallOrder[0]).toBeLessThan(
      keys.mock.invocationCallOrder[1],
    );
  });

  it('accept-all of a revise run - 409 TEXT_REVISE_ONE_BY_ONE', () => {
    const { service } = setup();
    let thrown: unknown = null;
    try {
      service.acceptAll();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ status: 409, response: { code: 'TEXT_REVISE_ONE_BY_ONE' } });
  });
});

const D = (v: number | string) => new Prisma.Decimal(v);
const FULL = { kind: 'summary', part: 'full' } as const;
const BRIEF = { kind: 'summary', part: 'brief' } as const;

/** Сохранённая цель строки хода в форме `ContentDraft.data`. */
const stored = (patch: Partial<ReviseItem> = {}): ReviseItem => ({
  target: FULL,
  runId: null,
  operationId: 'op1',
  basePrint: 'print',
  before: '<p>Saved full text.</p>',
  remark: null,
  keywords: null,
  after: '<p>Revised full text.</p>',
  remarks: [],
  review: null,
  verdict: 'ok',
  authorModel: 'a/m',
  attempt: 1,
  coverageBefore: null,
  coverageAfter: null,
  outcome: 'proposed',
  failedReason: null,
  regen: null,
  pending: null,
  ...patch,
});

/**
 * Строка хода на подставной базе: чтение вне транзакции и под замком видят одни данные, запись
 * `update` меняет их - как строка в базе.
 */
function withRow(prisma: ReturnType<typeof setup>['prisma'], items: ReviseItem[]) {
  let data: unknown = { items };
  let status = 'ready';
  const row = () => ({
    id: 'd1',
    kind: 'text_revise',
    status,
    bookVersionId: 'v1',
    language: 'en',
    operationId: 'op1',
    data,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  });
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'd1' }]),
    contentDraft: {
      findUnique: jest.fn(() => Promise.resolve(row())),
      create: jest.fn(),
      update: jest.fn(({ data: d }: { data: { data?: unknown; status?: string } }) => {
        if (d.data !== undefined) data = d.data;
        if (d.status !== undefined) status = d.status;
        return Promise.resolve(row());
      }),
    },
    llmOperation: { create: jest.fn() },
  };
  prisma.contentDraft.findUnique.mockImplementation(() => Promise.resolve(row()));
  prisma.contentDraft.findFirst.mockImplementation(() => Promise.resolve(row()));
  prisma.$transaction.mockImplementation((fn: (t: typeof tx) => Promise<unknown>) => fn(tx));
  const outcomes = () => (data as { items: ReviseItem[] }).items.map((i) => i.outcome);
  // Параллельный старт дописал цель в ту же строку (как `start` под замком версии).
  const append = (item: ReviseItem) => {
    data = { items: [...(data as { items: ReviseItem[] }).items, item] };
  };
  return { tx, outcomes, status: () => status, append };
}

/** Старт до денег пройден: оценщик автора отдаёт по очереди `usd` целей (× 2 прохода). */
function withMoney(setupResult: ReturnType<typeof setup>, usd: number[]) {
  setupResult.llm.assertEnabled.mockImplementation(() => undefined);
  const estimate = jest.fn();
  for (const u of usd) estimate.mockReturnValueOnce(D(u));
  estimator.mockResolvedValue({
    estimate,
    maxTokens: 1,
    enabled: true,
    contextLength: null,
  } as unknown as Awaited<ReturnType<typeof stageEstimatorFor>>);
  return setupResult;
}

const limitsOf = (llm: ReturnType<typeof setup>['llm']) =>
  llm.operationData.mock.calls.map(([d]) =>
    (d as { limitUsd: Prisma.Decimal }).limitUsd.toString(),
  );

describe('TextReviseService start money (F10-1, Q1)', () => {
  beforeEach(() => estimator.mockReset());

  it('limitUsd is for the whole request: shared by the estimates of the targets', async () => {
    // Оценки целей 2 и 6 (автор 1 и 3 × 2 прохода), stageUsd = 8.
    const { service, llm } = withMoney(setup(), [1, 3]);
    await expect(
      service.start('v1', { targets: [FULL, BRIEF], remark: 'x', limitUsd: '16' }, 'u1'),
    ).rejects.toBe(STOP);
    expect(llm.operationData).toHaveBeenCalledTimes(2);
    expect(limitsOf(llm)).toEqual(['4', '12']);
  });

  it('without limitUsd - the estimate of each target × 1.5', async () => {
    const { service, llm } = withMoney(setup(), [1, 3]);
    await expect(service.start('v1', { targets: [FULL, BRIEF], remark: 'x' }, 'u1')).rejects.toBe(
      STOP,
    );
    expect(llm.operationData).toHaveBeenCalledTimes(2);
    expect(limitsOf(llm)).toEqual(['3', '9']);
  });

  it('limitUsd below stageUsd - 400 DRAFT_LIMIT_TOO_LOW naming the least sum, no operation', async () => {
    const { service, llm } = withMoney(setup(), [1, 3]);
    const refused = await reasonOf(
      service.start('v1', { targets: [FULL, BRIEF], remark: 'x', limitUsd: '7.99' }, 'u1'),
    );
    expect(refused).toMatchObject({ code: 'DRAFT_LIMIT_TOO_LOW' });
    expect((refused as { message?: string }).message).toContain('8.00000000');
    expect(llm.operationData).not.toHaveBeenCalled();
  });

  it('limitUsd equal to stageUsd of the estimate passes; every share covers the estimate of its target', async () => {
    // Оценки целей с девятым знаком: 1.000000004 и 0.500000002 (автор × 2 прохода).
    const money = [0.500000002, 0.250000001];
    const est = withMoney(setup(), money);
    const hint = await est.service.estimate('v1', JSON.stringify([FULL, BRIEF]), 'x');
    expect(hint.stageUsd).toBe('1.50000002');
    expect(hint.targets.map((t) => t.usd)).toEqual(['1.00000001', '0.50000001']);
    const s = withMoney(setup(), money);
    await expect(
      s.service.start('v1', { targets: [FULL, BRIEF], remark: 'x', limitUsd: hint.stageUsd }, 'u1'),
    ).rejects.toBe(STOP);
    expect(limitsOf(s.llm)).toEqual(['1.00000001', '0.50000001']);
    // Одна цель: подсказка не округляется ниже оценки - её сумма не даёт 400.
    const one = withMoney(setup(), [0.500000002]);
    const oneHint = await one.service.estimate('v1', JSON.stringify([FULL]), 'x');
    expect(oneHint.stageUsd).toBe('1.00000001');
    const oneStart = withMoney(setup(), [0.500000002]);
    await expect(
      oneStart.service.start(
        'v1',
        { targets: [FULL], remark: 'x', limitUsd: oneHint.stageUsd },
        'u1',
      ),
    ).rejects.toBe(STOP);
  });

  it('the shares never sum above limitUsd (rounded down)', () => {
    const limits = targetLimits([D(1), D(1), D(1)], '10');
    expect(limits.map(String)).toEqual(['3.33333333', '3.33333333', '3.33333333']);
    expect(limits.reduce((a, b) => a.add(b), D(0)).lte(10)).toBe(true);
    expect(targetLimits([D(0), D(0)], '1').map(String)).toEqual(['0.5', '0.5']);
  });

  it('the spending ceiling is reached - 409 LLM_CEILING_REACHED before any operation', async () => {
    const { service, llm, budget } = withMoney(setup(), [1]);
    budget.ceilingReached.mockResolvedValue(true);
    await expect(
      reasonOf(service.start('v1', { targets: [FULL], remark: 'x', limitUsd: '5' }, 'u1')),
    ).resolves.toMatchObject({ code: 'LLM_CEILING_REACHED' });
    expect(budget.ceilingReached).toHaveBeenCalledTimes(1);
    expect(llm.operationData).not.toHaveBeenCalled();
  });
});

describe('TextReviseService repeated and busy targets (F10-1, Q4)', () => {
  beforeEach(() => estimator.mockReset());

  it('a target twice in one request - 400 TEXT_REVISE_TARGET_UNKNOWN saying it is repeated', async () => {
    const { service, llm } = setup();
    const refused = await reasonOf(start(service, [FULL, { ...FULL }], 'x'));
    expect(refused).toMatchObject({ code: 'TEXT_REVISE_TARGET_UNKNOWN' });
    expect((refused as { message?: string }).message).toMatch(/repeated/u);
    expect(llm.assertEnabled).not.toHaveBeenCalled();
    const sections = await reasonOf(
      start(
        service,
        [
          { kind: 'summary', part: 'section', number: 2 },
          { kind: 'summary', part: 'section', number: 2 },
        ],
        'x',
      ),
    );
    expect(sections).toMatchObject({ code: 'TEXT_REVISE_TARGET_UNKNOWN' });
  });

  it('a target proposed in the open row - 409 TEXT_REVISE_TARGET_BUSY under the lock, no operation is created', async () => {
    const s = withMoney(setup(), [1]);
    const { tx } = withRow(s.prisma, [stored({ outcome: 'proposed' })]);
    await expect(
      reasonOf(s.service.start('v1', { targets: [FULL], remark: 'x' }, 'u1')),
    ).resolves.toMatchObject({ code: 'TEXT_REVISE_TARGET_BUSY' });
    expect(tx.llmOperation.create).not.toHaveBeenCalled();
    expect(tx.contentDraft.update).not.toHaveBeenCalled();
  });

  it('a building target blocks too; a decided one (accepted) does not', async () => {
    const busy = withMoney(setup(), [1]);
    withRow(busy.prisma, [stored({ outcome: 'building', after: null })]);
    await expect(
      reasonOf(busy.service.start('v1', { targets: [FULL], remark: 'x' }, 'u1')),
    ).resolves.toMatchObject({ code: 'TEXT_REVISE_TARGET_BUSY' });
    // Живая цель другого текста держит строку открытой, принятая того же - не мешает.
    const free = withMoney(setup(), [1]);
    const { tx } = withRow(free.prisma, [
      stored({ outcome: 'accepted' }),
      stored({ target: BRIEF, outcome: 'proposed', operationId: 'op2' }),
    ]);
    tx.llmOperation.create.mockResolvedValue({ id: 'op3' });
    const enqueue = jest.fn().mockResolvedValue(undefined);
    (free.service as unknown as { tasks: { enqueue: jest.Mock } }).tasks.enqueue = enqueue;
    await free.service.start('v1', { targets: [FULL], remark: 'x' }, 'u1');
    expect(tx.llmOperation.create).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('the estimate checks in the order of the start: the target (400) before busy (409); the remark is trimmed in the service', async () => {
    const { service, prisma } = setup();
    const section = { kind: 'summary', part: 'section', number: 1 } as const;
    withRow(prisma, [stored({ target: section, outcome: 'proposed' })]);
    // Замечание из пробелов - нет замечания: раздел без замечания - 400, а не 409 цели строки.
    await expect(
      reasonOf(service.estimate('v1', JSON.stringify([section]), '   ')),
    ).resolves.toMatchObject({ code: 'TEXT_REVISE_NOTHING_TO_DO', reason: 'no_keys_for_target' });
  });

  it('the estimate refuses a busy target the same way, without a lock', async () => {
    const { service, prisma } = setup();
    const { tx } = withRow(prisma, [stored({ outcome: 'proposed' })]);
    const targets = JSON.stringify([FULL]);
    await expect(reasonOf(service.estimate('v1', targets, 'x'))).resolves.toMatchObject({
      code: 'TEXT_REVISE_TARGET_BUSY',
    });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    await expect(
      reasonOf(service.estimate('v1', JSON.stringify([FULL, FULL]), 'x')),
    ).resolves.toMatchObject({ code: 'TEXT_REVISE_TARGET_UNKNOWN' });
  });
});

describe('parseTargets (the estimate query)', () => {
  const codeOf = (raw: string) => {
    try {
      parseTargets(raw);
      return null;
    } catch (error) {
      return (error as { response?: { code?: string } }).response?.code ?? null;
    }
  };

  it('not JSON, not an array, empty, more than 20 or a repeat - 400 TEXT_REVISE_TARGET_UNKNOWN', () => {
    const many = JSON.stringify(
      Array.from({ length: 21 }, (_, i) => ({ kind: 'summary', part: 'section', number: i + 1 })),
    );
    for (const raw of [
      'not json',
      '{"kind":"summary"}',
      '[]',
      many,
      JSON.stringify([FULL, FULL]),
    ]) {
      expect(codeOf(raw)).toBe('TEXT_REVISE_TARGET_UNKNOWN');
    }
    expect(parseTargets(JSON.stringify([FULL, BRIEF]))).toEqual([FULL, BRIEF]);
    const twenty = Array.from({ length: 20 }, (_, i) => ({
      kind: 'summary',
      part: 'section',
      number: i + 1,
    }));
    expect(parseTargets(JSON.stringify(twenty))).toHaveLength(20);
  });
});

describe('TextReviseService accept and discard (F10-1)', () => {
  it('a print that is not the proposal shown - 409 TEXT_REVISE_ITEM_NOT_PROPOSED, nothing is written', async () => {
    const { service, prisma, summaries } = setup();
    withRow(prisma, [stored()]);
    await expect(
      reasonOf(service.accept('d1', 0, { expectedPrint: 'another print' })),
    ).resolves.toMatchObject({ code: 'TEXT_REVISE_ITEM_NOT_PROPOSED' });
    expect(summaries.writeGuarded).not.toHaveBeenCalled();
  });

  it('Discard of a running target cancels its operation with the mark cleared; the target is discarded', async () => {
    const { service, prisma, tasks, handler } = setup();
    const { outcomes } = withRow(prisma, [
      stored({ outcome: 'building', after: null, regen: { operationId: 'op1' } }),
      stored({ target: BRIEF, outcome: 'proposed', operationId: 'op2' }),
    ]);
    const run = await service.discardItem('d1', 0);
    expect(tasks.cancelOperation).toHaveBeenCalledTimes(1);
    expect(tasks.cancelOperation).toHaveBeenCalledWith('op1', expect.any(Function));
    expect(handler.clearRegenMark).toHaveBeenCalledTimes(1);
    expect(handler.clearRegenMark).toHaveBeenCalledWith('op1', {});
    expect(outcomes()).toEqual(['discarded', 'proposed']);
    expect(run.items.map((i) => i.outcome)).toEqual(['discarded', 'proposed']);
  });

  it('Discard of a proposal cancels nothing; an accepted target stays accepted', async () => {
    const { service, prisma, tasks } = setup();
    const { outcomes } = withRow(prisma, [
      stored({ outcome: 'accepted' }),
      stored({ target: BRIEF, outcome: 'proposed', operationId: 'op2' }),
    ]);
    await service.discardItem('d1', 0);
    await service.discardItem('d1', 1);
    expect(tasks.cancelOperation).not.toHaveBeenCalled();
    expect(outcomes()).toEqual(['accepted', 'discarded']);
  });

  it('Discard run: a target a parallel start appended after the first read is closed and its operation cancelled too (L-019)', async () => {
    const { service, prisma, tasks } = setup();
    const { outcomes, status, append } = withRow(prisma, [
      stored({ outcome: 'building', after: null, regen: { operationId: 'op1' } }),
    ]);
    const cancel = tasks.cancelOperation.getMockImplementation();
    // Пока снималась первая операция, старт дописал цель со своей операцией.
    tasks.cancelOperation.mockImplementationOnce(async (id, after) => {
      append(
        stored({
          target: BRIEF,
          outcome: 'building',
          after: null,
          operationId: 'op9',
          regen: { operationId: 'op9' },
        }),
      );
      return cancel ? cancel(id, after) : true;
    });
    await service.discard('d1');
    expect(tasks.cancelOperation.mock.calls.map(([id]) => id)).toEqual(['op1', 'op9']);
    expect(outcomes()).toEqual(['discarded', 'discarded']);
    expect(status()).toBe('discarded');
  });

  it('Discard of a target: an operation the target got after the first read is cancelled too', async () => {
    const { service, prisma, tasks } = setup();
    const { append } = withRow(prisma, [stored({ outcome: 'proposed' })]);
    // Строка до замка - без отметки у цели 1; под замком цель 1 уже идёт операцией op9.
    prisma.contentDraft.findUnique.mockImplementationOnce(() => {
      const r = { id: 'd1', kind: 'text_revise', status: 'ready', bookVersionId: 'v1' };
      return Promise.resolve({
        ...r,
        language: 'en',
        operationId: 'op1',
        data: { items: [stored({ outcome: 'proposed' }), stored({ target: BRIEF })] },
        createdAt: new Date(0),
        updatedAt: new Date(0),
      });
    });
    append(
      stored({ target: BRIEF, outcome: 'building', after: null, regen: { operationId: 'op9' } }),
    );
    await service.discardItem('d1', 1);
    expect(tasks.cancelOperation.mock.calls.map(([id]) => id)).toEqual(['op9']);
  });

  it('Discard run cancels every running operation, discards live and failed targets and closes the row', async () => {
    const { service, prisma, tasks, handler } = setup();
    const { outcomes, status } = withRow(prisma, [
      stored({ outcome: 'building', after: null, regen: { operationId: 'op1' } }),
      stored({
        target: BRIEF,
        outcome: 'building',
        after: null,
        operationId: 'op2',
        regen: { operationId: 'op2' },
      }),
      stored({
        target: { kind: 'analysis', block: 'mainIdea' },
        outcome: 'accepted',
        operationId: 'op3',
      }),
      stored({
        target: { kind: 'summary', part: 'section', number: 1 },
        outcome: 'failed',
        operationId: 'op4',
      }),
    ]);
    const run = await service.discard('d1');
    expect(tasks.cancelOperation).toHaveBeenCalledTimes(2);
    expect(tasks.cancelOperation.mock.calls.map(([id]) => id)).toEqual(['op1', 'op2']);
    expect(handler.clearRegenMark.mock.calls.map(([id]) => id)).toEqual(['op1', 'op2']);
    expect(outcomes()).toEqual(['discarded', 'discarded', 'accepted', 'discarded']);
    expect(status()).toBe('discarded');
    expect(run.status).toBe('discarded');
  });
});
