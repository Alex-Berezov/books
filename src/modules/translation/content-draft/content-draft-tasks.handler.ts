import { Injectable } from '@nestjs/common';
import { LlmOperation, LlmTask, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { LlmOperationKindHandler } from '../../llm-worker/llm-operation-kind.registry';
import { EnqueueTaskInput, LlmTaskService } from '../../llm-worker/llm-task.service';
import { LlmTaskHandler, LlmTaskStepResult } from '../../llm-worker/llm-task.types';
import {
  DRAFT_CANCELLED,
  DRAFT_INPUT_MISSING,
  RETIRED_DRAFT_KINDS,
} from './content-draft.constants';
import { ContentDraftService, draftTaskInput } from './content-draft.service';
import { summaryWriteTaskInput, SummaryWriteHandler } from '../summary-write/summary-write.handler';
import { draftRowOf, isRunKind, ProposalRunKind, RunKind } from '../draft-quality/run-regen';
import { failRun } from '../draft-quality/run-steps';
import { pauseOnFailure } from '../pause-by-failure';
import {
  AnalysisWriteHandler,
  analysisWriteTaskInput,
} from '../analysis-write/analysis-write.handler';
import { WorldWriteHandler, worldWriteTaskInput } from '../world-write/world-write.handler';
import { seoCoreWriteTaskInput } from '../seo-core-write/seo-core-write.handler';
import { seoMetaWriteTaskInput } from '../seo-meta-write/seo-meta-write.handler';
import { faqWriteTaskInput } from '../faq-write/faq-write.handler';
import { textReviseTaskInput, TextReviseHandler } from '../text-revise/text-revise.handler';

/** Задача хода своего вида (Л1 `F07-1a`): задача заготовки отбила бы строку чужого вида. */
const RUN_TASK: Record<RunKind, typeof analysisWriteTaskInput> = {
  summary_write: summaryWriteTaskInput,
  analysis_write: analysisWriteTaskInput,
  world_write: worldWriteTaskInput,
  seo_core_write: seoCoreWriteTaskInput,
  seo_meta_write: seoMetaWriteTaskInput,
  faq_write: faqWriteTaskInput,
  // Строка «Revise» строится целями: задача цели - с её номером, по отметке операции (`regenResume`).
  text_revise: (row, operationId, index) => textReviseTaskInput(row, operationId, index ?? 0),
};

/** Обработчик хода с перегенерациями: «Continue» и отмена её операции. */
type RegenOwner = Pick<AnalysisWriteHandler, 'regenResume' | 'onRegenCancelled'>;

/** Операция заведена запуском перевода (автозапуск и ход `F06-5`); перегенерации его не несут. */
const isRunOperation = (op: Pick<LlmOperation, 'translationRunId'>): boolean =>
  typeof op.translationRunId === 'string';

/**
 * Обработчик операций `draft`: «Continue», отмена и отказ ходов пересказа и анализа и их
 * перегенераций. Своих шагов у задачи `content_draft` больше нет: заготовки сняты все (Summary
 * `F05-10` в `F06-3`, Analysis `F05-11` в `F07-3a`) - строящаяся строка снятого вида, чья задача
 * пришла до дренажа при старте, отбрасывается тем же путём (А1; решение арбитра `F07 | F07-3`).
 */
@Injectable()
export class ContentDraftTasksHandler implements LlmOperationKindHandler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tasks: LlmTaskService,
    private readonly drafts: ContentDraftService,
    private readonly summaryWrite: SummaryWriteHandler,
    private readonly analysisWrite: AnalysisWriteHandler,
    private readonly worldWrite: WorldWriteHandler,
    private readonly textRevise: TextReviseHandler,
  ) {}

  /**
   * Обработчики ходов с перегенерациями по виду (решение арбитра `F08 | F08-4`, Q10): вид без записи
   * не собирается. Ход «Build SEO core» перегенераций не имеет (`F09 | F09-3` Q2).
   */
  private get owners(): Record<ProposalRunKind, RegenOwner> {
    return {
      summary_write: this.summaryWrite,
      analysis_write: this.analysisWrite,
      world_write: this.worldWrite,
      text_revise: this.textRevise,
    };
  }

  readonly handler: LlmTaskHandler = {
    run: (task) => this.run(task),
    onFailed: (task, reason) => pauseOnFailure(this.tasks, task, reason),
  };

  /**
   * «Continue» операции `draft`: ход пересказа (`F06-2`) и ход анализа (`F07-1b`) - своей задачей,
   * строка снятого вида - задачей, которая её отбросит; строки с этой операцией нет - это операция
   * перегенерации текста или блока хода (решение арбитра `F06 | F06-2`, Р2) или автозапуска
   * (`F06-5`): у перегенерации `translationRunId` нет никогда, автозапуск закрывает свою операцию
   * сам - продолжать нечего (решение арбитра `F06 | F06-5`, Р4).
   */
  async resumeTasks(op: LlmOperation): Promise<EnqueueTaskInput[]> {
    const row = await this.prisma.contentDraft.findUnique({ where: { operationId: op.id } });
    if (!row) return isRunOperation(op) ? [] : this.regenResume(op);
    // Строка «Revise» (`F10-1`, В1) - `ready` сразу, её операция - операция первой цели: цель
    // продолжается по отметке операции, как перегенерация, а не «строка не строится».
    if (row.kind === 'text_revise') return this.textRevise.regenResume(op);
    if (row.status !== 'building') return [];
    // Ход - своей задачей по таблице вида; строка снятого вида - задачей, которая её отбросит.
    return isRunKind(row.kind) ? [RUN_TASK[row.kind](row, row.operationId)] : [draftTaskInput(row)];
  }

  /** Перегенерация хода: блок ищется у всех видов хода по отметке операции. */
  private async regenResume(op: LlmOperation): Promise<EnqueueTaskInput[]> {
    for (const owner of Object.values(this.owners)) {
      const found = await owner.regenResume(op);
      if (found.length > 0) return found;
    }
    return [];
  }

  /**
   * Отмена со страницы операций (не «discard»): ход `failed` с причиной; операция
   * перегенерации снимает отметку у своего текста, ход остаётся `ready` (Р2).
   */
  async onCancelled(op: LlmOperation, tx: Prisma.TransactionClient): Promise<void> {
    await tx.contentDraft.updateMany({
      where: { operationId: op.id, status: 'building' },
      data: { status: 'failed', failedReason: DRAFT_CANCELLED },
    });
    // Операция запуска (ход и автозапуск `F06-5`) - не перегенерация: отметок текста у неё нет (Р4).
    if (!isRunOperation(op)) {
      for (const owner of Object.values(this.owners)) await owner.onRegenCancelled(op, tx);
    }
  }

  private async run(task: LlmTask): Promise<LlmTaskStepResult> {
    const row = await draftRowOf(this.prisma, task);
    // Строки нет (версию удалили - каскад) или она уже не строится: делать нечего.
    if (!row || row.status !== 'building') {
      await this.tasks.completeOperation(task.operationId);
      return { kind: 'done' };
    }
    // Снятый вид (окно выката до дренажа при старте): отбросить, а не уронить (А1, L-041).
    if ((RETIRED_DRAFT_KINDS as readonly string[]).includes(row.kind)) {
      await this.drafts.discardRetired(row);
      return { kind: 'done' };
    }
    // Ход своего вида задачей заготовки не строится (Л1 `F07-1a`): окончательный отказ.
    return failRun(this.tasks, row, DRAFT_INPUT_MISSING);
  }
}
