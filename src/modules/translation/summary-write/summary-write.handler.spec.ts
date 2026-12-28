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
    stageInputCeiling: jest.fn().mockResolvedValue({ maxInputChars: null }),
    getStageSetting: jest.fn().mockResolvedValue({ maxTokens: 100 }),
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
  const part = {
    target: 'full',
    number: null,
    author: () => ({ messages: [] }),
    review: () => ({ messages: [] }),
  };
  const gate = { allows: () => true, regen };
  const slot = { read: () => null, write: (d: unknown) => d };
  await expect(loop({ id: 'd1' }, gate, slot, part, 'op1', {})).rejects.toBe(stop);
  // Вход проверяющей меряется той цепочкой, что её позовёт; ход - живой настройкой (`T257`).
  expect(llm.stageInputCeiling).toHaveBeenCalledTimes(1);
  expect(llm.stageInputCeiling).toHaveBeenCalledWith('summary_review', regen ? review : {});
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

/** Обработчик Summary с подставками цикла части (`T257`). */
function partLoop(
  llm: object,
  slotPending: unknown = null,
  fields: object = { read: jest.fn().mockResolvedValue({ items: [] }) },
  slotWrite: (d: unknown, p?: unknown) => unknown = (d) => d,
): Promise<unknown> {
  const handler = new SummaryWriteHandler(
    {
      llmOperation: { findUnique: jest.fn().mockResolvedValue({ settingsSnapshot: null }) },
    } as unknown as PrismaService,
    llm as never,
    {} as never,
    {} as never,
    {} as never,
    fields as unknown as SummaryWriteFields,
  );
  const inner = handler as unknown as { loop: (...a: unknown[]) => Promise<unknown> };
  const part = {
    target: 'full',
    number: null,
    author: () => ({ messages: [{ role: 'user', content: 'a' }] }),
    // Запрос проверяющей больше границы, ответ автора (1 токен) - нет: исход задаёт сам запрос.
    review: () => ({ messages: [{ role: 'user', content: 'r'.repeat(2_000) }] }),
  };
  const gate = { allows: () => true, regen: false };
  const slot = { read: () => slotPending, write: slotWrite };
  return inner.loop({ id: 'd1' }, gate, slot, part, 'op1', {});
}

const fitLlm = (maxInputChars: number) => ({
  stageFit: jest.fn().mockResolvedValue({ fits: true }),
  stageInputCeiling: jest.fn().mockResolvedValue({ maxInputChars }),
  getStageSetting: jest.fn().mockResolvedValue({ maxTokens: 1 }),
  interactiveStageModels: jest.fn(),
});

/**
 * `T257` (г): вход автора влезает, запрос проверяющей - нет: «не удалось» до вызова, без платного
 * шага автора, который проверяющая потом отвергла бы `too_long`.
 */
it.each([
  ['the review input is too long', 1_000, 'failed'],
  ['the review input fits', 10_000, 'loop'],
])('%s: a part before the call', async (_name, maxInputChars, outcome) => {
  jest.spyOn(parts, 'loopSpec').mockReturnValue({} as never);
  const stop = new Error('stop at the loop');
  const run = jest.spyOn(qualityLoop, 'runQualityLoop').mockRejectedValue(stop);
  const llm = fitLlm(maxInputChars);
  const result = partLoop(llm);
  if (outcome === 'failed') {
    await expect(result).resolves.toMatchObject({
      verdict: 'failed',
      outcome: 'none',
      failedReason: 'DRAFT_TOO_LONG',
    });
    expect(run).not.toHaveBeenCalled();
  } else {
    await expect(result).rejects.toBe(stop);
    expect(run).toHaveBeenCalledTimes(1);
  }
  expect(llm.getStageSetting).toHaveBeenCalledTimes(1);
  expect(llm.getStageSetting).toHaveBeenCalledWith('summary_full_write');
});

/**
 * `T257`, /qa круг 1 (code-review): оплаченный текст части уже сохранён (обрыв после вызова) - вход
 * не меряется: смена настроек за паузу не бросает его `DRAFT_TOO_LONG`, цикл продолжает с него.
 */
it('the paid text of the part is kept: no measure, the loop resumes from it', async () => {
  jest.spyOn(parts, 'loopSpec').mockReturnValue({} as never);
  const stop = new Error('stop at the loop');
  const run = jest.spyOn(qualityLoop, 'runQualityLoop').mockRejectedValue(stop);
  const llm = fitLlm(1_000);
  const resume = { draft: 'Paid.', attempt: 1, authorModel: 'qwen/author' };
  const pending = { key: 'full', operationId: 'op1', resume };
  await expect(partLoop(llm, pending)).rejects.toBe(stop);
  expect(llm.stageFit).not.toHaveBeenCalled();
  expect(llm.stageInputCeiling).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][3]).toMatchObject({ resume });
});

/**
 * `T234 | Р1`: итог проверки каждого круга уходит в pending сразу после ответа проверяющей - с
 * номером круга и итогом проверки, чтобы повтор шага не оплатил её второй раз.
 */
it('the check of the redo is kept in pending with its attempt', async () => {
  jest.spyOn(parts, 'loopSpec').mockReturnValue({} as never);
  const stop = new Error('stop at the loop');
  const run = jest.spyOn(qualityLoop, 'runQualityLoop').mockRejectedValue(stop);
  const written: unknown[] = [];
  const fields = {
    read: jest.fn().mockResolvedValue({ items: [] }),
    mutate: jest.fn((_row: unknown, _gate: unknown, edit: (d: unknown) => unknown) =>
      Promise.resolve(edit({})),
    ),
  };
  await expect(
    partLoop(fitLlm(10_000), null, fields, (_d, pending) => {
      written.push(pending);
      return {};
    }),
  ).rejects.toBe(stop);
  const spec = run.mock.calls[0][3] as { onChecked: (c: unknown) => Promise<void> };
  const review = { kind: 'answered', model: 'openai/luna' };
  await spec.onChecked({
    draft: 'Redone.',
    attempt: 2,
    authorModel: 'qwen/author',
    remarks: [],
    review,
  });
  expect(written).toEqual([
    {
      key: 'full',
      operationId: 'op1',
      resume: {
        draft: 'Redone.',
        attempt: 2,
        authorModel: 'qwen/author',
        checked: { remarks: [], review },
      },
    },
  ]);
});
