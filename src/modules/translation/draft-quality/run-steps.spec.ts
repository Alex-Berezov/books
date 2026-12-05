import { Prisma } from '@prisma/client';
import { failRun, finishRun, nextStep, persistStepData, stepGone } from './run-steps';

/** Концы шага хода пересказа и анализа (`T178`): одна запись строки и одна операция на конец. */

const row = { id: 'd1', operationId: 'op1' } as never;

function fakeTasks() {
  const updateMany = jest.fn();
  const tx = { contentDraft: { updateMany } };
  const run = async (_id: string, fn?: (t: typeof tx) => Promise<void>) => fn?.(tx);
  return {
    updateMany,
    tasks: {
      completeOperation: jest.fn(run),
      failOperation: jest.fn(run),
    },
  };
}

describe('run steps', () => {
  it('stepGone closes the operation and writes no row', async () => {
    const { tasks, updateMany } = fakeTasks();
    expect(await stepGone(tasks as never, 'op1')).toEqual({ kind: 'done' });
    expect(tasks.completeOperation).toHaveBeenCalledTimes(1);
    expect(tasks.completeOperation).toHaveBeenCalledWith('op1');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('finishRun: one write - ready for the building row of this operation', async () => {
    const { tasks, updateMany } = fakeTasks();
    expect(await finishRun(tasks as never, row)).toEqual({ kind: 'done' });
    expect(tasks.completeOperation).toHaveBeenCalledTimes(1);
    expect(tasks.completeOperation.mock.calls[0][0]).toBe('op1');
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: 'building', operationId: 'op1' },
      data: { status: 'ready', waitingFor: null },
    });
  });

  it('failRun: the operation of the row fails, the reason is written once', async () => {
    const { tasks, updateMany } = fakeTasks();
    expect(await failRun(tasks as never, row, 'WHY')).toEqual({ kind: 'done' });
    expect(tasks.failOperation).toHaveBeenCalledTimes(1);
    expect(tasks.failOperation.mock.calls[0][0]).toBe('op1');
    expect(tasks.completeOperation).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: 'building' },
      data: { status: 'failed', failedReason: 'WHY' },
    });
  });

  describe('persistStepData / nextStep (A8: one write of the step data for step runs)', () => {
    const writer = (count: number) => ({
      contentDraft: { updateMany: jest.fn(() => Promise.resolve({ count })) },
    });
    const tasks = () => ({
      completeOperation: jest.fn(() => Promise.resolve()),
      failOperation: jest.fn(() => Promise.resolve()),
    });

    it('writes only while the run is built by this operation and refreshes row.data', async () => {
      const db = writer(1);
      const row = { id: 'd1', operationId: 'op-1', data: null as Prisma.JsonValue };
      await expect(persistStepData(db as never, row, { step: 2 })).resolves.toBe(true);
      expect(db.contentDraft.updateMany).toHaveBeenCalledTimes(1);
      expect(db.contentDraft.updateMany).toHaveBeenCalledWith({
        where: { id: 'd1', status: 'building', operationId: 'op-1' },
        data: { data: { step: 2 } },
      });
      expect(row.data).toEqual({ step: 2 });
    });

    it('a row that is gone keeps row.data', async () => {
      const row = { id: 'd1', operationId: 'op-1', data: { step: 1 } as Prisma.JsonValue };
      await expect(persistStepData(writer(0) as never, row, { step: 2 })).resolves.toBe(false);
      expect(row.data).toEqual({ step: 1 });
    });

    it('nextStep continues after the write; a gone row closes the operation', async () => {
      const row = { id: 'd1', operationId: 'op-1', data: null as Prisma.JsonValue };
      const live = tasks();
      await expect(nextStep(writer(1) as never, live as never, row, {})).resolves.toEqual({
        kind: 'continue',
      });
      expect(live.completeOperation).not.toHaveBeenCalled();
      const gone = tasks();
      await expect(nextStep(writer(0) as never, gone as never, row, {})).resolves.toEqual({
        kind: 'done',
      });
      expect(gone.completeOperation).toHaveBeenCalledTimes(1);
      expect(gone.completeOperation).toHaveBeenCalledWith('op-1');
    });
  });
});
