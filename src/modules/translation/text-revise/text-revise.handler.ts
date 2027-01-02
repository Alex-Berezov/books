import { Injectable } from '@nestjs/common';
import { ContentDraft, LlmOperation, LlmTask, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { RICH_HTML_MAX_LENGTH } from '../../../shared/validators/rich-html.decorator';
import { LlmService } from '../../llm/llm.service';
import { EnqueueTaskInput, LlmTaskService } from '../../llm-worker/llm-task.service';
import { LlmTaskContext, LlmTaskHandler, LlmTaskStepResult } from '../../llm-worker/llm-task.types';
import { SeoUsageService } from '../../seo-core/seo-usage.service';
import {
  DRAFT_CANCELLED,
  DRAFT_INVALID_RESPONSE,
  DRAFT_TOO_LONG,
} from '../content-draft/content-draft.constants';
import { reviewInputFits } from '../draft-quality/input-fits';
import { QualityLoopResume, runQualityLoop } from '../draft-quality/quality-loop';
import { stepReviewModels } from '../draft-quality/regen-review';
import {
  clearRegenMarkOf,
  draftRowOf,
  regenResumeOf,
  runTaskInput,
  runTaskPayload,
} from '../draft-quality/run-regen';
import { RunGone, stepGone } from '../draft-quality/run-steps';
import { pauseOnFailure } from '../pause-by-failure';
import { runStageModels } from '../run/run-models';
import { hasVisibleText } from '../summary-write/summary-sources';
import { readRevised, reviseLongText } from './text-revise.checks';
import {
  TEXT_REVISE_REVIEW_STAGE,
  TEXT_REVISE_TASK_KIND,
  TEXT_REVISE_WRITE_STAGE,
} from './text-revise.constants';
import { readReviseData, ReviseItem, reviseDataJson, withReviseItem } from './text-revise.data';
import { reviseLoopInput } from './text-revise.loop';
import {
  reviseAnswerOf,
  reviseAuthorRequest,
  reviseReviewRemarkKept,
  reviseShapeOf,
  TEXT_REVISE_REVIEW_CODES,
} from './text-revise.prompts';
import { lockedRow, mutateRow, saveRow, TEXT_REVISE_KIND } from './text-revise.row';

/** Задача цели `index` строки хода своей операцией (`F10-1`, решение арбитра `F10 | F10-1` В1). */
export const textReviseTaskInput = (
  row: Pick<ContentDraft, 'id' | 'bookVersionId' | 'language'>,
  operationId: string,
  index: number,
): EnqueueTaskInput => runTaskInput(TEXT_REVISE_TASK_KIND, row, operationId, index);

/** Цель ещё правится этой операцией: строка `ready`, цель `building` с отметкой операции. */
const buildsWith = (row: ContentDraft, item: ReviseItem | undefined, operationId: string) =>
  row.status === 'ready' &&
  item !== undefined &&
  !('broken' in item) &&
  item.outcome === 'building' &&
  item.regen?.operationId === operationId;

/**
 * Итог цикла: любое замечание после последнего круга - кода или проверяющей (`FACT_UNSUPPORTED`,
 * `NAME_MISMATCH`, `REVISE_LENGTH`, `STYLE_POOR`, …) - «не удалось» с его кодом причиной
 * (`product.md` §4 «после второго отказа - не удалось», задание `F10-1` п.8). Предложения с
 * замечаниями нет; `flags` без замечаний остаётся, когда проверяющая не ответила (`reviewedVerdict`).
 */
export const refusalOf = (remarks: ReviseItem['remarks']): string | null =>
  remarks[0]?.code ?? null;

/**
 * Шаг цели хода «Revise» (`F10-1`; `features/F10-text-revision/tech.md` §3): цикл качества по
 * сохранённому тексту на старте - автор, код, проверяющая другого семейства, одна переделка, итог.
 * Результат - всегда предложение или «не удалось» с причиной; поля версии не трогаются до «Accept».
 * Пауза операции (потолок, лимит, деньги) цель не меняет; «Continue» продолжает с оплаченного текста.
 */
@Injectable()
export class TextReviseHandler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly tasks: LlmTaskService,
    private readonly seoUsage: SeoUsageService,
  ) {}

  readonly handler: LlmTaskHandler = {
    run: (task, ctx) => this.run(task, ctx),
    onFailed: (task, reason) => pauseOnFailure(this.tasks, task, reason),
  };

  /** «Continue» операции цели: строка по отметке `items[].regen.operationId` (строка `ready`). */
  regenResume(op: LlmOperation): Promise<EnqueueTaskInput[]> {
    return regenResumeOf(
      this.prisma,
      TEXT_REVISE_KIND,
      op,
      (data) => readReviseData(data).items,
      textReviseTaskInput,
    );
  }

  /** Отмена со страницы операций: цель «не удалось» с причиной, отметка снята. */
  onRegenCancelled(op: LlmOperation, tx: Prisma.TransactionClient): Promise<void> {
    return this.clearRegenMark(op.id, tx);
  }

  /** Отметка операции снимается у её цели в транзакции отмены; идущая цель - `failed`. */
  clearRegenMark(operationId: string, tx: Prisma.TransactionClient): Promise<void> {
    return clearRegenMarkOf(tx, TEXT_REVISE_KIND, operationId, {
      lock: async (db, bookVersionId) => {
        await db.$queryRaw`SELECT "id" FROM "ContentDraft"
          WHERE "bookVersionId" = ${bookVersionId} AND "kind" = 'text_revise'::"ContentDraftKind"
          ORDER BY "id" FOR UPDATE`;
      },
      read: readReviseData,
      clear: (data, index) =>
        reviseDataJson(
          withReviseItem(data, index, {
            regen: null,
            pending: null,
            ...(data.items[index].outcome === 'building'
              ? { outcome: 'failed', failedReason: DRAFT_CANCELLED }
              : {}),
          }),
        ),
    });
  }

  private async run(task: LlmTask, ctx: LlmTaskContext): Promise<LlmTaskStepResult> {
    const { index } = runTaskPayload(task);
    const row = await draftRowOf(this.prisma, task);
    const item = row && index !== null ? readReviseData(row.data).items[index] : undefined;
    if (
      !row ||
      row.kind !== TEXT_REVISE_KIND ||
      index === null ||
      !buildsWith(row, item, task.operationId)
    ) {
      return stepGone(this.tasks, task.operationId);
    }
    return this.step(row, index, item as ReviseItem, task.operationId, ctx);
  }

  private async step(
    row: ContentDraft,
    index: number,
    item: ReviseItem,
    operationId: string,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    const input = await reviseLoopInput(
      { prisma: this.prisma, seoUsage: this.seoUsage },
      row.bookVersionId,
      row.language,
      item,
    );
    const op = await this.prisma.llmOperation.findUnique({
      where: { id: operationId },
      select: { settingsSnapshot: true },
    });
    const snapshot = op?.settingsSnapshot ?? null;
    // Правку ждёт редактор: проверка - синхронной моделью, как у перегенерации (`T252`).
    const review = await stepReviewModels(this.llm, TEXT_REVISE_REVIEW_STAGE, snapshot, true);
    const resume = item.pending ?? undefined;
    const fit = {
      authorStage: TEXT_REVISE_WRITE_STAGE,
      reviewStage: TEXT_REVISE_REVIEW_STAGE,
      author: reviseAuthorRequest(input.author, null),
      review: input.review(''),
    };
    // Не влезает во вход автора или проверяющей - «не удалось» до вызова (`product.md` §7).
    if (!resume && !(await reviewInputFits(this.llm, fit, review.measure))) {
      return this.finish(row, index, operationId, {
        outcome: 'failed',
        verdict: 'failed',
        failedReason: DRAFT_TOO_LONG,
      });
    }
    // Цель отбросили или операцию сняли посреди цикла: дальше ни одного платного вызова.
    const keep = async (pending: QualityLoopResume<string>) => {
      let kept = false;
      await mutateRow(this.prisma, row.id, ({ row: current, data }) => {
        if (!buildsWith(current, data.items[index], operationId)) return null;
        kept = true;
        return withReviseItem(data, index, { pending });
      });
      if (!kept) throw new RunGone();
    };
    let result: Awaited<ReturnType<typeof runQualityLoop<string>>>;
    try {
      result = await runQualityLoop(this.llm, operationId, ctx, {
        authorStage: TEXT_REVISE_WRITE_STAGE,
        authorShape: reviseShapeOf(item.target),
        authorModels: runStageModels(snapshot, null, TEXT_REVISE_WRITE_STAGE),
        authorRequest: (redo) => reviseAuthorRequest(input.author, redo),
        readAuthor: (value) => reviseAnswerOf(item.target, value).trim(),
        codeCheck: input.check,
        reviewStage: TEXT_REVISE_REVIEW_STAGE,
        reviewCodes: TEXT_REVISE_REVIEW_CODES,
        reviewRemarkKept: reviseReviewRemarkKept(
          item.target,
          item.remark,
          reviseLongText(item.target, item.before),
        ),
        reviewModels: review.call,
        reviewRequest: input.review,
        onAuthored: (a) => keep({ draft: a.draft, attempt: a.attempt, authorModel: a.authorModel }),
        onChecked: (c) =>
          keep({
            draft: c.draft,
            attempt: c.attempt,
            authorModel: c.authorModel,
            checked: { remarks: c.remarks, review: c.review },
          }),
        resume,
      });
    } catch (error) {
      if (error instanceof RunGone) return stepGone(this.tasks, operationId);
      throw error;
    }
    await ctx.renewLease();
    if (!result.ok) {
      return this.finish(row, index, operationId, {
        outcome: 'failed',
        verdict: 'failed',
        failedReason: DRAFT_INVALID_RESPONSE,
      });
    }
    const after = readRevised(item.target, result.draft);
    const checked: Partial<ReviseItem> = {
      after: after ?? null,
      remarks: result.remarks,
      review: result.review,
      authorModel: result.authorModel,
      attempt: result.attempt,
      coverageBefore: input.coverage(item.before),
      coverageAfter: after === undefined ? null : input.coverage(after),
    };
    const refusal = refusalOf(result.remarks) ?? this.fieldRefusal(item, after);
    return this.finish(row, index, operationId, {
      ...checked,
      verdict: refusal ? 'failed' : result.verdict,
      outcome: refusal ? 'failed' : 'proposed',
      failedReason: refusal,
    });
  }

  /** Запись пересказа идёт мимо валидаторов DTO: видимый текст и предел поля - здесь (`@RichHtml`). */
  private fieldRefusal(item: ReviseItem, after: unknown): string | null {
    if (item.target.kind !== 'summary' || typeof after !== 'string') return null;
    if (!hasVisibleText(after)) return DRAFT_INVALID_RESPONSE;
    return after.length > RICH_HTML_MAX_LENGTH.text ? DRAFT_TOO_LONG : null;
  }

  /**
   * Итог цели и конец её операции одной транзакцией: обрыв между ними не оставляет операцию без
   * отметки, которую «Continue» уже не найдёт. Цель уже не этой операции - итог не пишется.
   */
  private async finish(
    row: ContentDraft,
    index: number,
    operationId: string,
    patch: Partial<ReviseItem>,
  ): Promise<LlmTaskStepResult> {
    await this.tasks.completeOperation(operationId, async (tx) => {
      const current = await lockedRow(tx, row.id);
      if (!current || !buildsWith(current.row, current.data.items[index], operationId)) return;
      await saveRow(
        tx,
        row.id,
        withReviseItem(current.data, index, { ...patch, regen: null, pending: null }),
      );
    });
    return { kind: 'done' };
  }
}
