import { Injectable } from '@nestjs/common';
import { ContentDraft, LlmTask, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { BOOK_ANALYSIS_SELECT, readStoredAnalysis } from '../../book-analysis/book-analysis-data';
import { LlmService } from '../../llm/llm.service';
import { EnqueueTaskInput, LlmTaskService } from '../../llm-worker/llm-task.service';
import { LlmTaskContext, LlmTaskHandler, LlmTaskStepResult } from '../../llm-worker/llm-task.types';
import { SeoCoreService, type SeoBuildInput } from '../../seo-core/seo-core.service';
import { draftRowOf, runTaskInput } from '../draft-quality/run-regen';
import { failRun, finishRun, stepGone } from '../draft-quality/run-steps';
import { callShaped } from '../llm-shaped-call';
import { pauseOnFailure } from '../pause-by-failure';
import { SEO_CORE_MAX_KEYWORDS } from '../../seo-core/seo-core.service';
import {
  SEO_CORE_CLASSIFY_STAGE,
  SEO_CORE_EXPAND_STAGE,
  SEO_CORE_WRITE_TASK_KIND,
  SEO_WRITE_INVALID_RESPONSE,
  SEO_WRITE_STEP_UNKNOWN,
} from './seo-core-write.constants';
import {
  addCost,
  readSeoWriteData,
  SEO_WRITE_STEPS,
  seoStepName,
  seoWriteDataJson,
  SeoWriteData,
  withStepDone,
} from './seo-core-write.data';
import {
  SEO_CLASSIFY_SHAPE,
  SEO_EXPAND_SHAPE,
  seoClassifyRequest,
  seoExpandRequest,
} from './seo-core-write.prompts';
import {
  classifyBatches,
  classifyErrors,
  classifyInputOf,
  cleanRows,
  expandInputOf,
  seedRows,
  SeoClassifyItem,
  withVerdicts,
} from './seo-core-write.steps';

const KIND = 'seo_core_write' as const;

/** Задача хода «Build SEO core»: перегенераций у хода нет — `index` не бывает. */
export const seoCoreWriteTaskInput = (
  row: Pick<ContentDraft, 'id' | 'bookVersionId' | 'language'>,
  operationId: string,
): EnqueueTaskInput => runTaskInput(SEO_CORE_WRITE_TASK_KIND, row, operationId, null);

/** Ход ещё строится этой операцией — строка хода под замком транзакции записи ядра. */
async function ownsRun(
  tx: Prisma.TransactionClient,
  row: Pick<ContentDraft, 'id' | 'operationId'>,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "ContentDraft"
    WHERE "id" = ${row.id} AND "status" = 'building' AND "operationId" = ${row.operationId}
    FOR UPDATE`;
  return rows.length > 0;
}

/** Вход расширения: темы анализа и формы имён героев — только данные модели (решение `F09 | F09-3` Q6). */
export interface SeoExpandData {
  themes: string[];
}

/**
 * Шаги хода «Build SEO core» (`F09-3`; `features/F09-seo-core/tech.md` §4). Одна задача — один шаг,
 * продолжение — следующей задачей: затравка → расширение моделью → чистка → частота (провайдера нет —
 * шаг пропущен, `tier` даёт разметка) → разметка пакетами → запись ядра одной транзакцией под замком.
 * Пауза операции (потолок, лимит, деньги) ход не меняет; «Continue» продолжает с сохранённого шага.
 * Предложений редактору ход не пишет: ядро сразу видно на вкладке (правка обратима, на сайт не выходит).
 */
@Injectable()
export class SeoCoreWriteHandler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly tasks: LlmTaskService,
    private readonly seoCore: SeoCoreService,
  ) {}

  readonly handler: LlmTaskHandler = {
    run: (task, ctx) => this.run(task, ctx),
    onFailed: (task, reason) => pauseOnFailure(this.tasks, task, reason),
  };

  private async run(task: LlmTask, ctx: LlmTaskContext): Promise<LlmTaskStepResult> {
    const row = await draftRowOf(this.prisma, task);
    // Строки нет, она не этого вида, ход отбросили или кончили, задача не его операции: делать нечего.
    if (
      !row ||
      row.kind !== KIND ||
      row.status !== 'building' ||
      row.operationId !== task.operationId
    ) {
      return stepGone(this.tasks, task.operationId);
    }
    const data = readSeoWriteData(row.data);
    // Ядро записано и шаг записи отмечен в одной транзакции, а конец хода — отдельной: обрыв между
    // ними повторяет задачу с шагом за последним — ход только закрывается (`finishRun` условной
    // записью идемпотентен), ядро второй раз не пишется (решение `F09 | F09-3 круг 3`).
    if (data.step === SEO_WRITE_STEPS.length + 1) return finishRun(this.tasks, row);
    const name = seoStepName(data.step);
    if (name === null) return failRun(this.tasks, row, SEO_WRITE_STEP_UNKNOWN);
    const input = await this.seoCore.buildInput(row.bookVersionId);
    switch (name) {
      case 'seed': {
        const rows = seedRows(input);
        return this.save(row, withStepDone(data, 'seed', 'done', rows.length, { rows }));
      }
      case 'expand':
        return this.expand(row, data, input, ctx);
      case 'clean':
        return this.clean(row, data, input);
      case 'volume':
        // Провайдера частоты нет (`F09-4`): группу частоты даёт разметка моделью (`tech.md` §4 шаг 4).
        return this.save(row, withStepDone(data, 'volume', 'skipped', null));
      case 'classify':
        return this.classify(row, data, input, ctx);
      case 'write': {
        // Запись ядра — только пока ход строится этой операцией: строка хода под замком в той же
        // транзакции, отмена хода ждёт её конца или опережает её (тогда ядро не трогается).
        // Отметка шага — в той же транзакции: обрыв между записью ядра и отметкой иначе давал повтор
        // шага с «записано 0» при уже записанном ядре (ревью F09-3 круг 2).
        const written = await this.seoCore.writeBuild(
          row.bookVersionId,
          data.rows,
          new Prisma.Decimal(data.costUsd),
          {
            owns: (tx) => ownsRun(tx, row),
            onWritten: async (tx, count) => {
              await tx.contentDraft.update({
                where: { id: row.id },
                data: { data: seoWriteDataJson(withStepDone(data, 'write', 'done', count)) },
              });
            },
          },
        );
        if (written === null) return stepGone(this.tasks, row.operationId);
        return finishRun(this.tasks, row);
      }
    }
  }

  private async expand(
    row: ContentDraft,
    data: SeoWriteData,
    input: SeoBuildInput,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    const { themes } = await this.expandData(row.bookVersionId);
    const request = seoExpandRequest(
      expandInputOf(
        input,
        themes,
        data.rows.map((r) => r.phrase),
      ),
    );
    const answer = await callShaped(
      this.llm,
      row.operationId,
      SEO_CORE_EXPAND_STAGE,
      request,
      SEO_EXPAND_SHAPE,
      ctx,
      { remarks: 1 },
    );
    const costUsd = addCost(data, answer.costUsd);
    if (!answer.ok) {
      await this.persist(row, { ...data, costUsd });
      return failRun(this.tasks, row, SEO_WRITE_INVALID_RESPONSE);
    }
    const expanded = (answer.value as { queries: string[] }).queries;
    return this.save(
      row,
      withStepDone(data, 'expand', 'done', expanded.length, { expanded, costUsd }),
    );
  }

  private async clean(
    row: ContentDraft,
    data: SeoWriteData,
    input: SeoBuildInput,
  ): Promise<LlmTaskStepResult> {
    const unlocked = await this.prisma.seoKeyword.findMany({
      where: { core: { bookVersionId: row.bookVersionId }, editorLocked: false },
      select: { phrase: true, normalized: true, origin: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: SEO_CORE_MAX_KEYWORDS,
    });
    const rows = cleanRows(data.rows, data.expanded ?? [], unlocked, input).slice(
      0,
      SEO_CORE_MAX_KEYWORDS,
    );
    const batches = classifyBatches(rows).length;
    return this.save(
      row,
      withStepDone(data, 'clean', 'done', rows.filter((r) => r.classify).length, {
        rows,
        expanded: null,
        batches,
        batchesDone: 0,
      }),
    );
  }

  /** Один пакет разметки за шаг; последний пакет закрывает шаг. */
  private async classify(
    row: ContentDraft,
    data: SeoWriteData,
    input: SeoBuildInput,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    const batches = classifyBatches(data.rows);
    const batch = batches[data.batchesDone];
    if (!batch) {
      const marked = data.rows.filter((r) => r.model !== null).length;
      return this.save(row, withStepDone(data, 'classify', 'done', marked));
    }
    const request = seoClassifyRequest(
      classifyInputOf(
        input,
        batch.map((rowIndex, i) => ({
          n: i + 1,
          phrase: data.rows[rowIndex].phrase,
          check: data.rows[rowIndex].check,
        })),
      ),
    );
    const answer = await callShaped(
      this.llm,
      row.operationId,
      SEO_CORE_CLASSIFY_STAGE,
      request,
      SEO_CLASSIFY_SHAPE,
      ctx,
      { remarks: 1, extraErrors: (value) => classifyErrors(value, batch.length) },
    );
    const costUsd = addCost(data, answer.costUsd);
    if (!answer.ok) {
      await this.persist(row, { ...data, costUsd });
      return failRun(this.tasks, row, SEO_WRITE_INVALID_RESPONSE);
    }
    const entities = new Map(input.entities.map((e) => [e.key, e] as const));
    const items = (answer.value as { items: SeoClassifyItem[] }).items;
    const next: SeoWriteData = {
      ...data,
      rows: withVerdicts(data.rows, batch, items, entities),
      batchesDone: data.batchesDone + 1,
      costUsd,
    };
    return this.save(row, next);
  }

  /** Темы анализа версии (названия): данные расширения моделью, не шаблоны (Q6); их читает и оценка. */
  async expandData(versionId: string): Promise<SeoExpandData> {
    const analysisRow = await this.prisma.bookAnalysis.findUnique({
      where: { bookVersionId: versionId },
      select: BOOK_ANALYSIS_SELECT,
    });
    const analysis = analysisRow ? readStoredAnalysis(analysisRow) : null;
    return { themes: (analysis?.themes ?? []).map((t) => t.title) };
  }

  /** Данные шага в строку хода; строка уже не строится этой операцией — `false`. */
  private async persist(row: ContentDraft, data: SeoWriteData): Promise<boolean> {
    const { count } = await this.prisma.contentDraft.updateMany({
      where: { id: row.id, status: 'building', operationId: row.operationId },
      data: { data: seoWriteDataJson(data) },
    });
    return count > 0;
  }

  /** Шаг записан — следующий шаг следующей задачей; строка ушла — операция закрывается. */
  private async save(row: ContentDraft, data: SeoWriteData): Promise<LlmTaskStepResult> {
    return (await this.persist(row, data))
      ? { kind: 'continue' }
      : stepGone(this.tasks, row.operationId);
  }
}
