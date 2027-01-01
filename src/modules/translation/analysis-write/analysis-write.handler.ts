import { Injectable, NotFoundException } from '@nestjs/common';
import { ContentDraft, LlmOperation, LlmTask, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { lockBookAnalysis } from '../../book-analysis/book-analysis-lock';
import type { StoredBookAnalysis } from '../../book-analysis/book-analysis-data';
import { LlmService } from '../../llm/llm.service';
import { keywordsForTarget } from '../../seo-core/prompt-keywords';
import { SourceFetcherService } from '../../source-fetch/source-fetcher.service';
import type { SourceFetchResult } from '../../source-fetch/source-fetch.types';
import { EnqueueTaskInput, LlmTaskService } from '../../llm-worker/llm-task.service';
import { LlmTaskContext, LlmTaskHandler, LlmTaskStepResult } from '../../llm-worker/llm-task.types';
import { allChapters } from '../chapter-pages';
import {
  DRAFT_DATA_INVALID,
  DRAFT_INPUT_MISSING,
  DRAFT_INVALID_RESPONSE,
  DRAFT_TOO_LONG,
} from '../content-draft/content-draft.constants';
import { ContentDraftService } from '../content-draft/content-draft.service';
import { htmlToParagraphs, withChapterText } from '../content-draft/content-draft.text';
import { awaitDraftContext } from '../content-draft/draft-context-wait';
import { DossierDemandService } from '../dossier/dossier-demand.service';
import { QualityLoopResult, reviewedVerdict, runQualityLoop } from '../draft-quality/quality-loop';
import {
  clearRegenMarkOf,
  draftRowOf,
  regenResumeOf,
  runTaskInput,
  runTaskPayload,
} from '../draft-quality/run-regen';
import { indexChapters } from '../draft-quality/quote-check';
import { stepReviewModels } from '../draft-quality/regen-review';
import { DraftRemark } from '../draft-quality/text-checks';
import { failRun, finishRun, RunGone, stepGone } from '../draft-quality/run-steps';
import { pauseOnFailure } from '../pause-by-failure';
import { runStageModels, StageModels } from '../run/run-models';
import { blockOfPath, stepDroppedQuotes } from './analysis-checks';
import {
  ANALYSIS_REVIEW_STAGE,
  ANALYSIS_WRITE_TASK_KIND,
  CORE_STEP,
  EXTERNAL_STEP,
} from './analysis-write.constants';
import {
  externalChecks,
  hostOf,
  PageCheck,
  sourcesOffline,
  composeKept,
  overLimit,
  remapRemarks,
  verifyExternal,
  withoutDoubted,
  withoutInvalidSources,
} from './analysis-write.external';
import {
  analysisDataJson,
  AnalysisItem,
  AnalysisStep,
  AnalysisStepNumber,
  AnalysisTarget,
  AnalysisWriteData,
  blocksValue,
  DroppedSource,
  mergeSteps,
  CastSnapshot,
  RegenInput,
  isSpeakerFix,
  PendingStep,
  regenBase,
  RegenResult,
  withoutRegen,
  pathInTarget,
  withRegenDropped,
  withRegenerated,
  readAnalysisData,
  withItem,
  STEP_TARGETS,
  StepBlocks,
  StepDraft,
  StepFix,
  StepSource,
  stepKey,
  BLOCK_NAMES,
  errorPath,
} from './analysis-write.data';
import {
  analysisRegenGate,
  analysisRunGate,
  AnalysisGate,
  AnalysisWriteFields,
  pageKeyBlocks,
} from './analysis-write.fields';
import { STEP_STAGES, StepRegen } from './analysis-write.prompts';
import {
  StepContext,
  StepInput,
  fitStepInput,
  stepInputFits,
  stepLoopSpec,
} from './analysis-write.steps';
import { otherLanguageKeys } from './analysis-keys';

/**
 * Задача хода анализа: одна задача - один шаг, продолжение - следующей задачей; `index` - задача
 * перегенерации блока `index` своей операции (`F07-1b`, как у хода пересказа).
 */
export const analysisWriteTaskInput = (
  row: Pick<ContentDraft, 'id' | 'bookVersionId' | 'language'>,
  operationId: string,
  index: number | null = null,
): EnqueueTaskInput => runTaskInput(ANALYSIS_WRITE_TASK_KIND, row, operationId, index);

type LoopDraft = Extract<QualityLoopResult<StepDraft>, { ok: true }>;

/**
 * Ни один источник шага 5 не открылся по вине канала (`sourcesOffline`): задача падает, операция
 * встаёт на паузу `STEP_FAILED`, «Continue» повторяет шаг с оплаченным текстом автора.
 */
class SourcesOffline extends Error {
  constructor() {
    super('No source of the external step could be reached: the network of the worker is down');
    this.name = 'SourcesOffline';
  }
}

/** Версий книги в выборке названий для проверки страниц источников: книга на пяти языках. */
const NAME_VERSIONS_MAX = 10;
/** Пауза перед повтором источников после 403/429, одна на шаг (`T165 | LEGACY-492`). */
const REFUSAL_RETRY_PAUSE_MS = 2000;
const waitMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Причина блока шага 5, который сняла проверка источников (виден как `failedReason`). */
export const EXTERNAL_UNVERIFIED = 'EXTERNAL_UNVERIFIED';

/**
 * Замечания блока: у замечания с путём поля - только своего блока (`facts.<подполе>` - своего
 * подполя), без пути - у всех блоков шага. `CORE_MISSING` - флаг шага, не блока.
 */
export function remarksOfTarget(
  remarks: readonly DraftRemark[],
  target: AnalysisTarget,
): DraftRemark[] {
  return remarks.filter((r) => {
    if (r.code === 'CORE_MISSING') return false;
    const block = blockOfPath(r.where);
    if (!BLOCK_NAMES.has(block)) return true;
    if (!target.startsWith('facts.')) return block === target;
    const path = errorPath(r.where);
    return path === 'facts' || path === target || path.startsWith(`${target}.`);
  });
}

/**
 * Цель записи по пути замечания `IMPORT_INVALID`: у `facts` - подполе (`facts.narrator`, второй
 * сегмент пути; решение арбитра `F07 | F07-1a`, А2), путь без подполя - весь `facts`; прочие
 * блоки - по блоку (К4).
 */
function invalidTarget(where: string): string {
  const block = blockOfPath(where);
  if (block !== 'facts') return block;
  const field = where.split(/[.[:]/, 2)[1];
  return field ? `facts.${field}` : 'facts';
}

/** Цель не пишется: её путь остался с `IMPORT_INVALID`, у подполя `facts` - и весь `facts`. */
function isInvalidTarget(invalid: ReadonlySet<string>, target: string): boolean {
  return invalid.has(target) || (target.startsWith('facts.') && invalid.has('facts'));
}

/**
 * Блоки шага без тех, что остались с `IMPORT_INVALID` после переделки: они не пишутся; у `facts`
 * снимается только подполе ошибки (А2), остальные подполя пишутся.
 */
export function withoutInvalid(
  blocks: StepBlocks,
  remarks: readonly DraftRemark[],
): { valid: StepBlocks; invalid: Set<string> } {
  const invalid = new Set(
    remarks.filter((r) => r.code === 'IMPORT_INVALID').map((r) => invalidTarget(r.where)),
  );
  const valid = Object.fromEntries(
    Object.entries(blocks).filter(([key]) => key === 'facts' || !invalid.has(key)),
  ) as StepBlocks;
  if (valid.facts) {
    const facts = Object.fromEntries(
      Object.entries(valid.facts).filter(([field]) => !isInvalidTarget(invalid, `facts.${field}`)),
    );
    if (Object.keys(facts).length > 0) valid.facts = facts;
    else delete valid.facts;
  }
  return { valid, invalid };
}

/**
 * Шаги хода анализа «Write Analysis» (`F07-1a`; `features/F07-analysis-autofill/tech.md` §2-§3, §5):
 * шаг 1 - карточка и герои, шаг 2 - цитаты и приёмы, шаг 3 - толкования и связи тем; каждый -
 * циклом качества `F06-1` со своими кодами проверяющей, запись после каждого шага (обрыв не теряет
 * готового). После шага 3 ход `ready` (решение арбитра `F07 | F07-1`, В4). Пауза операции ход не
 * меняет; оплаченный текст шага сохраняется до проверяющей и до переделки (`F06 | F06-2`, Р3).
 */
@Injectable()
export class AnalysisWriteHandler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly tasks: LlmTaskService,
    private readonly dossiers: DossierDemandService,
    private readonly drafts: ContentDraftService,
    private readonly fields: AnalysisWriteFields,
    private readonly fetcher: SourceFetcherService,
  ) {}

  readonly handler: LlmTaskHandler = {
    run: (task, ctx) => this.run(task, ctx),
    onFailed: (task, reason) => pauseOnFailure(this.tasks, task, reason),
  };

  /**
   * «Continue» операции перегенерации: её строку `findUnique` по `operationId` не находит - строка
   * ищется по `data @> regen.operationId`; задача - только пока перегенерация её (`F07-1b`).
   */
  regenResume(op: LlmOperation): Promise<EnqueueTaskInput[]> {
    return regenResumeOf(
      this.prisma,
      'analysis_write',
      op,
      (data) => readAnalysisData(data).items,
      analysisWriteTaskInput,
    );
  }

  /** Отмена операции перегенерации: отметка снимается у её блока, ход остаётся `ready`. */
  onRegenCancelled(op: LlmOperation, tx: Prisma.TransactionClient): Promise<void> {
    return this.clearRegenMark(op.id, tx);
  }

  /**
   * Отметка перегенерации `operationId` снимается у её блока в транзакции отмены или конца задачи;
   * `failedReason` - почему блок не получил текста (виден как `regenFailedReason`). Итог, записанный,
   * но не решённый (`waiting`), уходит вместе с отметкой: блок возвращается к `previous`.
   */
  clearRegenMark(
    operationId: string,
    tx: Prisma.TransactionClient,
    failedReason: string | null = null,
  ): Promise<void> {
    return clearRegenMarkOf(tx, 'analysis_write', operationId, {
      lock: lockBookAnalysis,
      read: readAnalysisData,
      clear: (data, index) => analysisDataJson(withoutRegen(data, index, failedReason)),
    });
  }

  private async run(task: LlmTask, ctx: LlmTaskContext): Promise<LlmTaskStepResult> {
    const { index } = runTaskPayload(task);
    const row = await draftRowOf(this.prisma, task);
    if (index !== null) {
      if (!row || row.kind !== 'analysis_write') return this.finishRegen(task.operationId);
      return this.regenStep(row, index, task, ctx);
    }
    // Ход отбросили, он кончился или задача не его операции: делать нечего.
    if (
      !row ||
      row.kind !== 'analysis_write' ||
      row.status !== 'building' ||
      row.operationId !== task.operationId
    ) {
      return stepGone(this.tasks, task.operationId);
    }
    if (!row.dossierId) {
      return awaitDraftContext(
        {
          db: this.prisma,
          tasks: this.tasks,
          dossiers: this.dossiers,
          languageOf: (versionId) => this.drafts.languageOf(versionId),
        },
        row,
      );
    }
    const dossier = await this.prisma.bookDossier.findUnique({ where: { id: row.dossierId } });
    if (!dossier) return failRun(this.tasks, row, DRAFT_INPUT_MISSING);
    const gate = analysisRunGate(row.operationId);
    try {
      return await this.runStep(row, gate, dossier.data, ctx);
    } catch (error) {
      // Версию удалили посреди записи (сервис анализа - 404): писать некуда.
      if (error instanceof NotFoundException) return failRun(this.tasks, row, DRAFT_INPUT_MISSING);
      throw error;
    }
  }

  /**
   * Перегенерация блока `index` хода `ready` (`F07-1b`; `tech.md` §2): шаг блока тем же циклом
   * качества, замечание редактора и прежнее содержимое в промпт автора, остальные блоки ответа
   * отброшены; итог решается как итог шага - в блок (он ещё ход) или предложением. Оплаченный итог,
   * не дошедший до решения, дорешивается без второго вызова модели; отметка снимается вместе с
   * концом операции.
   */
  private async regenStep(
    row: ContentDraft,
    index: number,
    task: LlmTask,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    const gate = analysisRegenGate(task.operationId, index);
    const data = await this.fields.read(row, gate);
    const item = data?.items[index];
    if (!data || !item?.regen) return this.finishRegen(task.operationId);
    if (item.outcome === 'waiting') {
      await this.fields.settleStep(row, gate, item.step, index);
      return this.finishRegen(task.operationId);
    }
    // Итог уже решён, а операция не закрылась (обрыв между `settleStep` и `finishRegen`): повтор
    // задачи или «Continue» только закрывают её - новый платный вызов не нужен (`F07-2b`, хвост а).
    if (item.regen.previous !== null) return this.finishRegen(task.operationId);
    const dossier = row.dossierId
      ? await this.prisma.bookDossier.findUnique({ where: { id: row.dossierId } })
      : null;
    if (!dossier) return this.finishRegen(task.operationId, DRAFT_INPUT_MISSING);
    try {
      // Вход шага - снимок на начало операции (`T261`), пишется до вызова автора: батч ищется по
      // телу запроса, а правка анализа редактором за время ожидания сменила бы тело.
      const input =
        item.regen.input ?? (await this.snapshotRegen(row, gate, index, task.operationId));
      if (input === null) return await this.finishRegen(task.operationId);
      const context = await this.contextOf(row, dossier.data, data, undefined, input);
      const spec: StepRegen = {
        target: item.target,
        current: input.base,
        remark: item.regen.remark,
      };
      const record = await this.produceStep(
        row,
        gate,
        item.step,
        context,
        item.regen.pending,
        ctx,
        {
          spec,
          index,
        },
      );
      if (record === null) return await this.finishRegen(task.operationId);
      if (record.step.outcome === 'failed') {
        return await this.finishRegen(
          task.operationId,
          record.step.failedReason ?? DRAFT_INVALID_RESPONSE,
        );
      }
      const value = blocksValue(record.draft?.blocks ?? {}, item.target);
      // Причины снятия - в ход сразу, что бы ни стало с итогом (решение арбитра `F07 | F07-2b`, Q2).
      const withReasons = (current: AnalysisWriteData) =>
        withRegenDropped(current, item.step, record.step.dropped, record.droppedSources ?? []);
      if (value === undefined) {
        await ctx.renewLease();
        await this.fields.mutate(row, gate, withReasons);
        return await this.finishRegen(task.operationId, regenFailure(record, item.target));
      }
      await ctx.renewLease();
      const saved = await this.fields.mutate(row, gate, (current) =>
        withRegenerated(withReasons(current), index, regenResult(record, item, value)),
      );
      if (!saved) return await this.finishRegen(task.operationId);
      await this.fields.settleStep(row, gate, item.step, index);
      return await this.finishRegen(task.operationId);
    } catch (error) {
      if (error instanceof NotFoundException) {
        return this.finishRegen(task.operationId, DRAFT_INPUT_MISSING);
      }
      throw error;
    }
  }

  /** Конец перегенерации: отметка снимается в той же транзакции, что закрывает операцию. */
  private async finishRegen(
    operationId: string,
    failedReason: string | null = null,
  ): Promise<LlmTaskStepResult> {
    await this.tasks.completeOperation(operationId, (tx) =>
      this.clearRegenMark(operationId, tx, failedReason),
    );
    return { kind: 'done' };
  }

  private async runStep(
    row: ContentDraft,
    gate: AnalysisGate,
    dossier: unknown,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    let data = await this.fields.read(row, gate);
    if (!data) return stepGone(this.tasks, row.operationId);
    // Запись шага не той формы: номер следующего шага не вывести, оплаченный шаг не повторяется.
    if (data.stepsBroken) return failRun(this.tasks, row, DRAFT_DATA_INVALID);
    // Итог шага сохранён, а запись не дошла (обрыв между записями): дописать.
    const waiting = [
      ...new Set(data.items.filter((i) => i.outcome === 'waiting').map((i) => i.step)),
    ];
    for (const step of waiting) {
      if ((await this.fields.settleStep(row, gate, step)) === 'gone') {
        return stepGone(this.tasks, row.operationId);
      }
    }
    data = await this.fields.read(row, gate);
    if (!data) return stepGone(this.tasks, row.operationId);
    const step = data.steps.length + 1;
    if (step > data.stepsTotal) {
      if ((await this.fields.markCore(row, gate)) === null)
        return stepGone(this.tasks, row.operationId);
      return finishRun(this.tasks, row);
    }
    const n = step as AnalysisStepNumber;
    const resumed = resumableOf(data.pending, stepKey(n), row.operationId);
    const context = await this.contextOf(row, dossier, data, resumed?.cast);
    const record = await this.produceStep(row, gate, n, context, data.pending, ctx);
    if (record === null) return stepGone(this.tasks, row.operationId);
    await ctx.renewLease();
    const saved = await this.fields.mutate(row, gate, (current) =>
      current.steps.length + 1 === n ? withStep(current, record) : null,
    );
    if (!saved) return stepGone(this.tasks, row.operationId);
    // Шаг уже записан другой попыткой (аренда истекла посреди вызова): этот итог не пишется и не
    // решается - следующий шаг начнёт с записанного.
    if (!saved.written) return { kind: 'continue' };
    if ((await this.fields.settleStep(row, gate, n)) === 'gone') {
      return stepGone(this.tasks, row.operationId);
    }
    // Ядро - по записанному после шага 3 (`tech.md` §3, К5), а не в конце хода: шаги 4-5 его не
    // меняют, и плашка ядра видна, пока они идут.
    if (n === CORE_STEP && (await this.fields.markCore(row, gate)) === null) {
      return stepGone(this.tasks, row.operationId);
    }
    return { kind: 'continue' };
  }

  /**
   * Вход шага, который влезает (`fitStepInput`, Р8): и запрос автора, и запрос проверяющей с тем
   * же входом и запасом на ответ автора (`stepInputFits`) - иначе проверяющая молча отпала бы
   * `too_long` на длинной книге после оплаченного шага автора.
   */
  private fittingInput(
    step: AnalysisStepNumber,
    context: StepContext,
    quotes: ReturnType<typeof indexChapters>,
    regen: StepRegen | null,
    review: StageModels,
  ): Promise<{ input: StepInput; source: StepSource } | null> {
    const fits = (input: StepInput) => stepInputFits(this.llm, input, review);
    return fitStepInput(step, context, quotes, fits, regen);
  }

  /**
   * Снимок входа перегенерации (`T261`): сохранённый анализ и основа блока - по состоянию на сейчас; пишется один раз. Другая попытка успела раньше - берётся её снимок.
   * `null` - блок или операция ушли.
   */
  private async snapshotRegen(
    row: ContentDraft,
    gate: AnalysisGate,
    index: number,
    operationId: string,
  ): Promise<RegenInput | null> {
    const saved = await this.fields.mutate(row, gate, async (current, tx) => {
      const item = current.items[index];
      if (!item?.regen) return null;
      if (item.regen.input) return null;
      // Сохранённый анализ - под замком хода, через `tx`: соединения пула сверх транзакции не берутся.
      const state = await this.fields.state(tx, row.bookVersionId);
      // Оплаченный текст до `T261` несёт снимок героев (`PendingStep.cast`): шаг идёт по нему.
      const resumed = resumableOf(item.regen.pending, `regen:${index}`, operationId);
      const stored = storedWith(state.stored, resumed?.cast);
      const input: RegenInput = {
        stored,
        base: regenBase(item, stored),
        keyPage: pageKeyBlocks(current, stored),
      };
      return withItem(current, index, { regen: { ...item.regen, input } });
    });
    return saved?.data.items[index]?.regen?.input ?? null;
  }

  /** Шаг: цикл качества и итог; `null` - ход больше не принимает шаг этой операции. */
  private async produceStep(
    row: ContentDraft,
    gate: AnalysisGate,
    step: AnalysisStepNumber,
    context: StepContext,
    pending: PendingStep | null,
    ctx: LlmTaskContext,
    regen: { spec: StepRegen; index: number } | null = null,
  ): Promise<StepRecord | null> {
    const quotes = indexChapters(
      new Map(context.chapters.map((c) => [c.number, htmlToParagraphs(c.content)])),
    );
    // Вызовы и снимок моделей - операции задачи: у перегенерации она своя, не операция хода.
    const owner = gate.operationId ?? row.operationId;
    const op = await this.prisma.llmOperation.findUnique({
      where: { id: owner },
      select: { settingsSnapshot: true },
    });
    const snapshot = op?.settingsSnapshot ?? null;
    // Перегенерацию одного блока ждёт редактор: проверка идёт сначала той же моделью синхронно; при
    // её отказе (нет провайдера, 429, 5xx и таймаут после повторов) - батчем той же модели, и тогда
    // ждёт часами, как до `T247` (`T247 | code-review-круг-1`, `-круг-3`). Ответ автора оборван
    // лимитом - клиент `X:batch` пропускает (`batch_after_truncation`) и идёт к запасной этапа, а у неё
    // может не быть вердикта (`LEGACY-480`). Автор перегенерации и ход целиком - на моделях снимка
    // (`T247 | code-review-круг-2`). Вход меряется той же цепочкой проверки, что её позовёт (`T252`).
    const review = await stepReviewModels(this.llm, ANALYSIS_REVIEW_STAGE, snapshot, !!regen);
    const fit = await this.fittingInput(step, context, quotes, regen?.spec ?? null, review.measure);
    if (fit === null) return failedRecord(step, DRAFT_TOO_LONG, null);
    // Перегенерация держит оплаченный текст в своём блоке, ход - в данных хода.
    const key = regen ? `regen:${regen.index}` : stepKey(step);
    // Снимок героев - тот, которым шаг писался: возобновлённый шаг уже идёт по нему (`contextOf`).
    const cast: CastSnapshot = { stored: [...(context.stored.characters ?? [])] };
    const keep = async (resume: PendingStep['resume']) => {
      const saved = await this.fields.mutate(row, gate, (data) => {
        const pending = { key, operationId: owner, resume, cast };
        if (!regen) return { ...data, pending };
        const current = data.items[regen.index]?.regen;
        return current ? withItem(data, regen.index, { regen: { ...current, pending } }) : null;
      });
      if (saved === null) throw new RunGone();
    };
    let result: QualityLoopResult<StepDraft>;
    try {
      result = await runQualityLoop(this.llm, owner, ctx, {
        ...stepLoopSpec(fit.input, {
          author: runStageModels(snapshot, null, STEP_STAGES[step]),
          review: review.call,
        }),
        onAuthored: (a) => keep({ draft: a.draft, attempt: a.attempt, authorModel: a.authorModel }),
        onChecked: (c) =>
          keep({
            draft: c.draft,
            attempt: c.attempt,
            authorModel: c.authorModel,
            checked: { remarks: c.remarks, review: c.review },
          }),
        resume: resumableOf(pending, key, owner)?.resume,
      });
    } catch (error) {
      if (error instanceof RunGone) return null;
      throw error;
    }
    if (!result.ok) return failedRecord(step, DRAFT_INVALID_RESPONSE, fit.source);
    if (step !== EXTERNAL_STEP) return doneRecord(step, result, fit.source);
    // Шаг 5: сначала снимается то, что не пишется и так (импорт, сомнение проверяющей), затем
    // источники открывает код - источник считается нужным только по утверждениям, которые
    // будут записаны; утверждения без проверенного источника снимаются.
    const sourced = withoutInvalidSources(result.draft, result.remarks);
    const { valid } = withoutInvalid(sourced.draft.blocks, sourced.remarks);
    // Сомнение снимает утверждение, только если осталось после переделки (`product.md` §3.4):
    // переделки не было (второй проход не удался) - сомнение остаётся флагом.
    const doubted =
      result.attempt === 2
        ? withoutDoubted({ ...sourced.draft, blocks: valid }, sourced.remarks)
        : {
            draft: { ...sourced.draft, blocks: valid },
            fixes: [] as StepFix[],
            applied: [],
            kept: {},
          };
    const checks = await openSources(this.fetcher, doubted.draft);
    if (sourcesOffline(checks)) throw new SourcesOffline();
    const titles = context.names?.titles ?? [context.bookTitle];
    const authors = context.names?.authors ?? [context.author];
    let verdict = verifyExternal(doubted.draft, checks, titles, authors);
    // Перегенерация: новые источники - только в пределах сохранённого списка (решение арбитра
    // `F07 | F07-2b`, предел) - первичный отбор; окончательно предел проверяют запись и «Accept».
    const stored = context.stored.sources ?? [];
    if (regen) {
      const limited = overLimit(doubted.draft, verdict, stored);
      if (limited.size > 0) {
        verdict = verifyExternal(doubted.draft, checks, titles, authors, limited);
      }
    }
    // Снятое сомнением утверждение уходит из флагов: причина - в `dropped`, а путь замечания
    // указывал бы уже на соседний элемент. Сомнение, которое ничего не сняло, остаётся флагом.
    // Прочие замечания - на номера итога: снятые абзацы и элементы сдвигают соседей (`F07-2b`).
    const remarks = remapRemarks(
      sourced.remarks.filter((r) => !doubted.applied.includes(r)),
      composeKept(composeKept(sourced.kept, doubted.kept), verdict.kept),
    );
    return doneRecord(step, { ...result, remarks, draft: verdict.draft }, fit.source, {
      ...verdict,
      fixes: [...sourced.fixes, ...doubted.fixes, ...verdict.fixes],
    });
  }

  /**
   * Досье, глоссарий, главы, сохранённый анализ, ключи другого языка и SEO-ключи - вход шага.
   * `cast` - снимок героев возобновляемого шага (`PendingStep.cast`, `T258`): сохранённые герои - из
   * него, а не из живого анализа; запись и «Accept» сверяют живой. `input` - снимок входа
   * перегенерации (`RegenInput`, `T261`): весь сохранённый анализ - из него.
   */
  async contextOf(
    row: ContentDraft,
    dossier: unknown,
    data: AnalysisWriteData,
    cast?: CastSnapshot,
    input?: RegenInput,
  ): Promise<StepContext> {
    const [version, glossary, chapters, state, otherKeys, versions, seo] = await Promise.all([
      this.prisma.bookVersion.findUnique({
        where: { id: row.bookVersionId },
        select: {
          title: true,
          author: true,
          originalLanguage: true,
          originalTitle: true,
          alternativeTitles: true,
        },
      }),
      row.glossaryId
        ? this.prisma.bookGlossary.findUnique({
            where: { id: row.glossaryId },
            select: { data: true },
          })
        : null,
      allChapters(this.prisma, row.bookVersionId, { number: true, title: true, content: true }),
      this.fields.state(this.prisma, row.bookVersionId),
      otherLanguageKeys(this.prisma, this.dossiers, row.bookVersionId, row.language),
      this.prisma.bookVersion.findMany({
        where: { book: { versions: { some: { id: row.bookVersionId } } } },
        select: { title: true, author: true, originalTitle: true },
        take: NAME_VERSIONS_MAX,
      }),
      keywordsForTarget(this.prisma, row.bookVersionId, 'analysis'),
    ]);
    const stored = input ? input.stored : storedWith(state.stored, cast);
    return {
      language: row.language,
      dossier,
      glossary: glossary?.data ?? null,
      bookTitle: version?.title ?? '',
      author: version?.author ?? '',
      stored,
      merged: data.merged,
      // Страница ключей перегенерации - из снимка (`T261`, решение арбитра `F09 | F09-12 круг 2` K1).
      keyPage: input?.keyPage ?? pageKeyBlocks(data, stored),
      chapters: withChapterText(chapters),
      otherKeys,
      seo,
      originalLanguage: version?.originalLanguage ?? '',
      alternativeTitles: version?.alternativeTitles ?? null,
      originalTitles: [
        ...new Set([version?.originalTitle ?? '', ...versions.map((v) => v.originalTitle ?? '')]),
      ].filter((t) => t !== ''),
      names: {
        titles: [...new Set([version?.title ?? '', ...versions.map((v) => v.title)])].filter(
          (t) => t !== '',
        ),
        authors: [...new Set([version?.author ?? '', ...versions.map((v) => v.author)])].filter(
          (a) => a !== '',
        ),
      },
    };
  }
}

