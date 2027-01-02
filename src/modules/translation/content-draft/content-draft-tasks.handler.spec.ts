import { ContentDraft, LlmTask, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { LlmTaskService } from '../../llm-worker/llm-task.service';
import { LlmTaskContext } from '../../llm-worker/llm-task.types';
import { ContentDraftTasksHandler } from './content-draft-tasks.handler';
import { ContentDraftService } from './content-draft.service';
import { SummaryWriteHandler } from '../summary-write/summary-write.handler';
import { AnalysisWriteHandler } from '../analysis-write/analysis-write.handler';
import { WorldWriteHandler } from '../world-write/world-write.handler';
import { TextReviseHandler } from '../text-revise/text-revise.handler';

/**
 * Обработчик операций `draft` на подменённой базе: у задачи `content_draft` своих шагов нет -
 * строящаяся строка снятого вида (Summary `F05-10`, Analysis `F05-11`) отбрасывается путём дренажа
 * (F06-3, А1; F07-3a), строка хода под задачей заготовки - отказ; «Continue», отмена и деньги.
 */

const draftRow = (patch: Partial<ContentDraft> = {}): ContentDraft => ({
  id: 'd1',
  bookVersionId: 'v1',
  kind: 'analysis',
  status: 'building',
  language: 'en',
  operationId: 'op1',
  data: null,
  model: null,
  failedReason: null,
  dossierId: 'dos1',
  glossaryId: null,
  waitingFor: null,
  translationRunLanguageId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...patch,
});

const task = { id: 't1', operationId: 'op1', payload: { draftId: 'd1' } } as unknown as LlmTask;

/** Шагу снятого вида контекст исполнителя не нужен: ни вызова модели, ни аренды. */
const ctx = {} as LlmTaskContext;

function setup(row: ContentDraft | null) {
  const tx = { contentDraft: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) } };
  const prisma = {
    contentDraft: {
      findUnique: jest.fn().mockResolvedValue(row),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const run = (fn?: (t: typeof tx) => Promise<void>) =>
    (fn ? fn(tx) : Promise.resolve()).then(() => true);
  const tasks = {
    completeOperation: jest.fn((_id: string, fn?: (t: typeof tx) => Promise<void>) => run(fn)),
    failOperation: jest.fn((_id: string, fn?: (t: typeof tx) => Promise<void>) => run(fn)),
    pauseOperation: jest.fn().mockResolvedValue(true),
  };
  const drafts = {
    languageOf: jest.fn().mockResolvedValue('en'),
    discardRetired: jest.fn().mockResolvedValue(undefined),
  };
  const summaryWrite = {
    regenResume: jest.fn().mockResolvedValue([]),
    onRegenCancelled: jest.fn().mockResolvedValue(undefined),
  };
  const analysisWrite = {
    regenResume: jest.fn().mockResolvedValue([]),
    onRegenCancelled: jest.fn().mockResolvedValue(undefined),
  };
  const worldWrite = {
    regenResume: jest.fn().mockResolvedValue([]),
    onRegenCancelled: jest.fn().mockResolvedValue(undefined),
  };
  const textRevise = {
    regenResume: jest.fn().mockResolvedValue([{ kind: 'text_revise', operationId: 'op1' }]),
    onRegenCancelled: jest.fn().mockResolvedValue(undefined),
  };
  const handler = new ContentDraftTasksHandler(
    prisma as unknown as PrismaService,
    tasks as unknown as LlmTaskService,
    drafts as unknown as ContentDraftService,
    summaryWrite as unknown as SummaryWriteHandler,
    analysisWrite as unknown as AnalysisWriteHandler,
    worldWrite as unknown as WorldWriteHandler,
    textRevise as unknown as TextReviseHandler,
  );
  return {
    handler,
    prisma,
    tasks,
    tx,
    drafts,
    summaryWrite,
    analysisWrite,
    worldWrite,
    textRevise,
  };
}

describe('ContentDraftTasksHandler (F06-3, F07-3a)', () => {
  it.each(['summary_sections', 'summary_full', 'summary_brief', 'analysis'] as const)(
    'a building %s draft (retired kind) is discarded by the drain path, not failed',
    async (kind) => {
      const { handler, tasks, drafts } = setup(draftRow({ kind }));
      await expect(handler.handler.run(task, ctx)).resolves.toEqual({ kind: 'done' });
      expect(drafts.discardRetired).toHaveBeenCalledTimes(1);
      expect(drafts.discardRetired).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'd1', operationId: 'op1' }),
      );
      expect(tasks.failOperation).not.toHaveBeenCalled();
    },
  );

  it.each([
    'summary_write',
    'analysis_write',
    'world_write',
    'seo_core_write',
    'seo_meta_write',
    'faq_write',
  ] as const)(
    'a %s run row under a draft task - DRAFT_INPUT_MISSING, not discarded as retired',
    async (kind) => {
      const { handler, tx, drafts } = setup(draftRow({ kind }));
      await handler.handler.run(task, ctx);
      expect(drafts.discardRetired).not.toHaveBeenCalled();
      expect(tx.contentDraft.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.contentDraft.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { status: 'failed', failedReason: 'DRAFT_INPUT_MISSING' },
        }),
      );
    },
  );

  it('a retired draft that is no longer building - the step ends, nothing is discarded twice', async () => {
    const { handler, tasks, drafts } = setup(
      draftRow({ kind: 'summary_sections', status: 'discarded' }),
    );
    await expect(handler.handler.run(task, ctx)).resolves.toEqual({ kind: 'done' });
    expect(drafts.discardRetired).not.toHaveBeenCalled();
    expect(tasks.completeOperation).toHaveBeenCalledTimes(1);
    expect(tasks.completeOperation).toHaveBeenCalledWith('op1');
  });

  it('a draft that is no longer building - the step ends, nothing is written', async () => {
    const { handler, tasks } = setup(draftRow({ status: 'discarded' }));
    await expect(handler.handler.run(task, ctx)).resolves.toEqual({ kind: 'done' });
    expect(tasks.completeOperation).toHaveBeenCalledWith('op1');
  });

  it('money refusals pause the operation with their reason, others - STEP_FAILED', async () => {
    const { handler, tasks } = setup(draftRow());
    await handler.handler.onFailed?.(task, 'LLM_BUDGET_EXCEEDED:ceiling');
    await handler.handler.onFailed?.(task, 'LLM_PROVIDER_ERROR');
    expect(tasks.pauseOperation.mock.calls).toEqual([
      ['op1', 'CEILING_REACHED'],
      ['op1', 'STEP_FAILED'],
    ]);
  });

  it('cancel from the operations page - failed DRAFT_CANCELLED; resume only a building draft', async () => {
    const { handler, prisma } = setup(draftRow());
    const tx = { contentDraft: { updateMany: jest.fn() } };
    await handler.onCancelled({ id: 'op1' } as never, tx as unknown as Prisma.TransactionClient);
    expect(tx.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { operationId: 'op1', status: 'building' },
      data: { status: 'failed', failedReason: 'DRAFT_CANCELLED' },
    });
    await expect(handler.resumeTasks({ id: 'op1' } as never)).resolves.toEqual([
      expect.objectContaining({
        kind: 'content_draft',
        pairKey: 'op1:d1',
        payload: { draftId: 'd1' },
      }),
    ]);
    prisma.contentDraft.findUnique.mockResolvedValue(draftRow({ status: 'ready' }));
    await expect(handler.resumeTasks({ id: 'op1' } as never)).resolves.toEqual([]);
  });

  // Л1 `F07-1a`: строящийся ход анализа не уходит задачей заготовки (она отбила бы строку чужого
  // вида `DRAFT_INPUT_MISSING`); «Continue» хода анализа (`F07-1b`) ставит задачу `analysis_write`.
  it('«Continue» of a building analysis run enqueues the analysis_write task, not a draft task; cancel fails it like any row', async () => {
    const { handler, prisma } = setup(draftRow({ kind: 'analysis_write' }));
    await expect(handler.resumeTasks({ id: 'op1' } as never)).resolves.toEqual([
      expect.objectContaining({
        kind: 'analysis_write',
        operationId: 'op1',
        pairKey: 'op1:d1',
        payload: { draftId: 'd1' },
      }),
    ]);
    // Ход не строится (ready, failed, discarded) - продолжать нечего.
    prisma.contentDraft.findUnique.mockResolvedValue(
      draftRow({ kind: 'analysis_write', status: 'ready' }),
    );
    await expect(handler.resumeTasks({ id: 'op1' } as never)).resolves.toEqual([]);
    prisma.contentDraft.findUnique.mockResolvedValue(draftRow({ kind: 'analysis_write' }));
    const tx = { contentDraft: { updateMany: jest.fn() } };
    await handler.onCancelled({ id: 'op1' } as never, tx as unknown as Prisma.TransactionClient);
    expect(tx.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { operationId: 'op1', status: 'building' },
      data: { status: 'failed', failedReason: 'DRAFT_CANCELLED' },
    });
  });

  // F10-1 (задание п.13): строка «Revise» - `ready` сразу, её операция - операция первой цели;
  // «Continue» этой операции идёт путём перегенерации, а не «строка не строится - []».
  it('«Continue» of the first target of a ready revise row resumes the target by its operation mark', async () => {
    const { handler, textRevise } = setup(draftRow({ kind: 'text_revise', status: 'ready' }));
    await expect(handler.resumeTasks({ id: 'op1' } as never)).resolves.toEqual([
      { kind: 'text_revise', operationId: 'op1' },
    ]);
    expect(textRevise.regenResume).toHaveBeenCalledTimes(1);
    expect(textRevise.regenResume).toHaveBeenCalledWith({ id: 'op1' });
  });

  it('a cancelled operation clears the mark of a revise target too', async () => {
    const { handler, textRevise } = setup(null);
    const tx = { contentDraft: { updateMany: jest.fn() } };
    await handler.onCancelled({ id: 'op9' } as never, tx as unknown as Prisma.TransactionClient);
    expect(textRevise.onRegenCancelled).toHaveBeenCalledTimes(1);
  });
});

