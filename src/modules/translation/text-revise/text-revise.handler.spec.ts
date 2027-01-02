import { ContentDraft, LlmTask, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { RICH_HTML_MAX_LENGTH } from '../../../shared/validators/rich-html.decorator';
import { LlmService } from '../../llm/llm.service';
import { LlmTaskService } from '../../llm-worker/llm-task.service';
import { LlmTaskContext } from '../../llm-worker/llm-task.types';
import { SeoUsageService } from '../../seo-core/seo-usage.service';
import { reviewInputFits } from '../draft-quality/input-fits';
import { runQualityLoop } from '../draft-quality/quality-loop';
import { DraftRemark } from '../draft-quality/text-checks';
import { ReviseItem, readReviseData } from './text-revise.data';
import { refusalOf, TextReviseHandler } from './text-revise.handler';
import { reviseLoopInput } from './text-revise.loop';

jest.mock('../draft-quality/quality-loop', () => ({
  ...jest.requireActual<object>('../draft-quality/quality-loop'),
  runQualityLoop: jest.fn(),
}));
jest.mock('../draft-quality/input-fits', () => ({
  reviewInputFits: jest.fn(() => Promise.resolve(true)),
}));
jest.mock('../draft-quality/regen-review', () => ({
  stepReviewModels: jest.fn(() => Promise.resolve({ call: {}, measure: {} })),
}));
jest.mock('./text-revise.loop', () => ({ reviseLoopInput: jest.fn() }));

/**
 * Шаг цели «Revise» (`F10-1`, задание п.8): итог цикла качества - предложение с флагами модели или
 * «не удалось» с причиной, текст версии не трогается; итог пишется вместе с концом операции.
 */

const loop = runQualityLoop as jest.MockedFunction<typeof runQualityLoop>;
const loopInput = reviseLoopInput as jest.MockedFunction<typeof reviseLoopInput>;
const fits = reviewInputFits as jest.MockedFunction<typeof reviewInputFits>;

const BEFORE = '<p>Anna lives in the town. She stays.</p>';

const item = (patch: Partial<ReviseItem> = {}): ReviseItem => ({
  target: { kind: 'summary', part: 'full' },
  runId: null,
  operationId: 'op1',
  basePrint: 'print',
  before: BEFORE,
  remark: null,
  keywords: { primary: ['anna town'], secondary: [] },
  after: null,
  remarks: [],
  review: null,
  verdict: null,
  authorModel: null,
  attempt: 1,
  coverageBefore: null,
  coverageAfter: null,
  outcome: 'building',
  failedReason: null,
  regen: { operationId: 'op1' },
  pending: null,
  ...patch,
});

const model = (code: DraftRemark['code']): DraftRemark => ({
  code,
  where: 'x',
  note: 'y',
  by: 'model',
});

function setup(items: ReviseItem[] = [item()]) {
  let data: Prisma.JsonValue = { items } as unknown as Prisma.JsonValue;
  const row = (): ContentDraft =>
    ({
      id: 'd1',
      kind: 'text_revise',
      status: 'ready',
      bookVersionId: 'v1',
      language: 'en',
      operationId: 'op1',
      data,
    }) as unknown as ContentDraft;
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    contentDraft: {
      findUnique: jest.fn(() => Promise.resolve(row())),
      update: jest.fn(({ data: d }: { data: { data: Prisma.JsonValue } }) => {
        data = d.data;
        return Promise.resolve();
      }),
    },
  };
  const prisma = {
    contentDraft: { findUnique: jest.fn(() => Promise.resolve(row())) },
    llmOperation: { findUnique: jest.fn().mockResolvedValue({ settingsSnapshot: null }) },
    $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  const tasks = {
    completeOperation: jest.fn(async (_op: string, after?: (t: typeof tx) => Promise<void>) => {
      if (after) await after(tx);
      return true;
    }),
  };
  const handler = new TextReviseHandler(
    prisma as unknown as PrismaService,
    {} as LlmService,
    tasks as unknown as LlmTaskService,
    {} as SeoUsageService,
  );
  loopInput.mockResolvedValue({
    author: {
      target: { kind: 'summary', part: 'full' },
      language: 'en',
      current: BEFORE,
      remark: null,
      keys: null,
    },
    review: jest.fn(),
    check: jest.fn(() => []),
    coverage: jest.fn(() => null),
  } as unknown as Awaited<ReturnType<typeof reviseLoopInput>>);
  const saved = () => readReviseData(data).items[0];
  return { handler, tasks, saved };
}

const task = {
  id: 't1',
  kind: 'text_revise',
  operationId: 'op1',
  payload: { draftId: 'd1', index: 0 },
} as unknown as LlmTask;
const ctx = { renewLease: jest.fn() } as unknown as LlmTaskContext;

const finished = (remarks: DraftRemark[], draft = '<p>Anna lives in the town, anna town.</p>') => ({
  ok: true as const,
  draft,
  attempt: 2 as const,
  verdict: remarks.length === 0 ? ('ok' as const) : ('flags' as const),
  remarks,
  authorModel: 'a/m',
  review: { kind: 'answered' as const, model: 'r/m' },
  costUsd: new Prisma.Decimal(0),
});

describe('TextReviseHandler (F10-1)', () => {
  beforeEach(() => {
    loop.mockReset();
    loopInput.mockClear();
  });

  it('the loop revises the saved text at the start: the author gets item.before', async () => {
    const { handler } = setup();
    loop.mockResolvedValue(finished([]));
    await handler.handler.run(task, ctx);
    expect(loopInput).toHaveBeenCalledTimes(1);
    expect(loopInput).toHaveBeenCalledWith(
      expect.anything(),
      'v1',
      'en',
      expect.objectContaining({ before: BEFORE }),
    );
  });

  it('a clean revision is a proposal; the mark and the pending text are cleared', async () => {
    const { handler, saved, tasks } = setup();
    loop.mockResolvedValue(finished([]));
    await expect(handler.handler.run(task, ctx)).resolves.toEqual({ kind: 'done' });
    expect(saved()).toMatchObject({
      outcome: 'proposed',
      verdict: 'ok',
      after: '<p>Anna lives in the town, anna town.</p>',
      regen: null,
      pending: null,
      attempt: 2,
    });
    expect(tasks.completeOperation).toHaveBeenCalledTimes(1);
    expect(tasks.completeOperation).toHaveBeenCalledWith('op1', expect.any(Function));
  });

  it('any model remark after the last round - failed with its code, no proposal (product.md §4)', async () => {
    for (const code of [
      'FACT_UNSUPPORTED',
      'NAME_MISMATCH',
      'REVISE_LENGTH',
      'STYLE_POOR',
    ] as const) {
      const { handler, saved } = setup();
      loop.mockResolvedValue(finished([model(code)]));
      await handler.handler.run(task, ctx);
      expect(saved()).toMatchObject({
        outcome: 'failed',
        verdict: 'failed',
        failedReason: code,
        regen: null,
      });
    }
    expect(refusalOf([model('NAME_MISMATCH'), model('STYLE_POOR')])).toBe('NAME_MISMATCH');
  });

  it('no remarks but the reviewer did not answer - a proposal with flags', async () => {
    const { handler, saved } = setup();
    loop.mockResolvedValue({
      ...finished([]),
      verdict: 'flags',
      review: { kind: 'not_independent' as const },
    });
    await handler.handler.run(task, ctx);
    expect(saved()).toMatchObject({ outcome: 'proposed', verdict: 'flags', failedReason: null });
  });

  it('the HTML of the author is cleaned before the proposal and its print', async () => {
    const { handler, saved } = setup();
    loop.mockResolvedValue(
      finished([], '<p onmouseover="alert(1)">Anna lives in the town, anna town.</p>'),
    );
    await handler.handler.run(task, ctx);
    expect(saved().outcome).toBe('proposed');
    expect(saved().after).toBe('<p>Anna lives in the town, anna town.</p>');
  });

  it('a code remark after the last round - failed with its code', async () => {
    const { handler, saved } = setup();
    loop.mockResolvedValue(
      finished([{ code: 'REVISE_LOST_ELEMENT', where: 'q', note: 'n', by: 'code' }]),
    );
    await handler.handler.run(task, ctx);
    expect(saved()).toMatchObject({ outcome: 'failed', failedReason: 'REVISE_LOST_ELEMENT' });
    expect(refusalOf([])).toBeNull();
  });

  it('the reviewer REVISE_LENGTH counts only where its rule was given (В8): no remark, brief or a short text - dropped', async () => {
    const length = model('REVISE_LENGTH');
    const keptOf = async (patch: Partial<ReviseItem>) => {
      const { handler } = setup([item(patch)]);
      loop.mockResolvedValue(finished([]));
      await handler.handler.run(task, ctx);
      const spec = loop.mock.calls[loop.mock.calls.length - 1][3];
      return spec.reviewRemarkKept?.(length) ?? true;
    };
    expect(await keptOf({ remark: null })).toBe(false);
    expect(await keptOf({ remark: 'shorter', target: { kind: 'summary', part: 'brief' } })).toBe(
      false,
    );
    // Сохранённый текст короче трёх предложений - доли ±15 % нет и с замечанием (U5, круг 3).
    expect(await keptOf({ remark: 'shorter' })).toBe(false);
    const long = '<p>One stays here. Two stays here. Three stays here.</p>';
    expect(await keptOf({ remark: 'shorter', before: long })).toBe(true);
  });

  it('the revised retelling is empty after the cleaning - failed DRAFT_INVALID_RESPONSE, no proposal', async () => {
    const { handler, saved } = setup();
    loop.mockResolvedValue(finished([], '<script>x</script>'));
    await handler.handler.run(task, ctx);
    expect(saved()).toMatchObject({
      outcome: 'failed',
      verdict: 'failed',
      failedReason: 'DRAFT_INVALID_RESPONSE',
      regen: null,
    });
  });

  it('the revised retelling is longer than the field allows - failed DRAFT_TOO_LONG', async () => {
    const { handler, saved } = setup();
    const long = `<p>${'a'.repeat(RICH_HTML_MAX_LENGTH.text)}</p>`;
    loop.mockResolvedValue(finished([], long));
    await handler.handler.run(task, ctx);
    expect(saved()).toMatchObject({
      outcome: 'failed',
      verdict: 'failed',
      failedReason: 'DRAFT_TOO_LONG',
    });
  });

  it('the input does not fit the author or the reviewer - failed DRAFT_TOO_LONG before any call', async () => {
    const { handler, saved, tasks } = setup();
    fits.mockResolvedValueOnce(false);
    await handler.handler.run(task, ctx);
    expect(loop).not.toHaveBeenCalled();
    expect(saved()).toMatchObject({
      outcome: 'failed',
      verdict: 'failed',
      failedReason: 'DRAFT_TOO_LONG',
      regen: null,
    });
    expect(tasks.completeOperation).toHaveBeenCalledWith('op1', expect.any(Function));
  });

  it('a target no longer of this operation (discarded) - the step ends without the loop', async () => {
    const { handler, tasks } = setup([item({ outcome: 'discarded', regen: null })]);
    await handler.handler.run(task, ctx);
    expect(loop).not.toHaveBeenCalled();
    expect(tasks.completeOperation).toHaveBeenCalledTimes(1);
    expect(tasks.completeOperation).toHaveBeenCalledWith('op1');
  });
});