/**
 * Открытие источников шага 5 фетчером (`tech.md` §4, решение арбитра `F07 | F07-2a`): не больше
 * четырёх одновременно; разовый сбой канала или сервера (`NETWORK`, `TIMEOUT`, 5xx) и отказ
 * сайта 403/429 (решение арбитра `T165 | LEGACY-492`) - один повтор, адрес - не больше двух
 * запросов. Перед повтором после 403/429 - одна пауза на шаг. Не открылась - отказ
 * (`opened: false`), текст не хранится; `transport` - отказ канала, а не адреса (`sourcesOffline`).
 */
export async function openSources(
  fetcher: Pick<SourceFetcherService, 'fetchMany'>,
  draft: StepDraft,
  pause: (ms: number) => Promise<void> = waitMs,
): Promise<PageCheck[]> {
  const urls = (draft.blocks.sources ?? []).map((source) => source.url);
  const pages: SourceFetchResult[] = await fetcher.fetchMany(urls, new Map());
  const again = pages.flatMap((page, i) => (retryable(page) ? [i] : []));
  if (again.length > 0) {
    if (again.some((i) => isSiteRefusal(pages[i]))) await pause(REFUSAL_RETRY_PAUSE_MS);
    const second = await fetcher.fetchMany(
      again.map((i) => urls[i]),
      new Map(),
    );
    again.forEach((i, k) => (pages[i] = second[k]));
  }
  return pages.map((page, i) => ({
    host: page.host || hostOf(urls[i]),
    opened: page.ok,
    text: page.ok ? page.text : '',
    // Канал - только `NETWORK` (нет сети или имён у исполнителя). Медленный сайт (`TIMEOUT`) и
    // отказ его сервера (`CONNECTION`) - свойство адреса: иначе такой источник ставил бы ход на
    // паузу, и «Continue» повторял бы её без конца.
    transport: page.reason === 'NETWORK',
  }));
}

