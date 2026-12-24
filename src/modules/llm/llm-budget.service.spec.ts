import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { LLM_BUDGET_ID, LlmBudgetService } from './llm-budget.service';

/**
 * Строку потолка создаёт миграция, код её не создаёт (решение арбитра `F05 | F05-1`, В4).
 * Нет строки - отказ закрыто, а не «потолка нет - значит, можно».
 */
describe('LLM budget without the ceiling row', () => {
  it('refuses every reserve at the ceiling level and creates nothing', async () => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      llmCall: { create: jest.fn() },
      llmOperation: { findUnique: jest.fn() },
    };
    const prisma = {
      $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaService;
    const budget = new LlmBudgetService(prisma);

    await expect(
      budget.reserve({
        operationId: 'op',
        stage: 's',
        requestedModel: 'm',
        attempt: 1,
        estimateUsd: new Prisma.Decimal('0.01'),
      }),
    ).rejects.toMatchObject({ code: 'LLM_BUDGET_EXCEEDED', level: 'ceiling' });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.llmCall.create).not.toHaveBeenCalled();
  });
});

describe('ceilingReached (refusal at the entry, В11)', () => {
  const withBudget = (row: object | null) =>
    new LlmBudgetService({
      llmBudget: { findUnique: jest.fn().mockResolvedValue(row) },
    } as unknown as PrismaService);
  const d = (v: string) => new Prisma.Decimal(v);

  it('no ceiling row or a zero ceiling is reached', async () => {
    expect(await withBudget(null).ceilingReached()).toBe(true);
    expect(
      await withBudget({
        ceilingUsd: d('0'),
        reservedUsd: d('0'),
        spentUsd: d('0'),
      }).ceilingReached(),
    ).toBe(true);
  });

  it('reserved money counts as spent, like the reserve itself', async () => {
    expect(
      await withBudget({
        ceilingUsd: d('10'),
        reservedUsd: d('6'),
        spentUsd: d('4'),
      }).ceilingReached(),
    ).toBe(true);
    expect(
      await withBudget({
        ceilingUsd: d('10'),
        reservedUsd: d('5'),
        spentUsd: d('4'),
      }).ceilingReached(),
    ).toBe(false);
  });
});

/**
 * Запись строки LlmBudget фактом вызова и счёт чистки (Р21): параметры UPDATE и ветка
 * проигрыша, которых e2e по эффекту в базе не различает (решение арбитра `T262 | LEGACY-521`).
 */
describe('settle and releaseStaleCalls (Р21)', () => {
  type Raw = jest.Mock<Promise<unknown>, [TemplateStringsArray, ...unknown[]]>;
  const sql = (call: [TemplateStringsArray, ...unknown[]]) => call[0].join('?');
  const setup = (returning: Array<{ reservedUsd: string; operationId: string }>) => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue(returning) as Raw,
      $executeRaw: jest.fn().mockResolvedValue(1) as Raw,
    };
    const prisma = {
      $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
      $queryRaw: jest.fn() as Raw,
    };
    return { tx, prisma, budget: new LlmBudgetService(prisma as unknown as PrismaService) };
  };
  const outcome = {
    costUsd: new Prisma.Decimal('0.25'),
    costEstimated: true,
    durationMs: 1,
    errorClass: 'stale',
  };

  it('a won settle books the call into LlmBudget: reserve from RETURNING out, cost in', async () => {
    const { tx, budget } = setup([{ reservedUsd: '0.3', operationId: 'op-1' }]);

    expect(await budget.settle('call-1', outcome)).toBe(true);

    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    const [first, second] = tx.$executeRaw.mock.calls;
    expect(sql(first)).toContain('UPDATE "LlmBudget"');
    expect(sql(first)).toContain('"reservedUsd" = GREATEST("reservedUsd" - ?::numeric, 0)');
    expect(sql(first)).toContain('"spentUsd" = "spentUsd" + ?::numeric');
    expect(first.slice(1)).toEqual(['0.3', '0.25000000', LLM_BUDGET_ID]);
    expect(sql(second)).toContain('UPDATE "LlmOperation"');
    expect(second.slice(1)).toEqual(['0.3', '0.25000000', 'op-1']);
  });

  it('a lost settle (fact already written) touches no budget and returns false', async () => {
    const { tx, budget } = setup([]);

    expect(await budget.settle('call-1', outcome)).toBe(false);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('releaseStaleCalls counts only the settles it won', async () => {
    const { prisma, budget } = setup([]);
    prisma.$queryRaw.mockResolvedValue([
      { id: 'won', reservedUsd: '0.1', ageMs: 70_000 },
      { id: 'lost', reservedUsd: '0.2', ageMs: 80_000 },
    ]);
    const settle = jest
      .spyOn(budget, 'settle')
      .mockImplementation((callId) => Promise.resolve(callId === 'won'));

    expect(await budget.releaseStaleCalls(1_000)).toBe(1);
    expect(settle).toHaveBeenCalledTimes(2);
    expect(settle).toHaveBeenCalledWith(
      'won',
      expect.objectContaining({
        costUsd: new Prisma.Decimal('0.1'),
        costEstimated: true,
        errorClass: 'stale',
        onlyWithoutBatch: true,
      }),
    );
  });
});
