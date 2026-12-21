import type { LlmTask } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { LlmTaskContext } from '../../llm-worker/llm-task.types';
import type { DraftGate, SummaryWriteFields } from './summary-write.fields';
import { SummaryWriteHandler } from './summary-write.handler';
import * as qualityLoop from '../draft-quality/quality-loop';
import * as parts from './summary-write.parts';

afterEach(() => jest.restoreAllMocks());

/** `LEGACY-511`: тексты, не дошедшие до поля, шаг досылает одним вызовом - с одним учётом SEO. */
it('a step settles all waiting texts of the run by one call', async () => {
  jest.spyOn(parts, 'runPlanOf').mockReturnValue([{} as never, {} as never]);
  const row = {
    id: 'd1',
    kind: 'summary_write',
    status: 'building',
    operationId: 'op1',
    dossierId: 'dos1',
  };
  const items = ['waiting', 'written', 'waiting'].map((outcome) => ({ outcome }));
  const stop = new Error('stop after the settling');
  const fields = {
    mutate: jest.fn().mockResolvedValue({ items, plannedSections: 2 }),
    settle: jest.fn(),
    settleEach: jest.fn().mockRejectedValue(stop),
  };
  const none = {} as never;
  const handler = new SummaryWriteHandler(
    {
      contentDraft: { findUnique: jest.fn().mockResolvedValue(row) },
      bookDossier: { findUnique: jest.fn().mockResolvedValue({ data: {} }) },
    } as unknown as PrismaService,
    none,
    none,
    none,
    none,
    fields as unknown as SummaryWriteFields,
  );
  const task = { operationId: 'op1', payload: { draftId: 'd1' } } as unknown as LlmTask;
  await expect(handler.handler.run(task, {} as LlmTaskContext)).rejects.toBe(stop);
  expect(fields.settleEach).toHaveBeenCalledTimes(1);
  expect(fields.settleEach).toHaveBeenCalledWith(row, expect.anything(), [0, 2]);
  const [[, gate]] = fields.settleEach.mock.calls as [[unknown, DraftGate]];
  // Досылка - под условием этого хода: чужая операция её не проходит.
  expect(gate.allows(row as never, {} as never)).toBe(true);
  expect(gate.allows({ ...row, operationId: 'op2' } as never, {} as never)).toBe(false);
  expect(fields.settle).not.toHaveBeenCalled();
});

/**
 * Перегенерацию ждёт редактор (`T252`, как у анализа `T247`): проверка - синхронной цепочкой
 * снимка (`stepReviewModels`), автор - моделями снимка; часть хода - проверка моделями снимка.
 */
it.each([
  ['a regeneration', true, { model: 'openai/luna', fallbacks: ['openai/luna:batch'] }],
  ['a step of the run', false, { model: 'openai/luna:batch', fallbacks: [] }],
])('%s: the review models of a part', async (_name, regen, review) => {
  const spec = jest.spyOn(parts, 'loopSpec').mockReturnValue({} as never);
  const stop = new Error('stop at the loop');
  jest.spyOn(qualityLoop, 'runQualityLoop').mockRejectedValue(stop);
  const snapshot = {
    stages: [
      { stage: 'summary_review', model: 'openai/luna:batch', fallbacks: [] },
      { stage: 'summary_full_write', model: 'qwen/author:batch', fallbacks: [] },
    ],
  };
  const llm = {
    stageFit: jest.fn().mockResolvedValue({ fits: true }),
    interactiveStageModels: jest
      .fn()
      .mockResolvedValue({ model: 'openai/luna', fallbacks: ['openai/luna:batch'] }),
  };
  const handler = new SummaryWriteHandler(
    {
      llmOperation: { findUnique: jest.fn().mockResolvedValue({ settingsSnapshot: snapshot }) },
    } as unknown as PrismaService,
    llm as never,
    {} as never,
    {} as never,
    {} as never,
    { read: jest.fn().mockResolvedValue({ items: [] }) } as unknown as SummaryWriteFields,
  );
  const loop = (handler as unknown as { loop: (...a: unknown[]) => Promise<unknown> }).loop.bind(
    handler,
  );
  const part = { target: 'full', number: null, author: () => ({ messages: [] }) };
  const gate = { allows: () => true, regen };
  const slot = { read: () => null, write: (d: unknown) => d };
  await expect(loop({ id: 'd1' }, gate, slot, part, 'op1', {})).rejects.toBe(stop);
  expect(spec).toHaveBeenCalledTimes(1);
  expect(spec).toHaveBeenCalledWith(part, {
    author: { model: 'qwen/author:batch', fallbacks: [] },
    review,
  });
  expect(llm.interactiveStageModels).toHaveBeenCalledTimes(regen ? 1 : 0);
  if (regen) {
    // Цепочка проверки Summary из снимка операции, а не чужого этапа и не живая настройка.
    expect(llm.interactiveStageModels).toHaveBeenCalledWith('summary_review', {
      model: 'openai/luna:batch',
      fallbacks: [],
    });
  }
});