/**
 * Отказ сайта 403/429: бывает и разовым (один адрес отвечает то 200, то 403, `LEGACY-492`), и
 * постоянным - отличить их может только повтор.
 */
const isSiteRefusal = (page: SourceFetchResult): boolean =>
  !page.ok && page.reason === 'HTTP_STATUS' && (page.status === 403 || page.status === 429);

/** Разовый сбой, который стоит повторить: канал, ответ сервера 5xx или отказ 403/429. */
const retryable = (page: SourceFetchResult): boolean =>
  !page.ok &&
  (page.reason === 'NETWORK' ||
    page.reason === 'TIMEOUT' ||
    page.reason === 'CONNECTION' ||
    (page.reason === 'HTTP_STATUS' && (page.status ?? 0) >= 500) ||
    isSiteRefusal(page));

/** Итог шага до записи: запись шага, блоки к записи, связи и выброшенные цитаты. */
export interface StepRecord {
  step: AnalysisStep;
  draft: StepDraft | null;
  /**
   * Цели, не прошедшие импорт после переделки, - не пишутся (`product.md` §8 п.3): блок, у `facts` -
   * подполе (`facts.narrator`) или весь `facts`.
   */
  invalid: Set<string>;
  review: AnalysisItem['review'];
  /** Источники шага 5, не прошедшие проверку кода (`product.md` §3.3). */
  droppedSources?: DroppedSource[];
  /** Единицы записи шага 5, которые проверка источников сняла целиком. */
  unverified?: ReadonlySet<string>;
}

