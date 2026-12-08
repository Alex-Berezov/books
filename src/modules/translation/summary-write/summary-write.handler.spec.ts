import type { LlmTask } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { LlmTaskContext } from '../../llm-worker/llm-task.types';
import type { DraftGate, SummaryWriteFields } from './summary-write.fields';
import { SummaryWriteHandler } from './summary-write.handler';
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
