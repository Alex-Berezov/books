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

/**
 * Соседи раздела для сверки начала (решение арбитра `F09 | F09-11`, хвост F): у хода -
 * предыдущий по плану, у перегенерации - оба; сохранённый редактором текст - раньше текста хода,
 * сосед без текста не идёт.
 */
describe('the neighbours of a section for the check of its opening', () => {
  const plan = [1, 2, 3].map((number) => ({
    number,
    title: `S${number}`,
    chapters: [number],
    why: '',
  }));
  const item = (number: number, text: string, verdict = 'ok') => ({
    target: 'section',
    number,
    title: `S${number}`,
    text,
    verdict,
  });
  const row = { bookVersionId: 'v1', language: 'en' };

  function setup(saved: Array<{ number: number; title: string; text: string }>) {
    const sectionPart = jest.spyOn(parts, 'sectionPart').mockReturnValue({} as never);
    const db = {
      chapter: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ number: 2, title: 'Chapter 2', content: '<p>Text.</p>' }]),
      },
      bookSummarySection: { findMany: jest.fn().mockResolvedValue(saved) },
    };
    const handler = new SummaryWriteHandler(
      db as unknown as PrismaService,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const inner = handler as unknown as {
      nextPart: (...a: unknown[]) => Promise<unknown>;
      partFor: (...a: unknown[]) => Promise<unknown>;
    };
    return { sectionPart, inner, findSaved: db.bookSummarySection.findMany };
  }

  it('a step of the run checks against the previous section only, saved texts of this version', async () => {
    const { sectionPart, inner, findSaved } = setup([]);
    const data = { items: [item(1, 'Run one.')] };
    await inner.nextPart(row, data, plan, {}, null);
    expect(sectionPart).toHaveBeenCalledTimes(1);
    expect(sectionPart.mock.calls[0][3]).toEqual([{ label: 'section 1', text: 'Run one.' }]);
    expect(findSaved).toHaveBeenCalledTimes(1);
    expect(findSaved).toHaveBeenCalledWith({
      where: { bookVersionId: 'v1', number: { in: [1] } },
      select: { number: true, title: true, text: true },
      take: 1,
    });
  });

  it('a regeneration checks against both neighbours; the saved text wins over the text of the run', async () => {
    const { sectionPart, inner, findSaved } = setup([
      { number: 1, title: 'S1', text: '<p>Saved one.</p>' },
    ]);
    const data = { items: [item(1, 'Run one.'), item(2, 'Two.'), item(3, 'Run three.')] };
    await inner.partFor(row, data, plan, {}, data.items[1], null);
    expect(findSaved).toHaveBeenCalledTimes(1);
    expect(findSaved).toHaveBeenCalledWith({
      where: { bookVersionId: 'v1', number: { in: [1, 3] } },
      select: { number: true, title: true, text: true },
      take: 2,
    });
    expect(sectionPart).toHaveBeenCalledTimes(1);
    expect(sectionPart.mock.calls[0][3]).toEqual([
      { label: 'section 1', text: 'Saved one.' },
      { label: 'section 3', text: 'Run three.' },
    ]);
  });

  it('a saved section with an empty text gives way to the text of the run', async () => {
    const { sectionPart, inner } = setup([{ number: 1, title: 'S1', text: '<p></p>' }]);
    const data = { items: [item(1, 'Run one.'), item(2, 'Two.')] };
    await inner.partFor(row, data, plan, {}, data.items[1], null);
    expect(sectionPart).toHaveBeenCalledTimes(1);
    expect(sectionPart.mock.calls[0][3]).toEqual([{ label: 'section 1', text: 'Run one.' }]);
  });

  it('the edges of the plan: the first section of the run asks nothing, a regeneration of the last one has one neighbour', async () => {
    const first = setup([]);
    await first.inner.nextPart(row, { items: [] }, plan, {}, null);
    expect(first.findSaved).not.toHaveBeenCalled();
    expect(first.sectionPart).toHaveBeenCalledTimes(1);
    expect(first.sectionPart.mock.calls[0][3]).toEqual([]);
    jest.restoreAllMocks();
    const last = setup([]);
    const data = { items: [item(1, 'One.'), item(2, 'Run two.'), item(3, 'Three.')] };
    await last.inner.partFor(row, data, plan, {}, data.items[2], null);
    expect(last.findSaved).toHaveBeenCalledTimes(1);
    expect(last.findSaved).toHaveBeenCalledWith(
      expect.objectContaining({ where: { bookVersionId: 'v1', number: { in: [2] } }, take: 1 }),
    );
    expect(last.sectionPart).toHaveBeenCalledTimes(1);
    expect(last.sectionPart.mock.calls[0][3]).toEqual([{ label: 'section 2', text: 'Run two.' }]);
  });

  // Решение арбитра `F09-11 | круг 3` (Н2): на заполненной версии ход сверяет новые соседние начала.
  it('a step of the run on a version with saved sections takes the text of the run first', async () => {
    const { sectionPart, inner } = setup([{ number: 1, title: 'S1', text: '<p>Old one.</p>' }]);
    const data = { items: [item(1, 'Run one.')] };
    await inner.nextPart(row, data, plan, {}, null);
    expect(sectionPart).toHaveBeenCalledTimes(1);
    expect(sectionPart.mock.calls[0][3]).toEqual([{ label: 'section 1', text: 'Run one.' }]);
  });

  it('a step of the run without a text of the run takes the saved one', async () => {
    const { sectionPart, inner } = setup([{ number: 1, title: 'S1', text: '<p>Old one.</p>' }]);
    const data = { items: [item(1, '', 'failed')] };
    await inner.nextPart(row, data, plan, {}, null);
    expect(sectionPart).toHaveBeenCalledTimes(1);
    expect(sectionPart.mock.calls[0][3]).toEqual([{ label: 'section 1', text: 'Old one.' }]);
  });

  it('a regeneration of the first section has only the next neighbour; a section outside the plan has none', async () => {
    const first = setup([]);
    const data = { items: [item(1, 'Run one.'), item(2, 'Run two.')] };
    await first.inner.partFor(row, data, plan, {}, data.items[0], null);
    expect(first.findSaved).toHaveBeenCalledTimes(1);
    expect(first.findSaved).toHaveBeenCalledWith(
      expect.objectContaining({ where: { bookVersionId: 'v1', number: { in: [2] } }, take: 1 }),
    );
    expect(first.sectionPart).toHaveBeenCalledTimes(1);
    expect(first.sectionPart.mock.calls[0][3]).toEqual([{ label: 'section 2', text: 'Run two.' }]);
    jest.restoreAllMocks();
    const outside = setup([]);
    const neighbours = (
      outside.inner as unknown as { neighboursOf: (...a: unknown[]) => Promise<unknown> }
    ).neighboursOf(row, data, plan, 9, { withNext: true });
    await expect(neighbours).resolves.toEqual([]);
    expect(outside.findSaved).not.toHaveBeenCalled();
  });

  it('a neighbour without a text is not compared', async () => {
    const { sectionPart, inner } = setup([]);
    const data = { items: [item(1, '', 'failed'), item(2, 'Two.')] };
    await inner.partFor(row, data, plan, {}, data.items[1], null);
    expect(sectionPart).toHaveBeenCalledTimes(1);
    expect(sectionPart.mock.calls[0][3]).toEqual([]);
  });
});