function failedRecord(
  step: AnalysisStepNumber,
  reason: string,
  source: StepSource | null,
): StepRecord {
  return {
    step: {
      step,
      verdict: 'failed',
      remarks: [],
      attempt: 1,
      outcome: 'failed',
      failedReason: reason,
      authorModel: null,
      review: null,
      source,
      dropped: [],
    },
    draft: null,
    invalid: new Set(),
    review: null,
  };
}

export function doneRecord(
  step: AnalysisStepNumber,
  result: LoopDraft,
  source: StepSource,
  external?: { droppedSources: DroppedSource[]; fixes: StepFix[]; unverified: string[] },
): StepRecord {
  const { valid, invalid } = withoutInvalid(result.draft.blocks, result.remarks);
  const remarks = [...result.remarks];
  // Все записанные внешние блоки несут флаг: человек сверяет даты и имена (`product.md` §3.3).
  const checks = external ? externalChecks(valid) : [];
  remarks.push(...checks);
  return {
    step: {
      step,
      // Внешний шаг что-то записал (сверяет человек) или что-то снял (видно, что и почему) - `flags`.
      verdict:
        (checks.length > 0 || (external?.fixes.length ?? 0) > 0) && result.verdict === 'ok'
          ? 'flags'
          : result.verdict,
      remarks,
      attempt: result.attempt,
      outcome: 'done',
      failedReason: null,
      authorModel: result.authorModel,
      review: result.review,
      source,
      dropped: [...result.draft.fixes, ...(external?.fixes ?? [])],
    },
    draft: { ...result.draft, blocks: valid },
    invalid,
    review: result.review,
    ...(external
      ? { droppedSources: external.droppedSources, unverified: new Set(external.unverified) }
      : {}),
  };
}

