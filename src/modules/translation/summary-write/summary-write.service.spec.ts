import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { LlmBudgetService } from '../../llm/llm-budget.service';
import { LlmService } from '../../llm/llm.service';
import { LlmTaskService } from '../../llm-worker/llm-task.service';
import { llmTaskConflict } from '../../llm-worker/llm-worker.errors';
import { ContentDraftService } from '../content-draft/content-draft.service';
import { PREVIOUS_BATCH } from '../draft-quality/run-regen';
import { DRAFT_LIMIT_FACTOR } from '../content-draft/content-draft.constants';
import { proposalPrint, readWriteData } from './summary-write.data';
import { SummaryWriteFields } from './summary-write.fields';
import { SummaryWriteHandler } from './summary-write.handler';
import { SummaryWriteService } from './summary-write.service';

/**
 * «Accept all» (`tech.md` §5): отказ по одному - 409 со списком уже записанного, и пустым тоже -
 * клиент отличает «ничего не записано» от «неизвестно» (ревью `F06-3`, перенесено в `F06-5`).
 */

const proposed = (number: number) => ({
  target: 'section',
  number,
  text: 'Text.',
  outcome: 'proposed',
  verdict: 'ok',
  regen: null,
});

/** Отпечаток раздела так, как его видит сервис, - после чтения данных хода. */
const printOf = (number: number) =>
  proposalPrint(readWriteData({ items: [proposed(number)] }).items[0]);

function setup() {
  const row = {
    id: 'd1',
    kind: 'summary_write',
    status: 'ready',
    data: { items: [proposed(1), proposed(2)] },
  };
  const prisma = { contentDraft: { findUnique: jest.fn().mockResolvedValue(row) } };
  const fields = {
    settle: jest.fn(),
    settleEach: jest.fn().mockResolvedValue(undefined),
    chapterChanges: jest.fn().mockResolvedValue([]),
    accept: jest.fn(),
    noteSeo: jest.fn().mockResolvedValue(undefined),
  };
  const service = new SummaryWriteService(
    prisma as unknown as PrismaService,
    {} as LlmService,
    {} as LlmBudgetService,
    {} as LlmTaskService,
    {} as ContentDraftService,
    fields as unknown as SummaryWriteFields,
    {} as SummaryWriteHandler,
  );
  return { service, fields, row };
}

async function refusal(service: SummaryWriteService): Promise<Record<string, unknown>> {
  const error: unknown = await service.acceptAll('d1').catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ConflictException);
  return (error as ConflictException).getResponse() as Record<string, unknown>;
}

describe('SummaryWriteService.acceptAll: отказ посреди', () => {
  it('отказ на первом тексте - 409 с пустым acceptedIndexes', async () => {
    const { service, fields } = setup();
    fields.accept.mockRejectedValueOnce(llmTaskConflict('SUMMARY_FIELD_CHANGED', 'changed'));
    const body = await refusal(service);
    expect(body).toMatchObject({ code: 'SUMMARY_FIELD_CHANGED', acceptedIndexes: [] });
  });

  it('отказ после принятого - 409 со списком принятых', async () => {
    const { service, fields } = setup();
    fields.accept
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(llmTaskConflict('SUMMARY_FIELD_CHANGED', 'changed'));
    const body = await refusal(service);
    expect(body).toMatchObject({
      code: 'SUMMARY_FIELD_CHANGED',
      acceptedIndexes: [0],
      stoppedIndex: 1,
    });
  });
});