/**
 * Операция вида `draft` без строки - перегенерация текста хода (`F06-2`, Р2) или автозапуск (`F06-5`):
 * у перегенерации `translationRunId` нет никогда, автозапуск свою операцию закрывает сам - в ветку
 * перегенерации он не идёт ни на «Continue», ни на отмене (решение арбитра `F06 | F06-5`, Р4).
 */
describe('ContentDraftTasksHandler: операция автозапуска (F06-5)', () => {
  const tx = () =>
    ({ contentDraft: { updateMany: jest.fn() } }) as unknown as Prisma.TransactionClient;
  const autostartOp = { id: 'op1', translationRunId: 'r1' } as never;
  const regenOp = { id: 'op1', translationRunId: null } as never;

  it('без строки: Continue - пусто, отмена - без снятия отметок перегенерации', async () => {
    const { handler, summaryWrite } = setup(null);
    await expect(handler.resumeTasks(autostartOp)).resolves.toEqual([]);
    await handler.onCancelled(autostartOp, tx());
    expect(summaryWrite.regenResume).toHaveBeenCalledTimes(0);
    expect(summaryWrite.onRegenCancelled).toHaveBeenCalledTimes(0);
  });

  it('со строкой failed отказа старта: Continue - пусто, перегенерация не задета', async () => {
    const { handler, summaryWrite } = setup(
      draftRow({ kind: 'summary_write', status: 'failed', translationRunLanguageId: 'l1' }),
    );
    await expect(handler.resumeTasks(autostartOp)).resolves.toEqual([]);
    await handler.onCancelled(autostartOp, tx());
    expect(summaryWrite.regenResume).toHaveBeenCalledTimes(0);
    expect(summaryWrite.onRegenCancelled).toHaveBeenCalledTimes(0);
  });

  it('перегенерация (translationRunId нет) по-прежнему идёт в свою ветку', async () => {
    const { handler, summaryWrite } = setup(null);
    await handler.resumeTasks(regenOp);
    await handler.onCancelled(regenOp, tx());
    expect(summaryWrite.regenResume).toHaveBeenCalledTimes(1);
    expect(summaryWrite.onRegenCancelled).toHaveBeenCalledTimes(1);
  });

  it('перегенерация блока хода анализа (F07-1b): Continue ищет блок у хода анализа, если пересказ не нашёл; отмена снимает отметки у обоих видов', async () => {
    const { handler, summaryWrite, analysisWrite } = setup(null);
    const input = {
      kind: 'analysis_write',
      operationId: 'op1',
      payload: { draftId: 'd1', index: 2 },
    };
    analysisWrite.regenResume.mockResolvedValue([input]);
    await expect(handler.resumeTasks(regenOp)).resolves.toEqual([input]);
    expect(summaryWrite.regenResume).toHaveBeenCalledTimes(1);
    // Пересказ нашёл свой текст - ход анализа не опрашивается.
    summaryWrite.regenResume.mockResolvedValue([{ kind: 'summary_write' }]);
    analysisWrite.regenResume.mockClear();
    await handler.resumeTasks(regenOp);
    expect(analysisWrite.regenResume).not.toHaveBeenCalled();
    await handler.onCancelled(regenOp, tx());
    expect(analysisWrite.onRegenCancelled).toHaveBeenCalledTimes(1);
    expect(analysisWrite.onRegenCancelled).toHaveBeenCalledWith(regenOp, expect.anything());
    expect(summaryWrite.onRegenCancelled).toHaveBeenCalledTimes(1);
    expect(summaryWrite.onRegenCancelled).toHaveBeenCalledWith(regenOp, expect.anything());
  });

  // F08-4a, решение арбитра `F08 | F08-4` Q10: без своей ветки перегенерация мира не продолжалась
  // бы вовсе, а отмена не снимала бы её отметку - пункт оставался бы «перегенерируется» навсегда.
  it('перегенерация пункта хода мира (F08-4a): Continue находит его у хода мира, отмена снимает отметку', async () => {
    const { handler, worldWrite } = setup(null);
    const input = { kind: 'world_write', operationId: 'op1', payload: { draftId: 'd1', index: 1 } };
    worldWrite.regenResume.mockResolvedValue([input]);
    await expect(handler.resumeTasks(regenOp)).resolves.toEqual([input]);
    await handler.onCancelled(regenOp, tx());
    expect(worldWrite.onRegenCancelled).toHaveBeenCalledTimes(1);
    expect(worldWrite.onRegenCancelled).toHaveBeenCalledWith(regenOp, expect.anything());
  });
});