/**
 * Итог шага в данных хода: запись шага, итоги поверх прошлых, связи тем, выброшенные цитаты и
 * ждущие блоки шага - решение о записи принимает `settleStep` под замком.
 */
export function withStep(data: AnalysisWriteData, record: StepRecord): AnalysisWriteData {
  const n = record.step.step;
  const items = [...data.items];
  const blocks = record.draft?.blocks ?? {};
  // Пункт связей без замечаний: вердикт - по ответу проверяющей.
  const linksVerdict = reviewedVerdict([], record.review);
  for (const target of STEP_TARGETS[n]) {
    const value = blocksValue(blocks, target);
    const remarks = remarksOfTarget(record.step.remarks, target);
    if (value === undefined) {
      if (record.unverified?.has(target)) {
        items.push(item(target, n, 'failed', [], record, 'none', null, EXTERNAL_UNVERIFIED));
        continue;
      }
      if (!isInvalidTarget(record.invalid, target)) continue;
      items.push(item(target, n, 'failed', remarks, record, 'none', null, 'IMPORT_INVALID'));
      continue;
    }
    const verdict = reviewedVerdict(remarks, record.review);
    items.push(item(target, n, verdict, remarks, record, 'waiting', value, null));
  }
  const links = record.draft?.themeLinks ?? null;
  if (n === 3 && links) {
    if (Object.keys(links.characters).length > 0) {
      items.push({
        ...item('characters', 3, linksVerdict, [], record, 'waiting', null, null),
        links: true,
      });
    }
    if (Object.keys(links.keyQuotes).length > 0) {
      items.push({
        ...item('keyQuotes', 3, linksVerdict, [], record, 'waiting', null, null),
        links: true,
      });
    }
  }
  return {
    ...data,
    steps: [...data.steps, record.step],
    items,
    merged: mergeSteps(data.merged, blocks),
    themeLinks: n === 3 ? links : data.themeLinks,
    droppedQuotes: [
      ...data.droppedQuotes,
      ...stepDroppedQuotes(n, record.draft?.droppedQuotes ?? []),
    ],
    droppedSources: [...data.droppedSources, ...(record.droppedSources ?? [])],
    pending: null,
  };
}