describe('SummaryWriteService.acceptAll: учёт SEO один раз после всех пунктов (F09-5)', () => {
  it('все приняты - пункты без своего учёта, затем один noteSeo с отметкой ядра', async () => {
    const { service, fields } = setup();
    (service as unknown as { get: jest.Mock }).get = jest.fn().mockResolvedValue({});
    await service.acceptAll('d1');
    expect(fields.accept).toHaveBeenCalledTimes(2);
    expect(fields.accept).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: 'd1' }),
      0,
      false,
      {},
      { noteSeo: false },
    );
    expect(fields.accept).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: 'd1' }),
      1,
      false,
      {},
      { noteSeo: false },
    );
    expect(fields.noteSeo).toHaveBeenCalledTimes(1);
    expect(fields.noteSeo).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'd1' }),
      expect.anything(),
      true,
    );
    expect(fields.noteSeo.mock.invocationCallOrder[0]).toBeGreaterThan(
      fields.accept.mock.invocationCallOrder[1],
    );
  });

  it('список показанных: принимается только он, с отпечатком и читателем (T196)', async () => {
    const { service, fields } = setup();
    jest.spyOn(service, 'get').mockResolvedValue({} as never);
    const print = printOf(2);
    await service.acceptAll('d1', { items: [{ index: 1, print }], readerId: 'u1' });
    expect(fields.accept).toHaveBeenCalledTimes(1);
    expect(fields.accept).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'd1' }),
      1,
      false,
      { expectedPrint: print, readerId: 'u1' },
      { noteSeo: false },
    );
  });

  it('устаревший отпечаток в конце списка - 409 до первой записи (T196)', async () => {
    const { service, fields } = setup();
    const items = [
      { index: 0, print: printOf(1) },
      { index: 1, print: 'stale' },
    ];
    await expect(service.acceptAll('d1', { items, readerId: 'u1' })).rejects.toMatchObject({
      response: { code: 'SUMMARY_PROPOSAL_CHANGED' },
    });
    expect(fields.accept).not.toHaveBeenCalled();
  });

  it('ждущий раздел вне списка не решается, смена глав - только по списку; чужой отпечаток - 409 до записи (T196)', async () => {
    const { service, fields, row } = setup();
    jest.spyOn(service, 'get').mockResolvedValue({} as never);
    row.data.items[0].outcome = 'waiting';
    await service.acceptAll('d1', { items: [{ index: 1, print: printOf(2) }], readerId: 'u1' });
    expect(fields.settleEach).toHaveBeenCalledTimes(1);
    expect(fields.settleEach).toHaveBeenCalledWith(row, expect.anything(), []);
    const [[, , shown]] = fields.chapterChanges.mock.calls as [
      [unknown, unknown, (i: number) => boolean],
    ];
    expect([shown(0), shown(1)]).toEqual([false, true]);
    const changed = { response: { code: 'SUMMARY_PROPOSAL_CHANGED' } };
    await expect(
      service.acceptAll('d1', { items: [{ index: 0, print: 'stale' }] }),
    ).rejects.toMatchObject(changed);
    await expect(service.accept('d1', 0, false, { expectedPrint: 'stale' })).rejects.toMatchObject(
      changed,
    );
    expect(fields.settle).not.toHaveBeenCalled();
    expect(fields.settleEach).toHaveBeenCalledTimes(1);
  });

  it('ждущие разделы досылаются одним вызовом до отказа о смене глав (LEGACY-511)', async () => {
    const { service, fields, row } = setup();
    row.data.items.forEach((item) => (item.outcome = 'waiting'));
    fields.chapterChanges.mockResolvedValueOnce([1]);
    expect(await refusal(service)).toMatchObject({ code: 'ACCEPT_ALL_CHAPTER_CHANGE' });
    expect(fields.settleEach).toHaveBeenCalledTimes(1);
    expect(fields.settleEach).toHaveBeenCalledWith(row, expect.anything(), [0, 1]);
    expect(fields.settle).not.toHaveBeenCalled();
  });

  it('отказ после принятого - учёт всё равно один раз: принятый текст уже в поле', async () => {
    const { service, fields } = setup();
    fields.accept
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(llmTaskConflict('SUMMARY_FIELD_CHANGED', 'changed'));
    await refusal(service);
    expect(fields.noteSeo).toHaveBeenCalledTimes(1);
  });

  it('отказ на первом - ничего не принято, учёта нет', async () => {
    const { service, fields } = setup();
    fields.accept.mockRejectedValueOnce(llmTaskConflict('SUMMARY_FIELD_CHANGED', 'changed'));
    await refusal(service);
    expect(fields.noteSeo).not.toHaveBeenCalled();
  });
});

/** Круг 3 F09-5 (code-review): «Discard» пересчитывает сводку черновика, без пересчёта ядра. */
describe('SummaryWriteService.discardItem: сводка покрытия после «Discard» (F09-5)', () => {
  function discardSetup(outcome: string) {
    const { service, fields } = setup();
    const mutate = jest.fn((_row: unknown, _gate: unknown, fn: (d: object) => unknown) => {
      const next = fn({
        written: { sections: {} },
        items: [{ ...proposed(1), outcome }, proposed(2)],
      });
      return Promise.resolve(next);
    });
    Object.assign(fields, { mutate });
    jest.spyOn(service, 'get').mockResolvedValue({} as never);
    return { service, fields, mutate };
  }

  it('отброшено - сводка черновика пересчитана, ядро не трогается', async () => {
    const { service, fields, mutate } = discardSetup('proposed');
    await service.discardItem('d1', 0);
    expect(fields.noteSeo).toHaveBeenCalledTimes(1);
    expect(fields.noteSeo).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'd1' }),
      expect.anything(),
      false,
    );
    expect(fields.noteSeo.mock.invocationCallOrder[0]).toBeGreaterThan(
      mutate.mock.invocationCallOrder[0],
    );
  });

  it('не предложение - 409, учёта нет', async () => {
    const { service, fields } = discardSetup('accepted');
    await expect(service.discardItem('d1', 0)).rejects.toBeInstanceOf(ConflictException);
    expect(fields.noteSeo).not.toHaveBeenCalled();
  });
});