// F08-4a, Q10: ход мира продолжается своей задачей - иначе «Continue» ставил бы задачу заготовки,
// которая отбрасывает строку как чужую (`DRAFT_INPUT_MISSING`).
describe('ContentDraftTasksHandler: ход мира (F08-4a)', () => {
  it('«Continue» строящегося хода мира ставит задачу world_write', async () => {
    const { handler } = setup(draftRow({ kind: 'world_write' }));
    await expect(handler.resumeTasks({ id: 'op1' } as never)).resolves.toEqual([
      expect.objectContaining({
        kind: 'world_write',
        operationId: 'op1',
        pairKey: 'op1:d1',
        payload: { draftId: 'd1' },
      }),
    ]);
  });
});

// F09-3, Q2: ход «Build SEO core» продолжается своей задачей - без него в RUN_TASK «Continue» ставил бы
// задачу заготовки, и ход падал бы с `DRAFT_INPUT_MISSING`.
describe('ContentDraftTasksHandler: ход «Build SEO core» (F09-3)', () => {
  it('«Continue» строящегося хода SEO ставит задачу seo_core_write', async () => {
    const { handler } = setup(draftRow({ kind: 'seo_core_write' }));
    await expect(handler.resumeTasks({ id: 'op1' } as never)).resolves.toEqual([
      expect.objectContaining({
        kind: 'seo_core_write',
        operationId: 'op1',
        pairKey: 'op1:d1',
        payload: { draftId: 'd1' },
      }),
    ]);
  });

  // F09-6: ход меты — свой вид задачи; без строки в RUN_TASK «Continue» поставил бы задачу заготовки.
  it('«Continue» строящегося хода меты ставит задачу seo_meta_write', async () => {
    const { handler } = setup(draftRow({ kind: 'seo_meta_write' }));
    await expect(handler.resumeTasks({ id: 'op1' } as never)).resolves.toEqual([
      expect.objectContaining({
        kind: 'seo_meta_write',
        operationId: 'op1',
        pairKey: 'op1:d1',
        payload: { draftId: 'd1' },
      }),
    ]);
  });

  // F09-7a: ход «Write FAQ» — свой вид задачи, как у меты.
  it('«Continue» строящегося хода FAQ ставит задачу faq_write', async () => {
    const { handler } = setup(draftRow({ kind: 'faq_write' }));
    await expect(handler.resumeTasks({ id: 'op1' } as never)).resolves.toEqual([
      expect.objectContaining({
        kind: 'faq_write',
        operationId: 'op1',
        pairKey: 'op1:d1',
        payload: { draftId: 'd1' },
      }),
    ]);
  });
});