/**
 * Почему перегенерация не дала блока: импорт, предел источников (все утверждения держались на не
 * влезших - освободить место, а не перегенерировать снова), проверка источников, иное.
 */
function regenFailure(record: StepRecord, target: AnalysisTarget): string {
  if (isInvalidTarget(record.invalid, target)) return 'IMPORT_INVALID';
  if (!record.unverified?.has(target)) return DRAFT_INVALID_RESPONSE;
  const own = record.step.dropped.filter((fix) => pathInTarget(fix.path, target));
  return own.length > 0 && own.every((fix) => fix.code === 'LIMIT_OUT')
    ? 'LIMIT_OUT'
    : EXTERNAL_UNVERIFIED;
}

/**
 * Замечание кода о прежней теме, на которую ссылаются герои или цитаты (`regenRemarks`): путь - у
 * ссылки, а не у `themes`, и по блоку оно не узнаётся; итогу тем оно своё.
 */
const isThemeKeyRemark = (remark: DraftRemark): boolean =>
  remark.code === 'IMPORT_INVALID' &&
  /^(characters|keyQuotes)\.[^.\s:]+\.themeKeys/.test(remark.where);

/** Итог перегенерации блока из итога шага: флаги своего блока, выброшенные цитаты с номером шага. */
function regenResult(record: StepRecord, target: AnalysisItem, value: unknown): RegenResult {
  const remarks = [
    ...remarksOfTarget(record.step.remarks, target.target),
    ...(target.target === 'themes' ? record.step.remarks.filter(isThemeKeyRemark) : []),
  ];
  return {
    value,
    verdict: reviewedVerdict(remarks, record.review),
    remarks,
    review: record.review,
    droppedQuotes: stepDroppedQuotes(target.step, record.draft?.droppedQuotes ?? []),
    // Связи новых тем и проверенные источники блока шага 5 - вместе с итогом (`F07-2b`).
    links: target.target === 'themes' ? (record.draft?.themeLinks ?? null) : null,
    sources: target.step === EXTERNAL_STEP ? (record.draft?.blocks.sources ?? null) : null,
    speakers: target.target === 'keyQuotes' ? record.step.dropped.filter(isSpeakerFix) : null,
  };
}

/** Сохранённый анализ с героями снимка оплаченного текста (`PendingStep.cast`); нет снимка - как есть. */
function storedWith(
  stored: StoredBookAnalysis,
  cast: CastSnapshot | undefined,
): StoredBookAnalysis {
  if (!cast) return stored;
  return { ...stored, characters: cast.stored.length > 0 ? [...cast.stored] : null };
}

/** Оплаченный текст той же единицы и операции - шаг возобновляется с него; иначе `null`. */
function resumableOf(pending: PendingStep | null, key: string, owner: string): PendingStep | null {
  return pending && pending.key === key && pending.operationId === owner ? pending : null;
}

function item(
  target: AnalysisTarget,
  step: AnalysisStepNumber,
  verdict: AnalysisItem['verdict'],
  remarks: DraftRemark[],
  record: StepRecord,
  outcome: AnalysisItem['outcome'],
  value: unknown,
  failedReason: string | null,
): AnalysisItem {
  return {
    target,
    step,
    verdict,
    remarks,
    review: record.review,
    outcome,
    hash: null,
    value,
    failedReason,
    links: false,
    regen: null,
    regenFailedReason: null,
  };
}