describe('SummaryWriteService.start: прежние ходы (T191, LEGACY-498)', () => {
  it('ручной старт отбрасывает все прежние ходы порциями и отменяет перегенерации каждого', async () => {
    const batch = Array.from({ length: PREVIOUS_BATCH }, (_, n) => ({
      id: `a${String(n).padStart(3, '0')}`,
      operationIds: n === 0 ? ['op-0'] : [],
    }));
    const pages = [batch, [{ id: 'b', operationIds: ['op-1'] }]];
    let reads = 0;
    const tx = {
      // Порции прежних ходов - по тексту запроса; прочие `$queryRaw` (замок) - пусто.
      $queryRaw: jest.fn((strings: TemplateStringsArray) =>
        Promise.resolve(
          strings.join('?').includes('jsonb_path_query_array') ? (pages[reads++] ?? []) : [],
        ),
      ),
      contentDraft: {
        findMany: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 101 }),
        create: jest.fn().mockResolvedValue({ id: 'new', bookVersionId: 'v1', language: 'en' }),
      },
      llmOperation: { create: jest.fn().mockResolvedValue({ id: 'op-new' }) },
    };
    const db = { $transaction: jest.fn((cb: (t: unknown) => Promise<unknown>) => cb(tx)) };
    const tasks = {
      enqueue: jest.fn().mockResolvedValue(undefined),
      cancelOperation: jest.fn().mockResolvedValue(true),
    };
    const llm = { assertEnabled: jest.fn(), operationData: jest.fn().mockResolvedValue({}) };
    const budget = { ceilingReached: jest.fn().mockResolvedValue(false) };
    const service = new SummaryWriteService(
      db as unknown as PrismaService,
      llm as unknown as LlmService,
      budget as unknown as LlmBudgetService,
      tasks as unknown as LlmTaskService,
      {} as ContentDraftService,
      {} as SummaryWriteFields,
      { clearRegenMark: jest.fn() } as unknown as SummaryWriteHandler,
    );
    const internals = service as unknown as Record<string, unknown>;
    internals.estimateOf = jest.fn().mockResolvedValue({
      suggestedLimitUsd: new Prisma.Decimal(1),
      contextLimitUsd: new Prisma.Decimal(0),
      language: 'en',
      dto: { dossier: null },
      context: { run: null },
    });
    internals.ownership = jest.fn().mockResolvedValue([[], []]);
    jest.spyOn(service, 'get').mockResolvedValue({ id: 'new' } as never);

    await service.start('v1', undefined, 'u1');

    expect(reads).toBe(2);
    expect(tx.contentDraft.findMany).not.toHaveBeenCalled();
    expect(tx.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { bookVersionId: 'v1', kind: 'summary_write', status: { in: ['ready', 'failed'] } },
      data: { status: 'discarded' },
    });
    expect((tasks.cancelOperation.mock.calls as Array<[string]>).map(([id]) => id)).toEqual([
      'op-0',
      'op-1',
    ]);
  });
});

// Синхронная модель проверки перегенерации - не из настроек этапа: она уходит в снимок операции
// вместе с лимитом из той же оценки (`T252`), иначе у её вызова нет цены в журнале.
describe('SummaryWriteService.regenerate: the snapshot of the operation (T252)', () => {
  it('passes the review chain of the estimate and its limit to operationData', async () => {
    const stop = new Error('stop after operationData');
    const llm = { assertEnabled: jest.fn(), operationData: jest.fn().mockRejectedValue(stop) };
    const service = new SummaryWriteService(
      {} as PrismaService,
      llm as unknown as LlmService,
      { ceilingReached: jest.fn().mockResolvedValue(false) } as unknown as LlmBudgetService,
      {} as LlmTaskService,
      {} as ContentDraftService,
      {} as SummaryWriteFields,
      {} as SummaryWriteHandler,
    );
    const internals = service as unknown as Record<string, unknown>;
    internals.row = jest.fn().mockResolvedValue({ id: 'd1', bookVersionId: 'v1', data: {} });
    internals.itemOf = jest.fn().mockReturnValue({ target: 'full', regen: null });
    internals.regenUsd = jest.fn().mockResolvedValue({
      usd: new Prisma.Decimal('0.2'),
      models: ['openai/luna', 'openai/luna:batch'],
    });

    await expect(service.regenerate('d1', 0, null, 'u1')).rejects.toBe(stop);
    expect(llm.operationData).toHaveBeenCalledTimes(1);
    expect(llm.operationData).toHaveBeenCalledWith(
      expect.objectContaining({
        limitUsd: new Prisma.Decimal('0.2').mul(DRAFT_LIMIT_FACTOR),
        models: ['openai/luna', 'openai/luna:batch'],
      }),
    );
  });
});
