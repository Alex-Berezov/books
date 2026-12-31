import { Injectable } from '@nestjs/common';
import { ContentDraft, LlmOperation, LlmTask, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { RICH_HTML_MAX_LENGTH } from '../../../shared/validators/rich-html.decorator';
import { lockSummary } from '../../book-summary/book-summary-lock';
import { SUMMARY_SECTION_LIMITS } from '../../book-summary/dto/create-book-summary-section.dto';
import { LlmService } from '../../llm/llm.service';
import { EnqueueTaskInput, LlmTaskService } from '../../llm-worker/llm-task.service';
import { LlmTaskContext, LlmTaskHandler, LlmTaskStepResult } from '../../llm-worker/llm-task.types';
import { chapterPages } from '../chapter-pages';
import { DossierDemandService } from '../dossier/dossier-demand.service';
import { runQualityLoop } from '../draft-quality/quality-loop';
import { reviewInputFits } from '../draft-quality/input-fits';
import { stepReviewModels } from '../draft-quality/regen-review';
import {
  clearRegenMarkOf,
  draftRowOf,
  regenResumeOf,
  runTaskInput,
  runTaskPayload,
} from '../draft-quality/run-regen';
import { ChapterIndex, indexChapters } from '../draft-quality/quote-check';
import { failRun, finishRun, RunGone, stepGone } from '../draft-quality/run-steps';
import { pauseOnFailure } from '../pause-by-failure';
import { runStageModels, StageModels } from '../run/run-models';
import {
  DRAFT_INPUT_MISSING,
  DRAFT_INVALID_RESPONSE,
  DRAFT_TOO_LONG,
} from '../content-draft/content-draft.constants';
import { ContentDraftService } from '../content-draft/content-draft.service';
import {
  hasVisibleText,
  savedFull,
  sectionChapters,
  SummaryContext,
  summaryContextOf,
} from './summary-sources';
import { htmlToParagraphs } from '../content-draft/content-draft.text';
import { awaitDraftContext } from '../content-draft/draft-context-wait';
import { LabeledText } from '../draft-quality/text-checks';
import { SummaryTarget } from './summary-checks';
import { summaryHtml } from './summary-html';
import {
  DRAFT_NO_PLAN,
  SUMMARY_REVIEW_STAGE,
  SUMMARY_WRITE_TASK_KIND,
} from './summary-write.constants';
import {
  hasText,
  partKey,
  PendingText,
  readWriteData,
  sectionItems,
  SummaryWriteData,
  toJson,
  withItem,
  WriteItem,
} from './summary-write.data';
import { DraftGate, regenGate, runGate, SummaryWriteFields } from './summary-write.fields';
import {
  AUTHOR_STAGE,
  briefPart,
  fullPart,
  loopSpec,
  PartInput,
  RunPlanSection,
  runPlanOf,
  SectionText,
  sectionPart,
  sectionSource,
} from './summary-write.parts';

/** Задача хода (`index` нет) или перегенерации текста `index` (`tech.md` §4, Р2). */
export const summaryWriteTaskInput = (
  row: Pick<ContentDraft, 'id' | 'bookVersionId' | 'language'>,
  operationId: string,
  index: number | null = null,
): EnqueueTaskInput => runTaskInput(SUMMARY_WRITE_TASK_KIND, row, operationId, index);

/** Как сохраняется оплаченный текст до итога части: ход - в данных хода, перегенерация - в своём тексте. */
type PendingSlot = {
  read: (data: SummaryWriteData) => PendingText | null;
  write: (data: SummaryWriteData, pending: PendingText | null) => SummaryWriteData;
};

const runSlot: PendingSlot = {
  read: (data) => data.pending,
  write: (data, pending) => ({ ...data, pending }),
};

const regenSlot = (index: number): PendingSlot => ({
  read: (data) => data.items[index]?.regen?.pending ?? null,
  write: (data, pending) => {
    const regen = data.items[index]?.regen;
    return regen ? withItem(data, index, { regen: { ...regen, pending } }) : data;
  },
});

/**
 * Текст раздела плана: сохранённый редактором с текстом - его (полный строится из правки,
 * `product.md` §5), иначе текст хода; нет ни того, ни другого - `null`. Одно правило на тексты
 * полного (`sectionTexts`) и на соседей сверки начала (`neighboursOf`). `runFirst` - текст хода
 * раньше сохранённого: сосед шага хода на заполненной версии - новый текст этого хода, а не
 * старый сохранённый (решение арбитра `F09-11 | круг 3`, Н2).
 */
function sectionTextOf(
  number: number,
  saved: ReadonlyArray<{ number: number; title: string; text: string }>,
  items: readonly WriteItem[],
  { runFirst }: { runFirst: boolean } = { runFirst: false },
): SectionText | null {
  const label = `section ${number}`;
  const own = saved.find((s) => s.number === number);
  const ownText = own ? htmlToParagraphs(own.text) : '';
  const fromSaved = own && ownText !== '' ? { label, title: own.title, text: ownText } : null;
  const item = items.find((i) => i.number === number);
  const fromRun =
    item && hasText(item) ? { label, title: item.title ?? '', text: item.text } : null;
  return runFirst ? (fromRun ?? fromSaved) : (fromSaved ?? fromRun);
}

/**
 * Шаги хода пересказа (`F06-2`; `features/F06-summary-autofill/tech.md` §4-§5). Одна задача - один
 * шаг, продолжение - следующей задачей: разделы плана досье по порядку → полный → «Очень кратко»,
 * каждый текст - циклом качества, запись в поля после каждой части (обрыв не теряет готового).
 * Полный строится, только когда текст есть у каждого раздела плана (`product.md` §3). Пауза
 * операции (потолок, лимит, деньги) ход не меняет; «Continue» продолжает с сохранённого (Р3).
 *
 * Перегенерация текста хода `ready` - своя операция и задача с `index` (Р2, Р5): условие записи -
 * её операция у этого текста; первый текст раздела достраивает полный и «Очень кратко».
 */
@Injectable()
export class SummaryWriteHandler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly tasks: LlmTaskService,
    private readonly dossiers: DossierDemandService,
    private readonly drafts: ContentDraftService,
    private readonly fields: SummaryWriteFields,
  ) {}

  readonly handler: LlmTaskHandler = {
    run: (task, ctx) => this.run(task, ctx),
    onFailed: (task, reason) => pauseOnFailure(this.tasks, task, reason),
  };

  /**
   * «Continue» операции перегенерации (Р2): её строку `findUnique` по `operationId` не находит -
   * строка ищется по `data @> regen.operationId`; задача - только пока перегенерация её.
   */
  regenResume(op: LlmOperation): Promise<EnqueueTaskInput[]> {
    return regenResumeOf(
      this.prisma,
      'summary_write',
      op,
      (data) => readWriteData(data).items,
      summaryWriteTaskInput,
    );
  }

  /** Отмена операции перегенерации: снимается отметка у её текста, ход остаётся `ready` (Р2). */
  onRegenCancelled(op: LlmOperation, tx: Prisma.TransactionClient): Promise<void> {
    return this.clearRegenMark(op.id, tx);
  }

  /** Отметка перегенерации `operationId` снимается у её текста в транзакции отмены. */
  clearRegenMark(operationId: string, tx: Prisma.TransactionClient): Promise<void> {
    return clearRegenMarkOf(tx, 'summary_write', operationId, {
      lock: lockSummary,
      read: readWriteData,
      clear: (data, index) => toJson(withItem(data, index, { regen: null })),
    });
  }

  private async run(task: LlmTask, ctx: LlmTaskContext): Promise<LlmTaskStepResult> {
    const { index } = runTaskPayload(task);
    const row = await draftRowOf(this.prisma, task);
    if (!row || row.kind !== 'summary_write') {
      await this.tasks.completeOperation(task.operationId);
      return { kind: 'done' };
    }
    return index === null ? this.runStep(row, task, ctx) : this.regenStep(row, index, task, ctx);
  }

  private async runStep(
    row: ContentDraft,
    task: LlmTask,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    // Ход отбросили, он кончился или задача не его операции: делать нечего.
    if (row.status !== 'building' || row.operationId !== task.operationId) {
      await this.tasks.completeOperation(task.operationId);
      return { kind: 'done' };
    }
    if (!row.dossierId) {
      return awaitDraftContext(
        {
          db: this.prisma,
          tasks: this.tasks,
          dossiers: this.dossiers,
          languageOf: (id) => this.drafts.languageOf(id),
        },
        row,
      );
    }
    const dossier = await this.prisma.bookDossier.findUnique({ where: { id: row.dossierId } });
    if (!dossier) return failRun(this.tasks, row, DRAFT_INPUT_MISSING);
    const plan = runPlanOf(dossier.data);
    if (plan.length === 0) return failRun(this.tasks, row, DRAFT_NO_PLAN);
    const gate = runGate(row.operationId);
    const data = await this.fields.mutate(row, gate, (d) =>
      d.plannedSections === plan.length ? null : { ...d, plannedSections: plan.length },
    );
    // Строки нет или она уже не этой операции: операция закрывается, а не висит `active` (круг 5).
    if (!data) return stepGone(this.tasks, row.operationId);
    // Текст, записанный в данные, но не дошедший до поля (обрыв между записями): дописать.
    const waiting = [...data.items.keys()].filter((i) => data.items[i].outcome === 'waiting');
    await this.fields.settleEach(row, gate, waiting);
    const context = await this.contextOf(row, dossier.data);
    const step = await this.nextPart(row, data, plan, context, null);
    if (step === null) return finishRun(this.tasks, row);
    return this.producePart(row, gate, runSlot, step, row.operationId, ctx, {
      replaceAt: null,
      regenIndex: null,
    });
  }

  /** Перегенерация текста `index`: сам текст, затем при первом тексте раздела - полный и «Очень кратко». */
  private async regenStep(
    row: ContentDraft,
    index: number,
    task: LlmTask,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    const gate = regenGate(task.operationId, index);
    const data = readWriteData(row.data);
    const item = data.items[index];
    if (!item?.regen || !gate.allows(row, data) || !row.dossierId) {
      await this.tasks.completeOperation(task.operationId);
      return { kind: 'done' };
    }
    const dossier = await this.prisma.bookDossier.findUnique({ where: { id: row.dossierId } });
    const plan = dossier ? runPlanOf(dossier.data) : [];
    const context = await this.contextOf(row, dossier?.data ?? null);
    if (!item.regen.produced) {
      const part = await this.partFor(row, data, plan, context, item, item.regen.remark);
      if (part === null) return this.finishRegen(task.operationId);
      return this.producePart(row, gate, regenSlot(index), { index, part }, task.operationId, ctx, {
        replaceAt: index,
        regenIndex: index,
      });
    }
    // Достройка (`tech.md` §4): у раздела раньше текста не было - полный и «Очень кратко» тем же
    // ходом; часть, которую достройка уже пробовала, не повторяется.
    const tail =
      item.target === 'section' && item.regen.tail
        ? await this.nextPart(row, data, plan, context, item.regen.tailDone)
        : null;
    if (tail === null) return this.finishRegen(task.operationId);
    return this.producePart(row, gate, regenSlot(index), tail, task.operationId, ctx, {
      replaceAt: null,
      regenIndex: index,
    });
  }

  /**
   * Следующая часть хода: раздел плана без текста хода, затем полный и «Очень кратко». `tried` -
   * достройка перегенерацией: только полный и «Очень кратко», если их нет или они не удались, и
   * только те, что эта достройка ещё не пробовала (повтора без предела нет).
   */
  private async nextPart(
    row: ContentDraft,
    data: SummaryWriteData,
    plan: RunPlanSection[],
    context: SummaryContext,
    tried: ReadonlyArray<'full' | 'brief'> | null,
  ): Promise<{ index: number; part: PartInput | FailedPart } | null> {
    const sections = sectionItems(data);
    if (tried === null && sections.length < plan.length) {
      const section = plan[sections.length];
      const chapters = await sectionChapters(this.prisma, row.bookVersionId, section);
      const source = sectionSource(section, chapters, row.language);
      if (source.chapters.length === 0) {
        return {
          index: data.items.length,
          part: { failed: DRAFT_INPUT_MISSING, target: 'section', source },
        };
      }
      const neighbours = await this.neighboursOf(row, data, plan, section.number, {
        withNext: false,
      });
      return { index: data.items.length, part: sectionPart(context, source, null, neighbours) };
    }
    const sectionTexts = await this.sectionTexts(row, data, plan);
    // Полный - только когда текст есть у каждого раздела плана (`product.md` §3).
    if (sectionTexts === null) return null;
    const fullAt = data.items.findIndex((i) => i.target === 'full');
    const full = fullAt < 0 ? null : data.items[fullAt];
    if (!full || !hasText(full)) {
      // Свой полный хода уже не удался - ход его не повторяет; повтор - «Regenerate». Достройка
      // пробует его один раз.
      if ((tried === null && full) || tried?.includes('full')) return null;
      const quotes = await this.quoteIndex(row.bookVersionId);
      return {
        index: fullAt < 0 ? data.items.length : fullAt,
        part: fullPart(context, sectionTexts, quotes, null),
      };
    }
    const briefAt = data.items.findIndex((i) => i.target === 'brief');
    const brief = briefAt < 0 ? null : data.items[briefAt];
    if (brief && (hasText(brief) || tried === null)) return null;
    if (tried?.includes('brief')) return null;
    // «Очень кратко» хода - по полному этого хода, проверенному моделью (решение арбитра, круг 2);
    // сохранённый полный редактора - только у «Regenerate» «Очень кратко» (`partFor`).
    const fullText = full.text;
    const quotes = await this.quoteIndex(row.bookVersionId);
    return {
      index: briefAt < 0 ? data.items.length : briefAt,
      part: briefPart(context, fullText, quotes, null),
    };
  }

  /** Вход перегенерации текста: тот же, что у хода, плюс замечание редактора. */
  private async partFor(
    row: ContentDraft,
    data: SummaryWriteData,
    plan: RunPlanSection[],
    context: SummaryContext,
    item: WriteItem,
    remark: string | null,
  ): Promise<PartInput | FailedPart | null> {
    if (item.target === 'section') {
      const section = plan.find((p) => p.number === item.number);
      if (!section) return null;
      const chapters = await sectionChapters(this.prisma, row.bookVersionId, section);
      const source = sectionSource(section, chapters, row.language);
      if (source.chapters.length === 0)
        return { failed: DRAFT_INPUT_MISSING, target: 'section', source };
      const neighbours = await this.neighboursOf(row, data, plan, section.number, {
        withNext: true,
      });
      return sectionPart(context, source, remark, neighbours);
    }
    const sections = await this.sectionTexts(row, data, plan);
    if (item.target === 'full') {
      if (sections === null) return null;
      return fullPart(context, sections, await this.quoteIndex(row.bookVersionId), remark);
    }
    const fullItem = data.items.find((i) => i.target === 'full');
    const fullText =
      (await savedFull(this.prisma, row.bookVersionId)) ??
      (fullItem && hasText(fullItem) ? fullItem.text : null);
    if (fullText === null) return null;
    return briefPart(context, fullText, await this.quoteIndex(row.bookVersionId), remark);
  }

  /**
   * Соседи раздела по плану для сверки начала (`checkOpeningRepeat`, решение арбитра
   * `F09 | F09-11`): у хода предыдущий (следующий ещё не написан), у перегенерации и следующий.
   * Текст - `sectionTextOf`: у хода текст хода раньше сохранённого, у перегенерации - как у
   * полного (`F09-11 | круг 3`, Н2); соседа без текста нет.
   */
  private async neighboursOf(
    row: ContentDraft,
    data: SummaryWriteData,
    plan: RunPlanSection[],
    number: number,
    { withNext }: { withNext: boolean },
  ): Promise<LabeledText[]> {
    const at = plan.findIndex((p) => p.number === number);
    if (at < 0) return [];
    const near = (withNext ? [plan[at - 1], plan[at + 1]] : [plan[at - 1]]).filter(
      (p): p is RunPlanSection => p !== undefined,
    );
    if (near.length === 0) return [];
    const saved = await this.prisma.bookSummarySection.findMany({
      where: { bookVersionId: row.bookVersionId, number: { in: near.map((p) => p.number) } },
      select: { number: true, title: true, text: true },
      take: near.length,
    });
    const items = sectionItems(data);
    return near.flatMap((section) => {
      // У хода - текст хода раньше сохранённого, у перегенерации - сохранённый (правка редактора).
      const found = sectionTextOf(section.number, saved, items, { runFirst: !withNext });
      return found ? [{ label: found.label, text: found.text }] : [];
    });
  }

  /**
   * Тексты разделов для полного (`tech.md` §4 шаг 2): раздел, сохранённый редактором с текстом, -
   * его текст (полный строится из правки, `product.md` §5), иначе текст хода. Нет текста хотя бы
   * у одного раздела плана - `null`.
   */
  async sectionTexts(
    row: ContentDraft,
    data: SummaryWriteData,
    plan: RunPlanSection[],
  ): Promise<SectionText[] | null> {
    const saved = await this.prisma.bookSummarySection.findMany({
      where: { bookVersionId: row.bookVersionId },
      select: { number: true, title: true, text: true },
      orderBy: { number: 'asc' },
      take: SUMMARY_SECTION_LIMITS.sectionsPerVersion,
    });
    const items = sectionItems(data);
    const texts: SectionText[] = [];
    for (const section of plan) {
      const found = sectionTextOf(section.number, saved, items);
      if (!found) return null;
      texts.push(found);
    }
    return texts;
  }

  /**
   * Одна часть: цикл качества (оплаченный текст сохраняется до проверяющей и до переделки, Р3),
   * текст в данные хода, затем в поле или в предложение (`tech.md` §5). Место полного и «Очень
   * кратко» находится под замком при записи, а не по снимку шага: две достройки не пишут в одно
   * место. Неудачная перегенерация прежний текст не стирает - пишет только причину.
   */
  private async producePart(
    row: ContentDraft,
    gate: DraftGate,
    slot: PendingSlot,
    step: { index: number; part: PartInput | FailedPart },
    operationId: string,
    ctx: LlmTaskContext,
    opts: { replaceAt: number | null; regenIndex: number | null },
  ): Promise<LlmTaskStepResult> {
    const { part } = step;
    const item =
      'failed' in part
        ? failedItem(part)
        : await this.loop(row, gate, slot, part, operationId, ctx);
    // Строка больше не принимает шаг этой операции (отброшена, перегенерацию сняли): операция
    // закрывается, а не остаётся `active` без задач (круг 4).
    if (item === null) return stepGone(this.tasks, operationId);
    await ctx.renewLease();
    let at = opts.replaceAt ?? step.index;
    let settle = item.verdict !== 'failed';
    const tailPart = opts.replaceAt === null && part.target !== 'section';
    const saved = await this.fields.mutate(row, gate, (data) => {
      const items = [...data.items];
      if (tailPart) {
        const existing = items.findIndex((i) => i.target === part.target);
        at = existing < 0 ? items.length : existing;
      }
      const current = items[at];
      const keepsText = current !== undefined && hasText(current);
      if (tailPart && keepsText) {
        // Часть с текстом уже написала другая достройка: свой ответ поверх не пишется.
        settle = false;
      } else if (opts.replaceAt !== null && current?.regen) {
        const regen = { ...current.regen, pending: null, produced: true };
        const failedAgain = item.verdict === 'failed' && keepsText;
        items[at] = failedAgain
          ? { ...current, regen, regenFailedReason: item.failedReason }
          : { ...item, regen, regenFailedReason: null };
        if (failedAgain) settle = false;
      } else {
        items[at] = item;
      }
      let next = slot.write({ ...data, items }, null);
      // Достройка отмечает испробованную часть у текста перегенерации: повтора без предела нет.
      const regenAt = opts.regenIndex;
      const regen = regenAt === null ? null : next.items[regenAt]?.regen;
      if (tailPart && regenAt !== null && regen) {
        next = withItem(next, regenAt, {
          regen: { ...regen, tailDone: [...regen.tailDone, tailTarget(part.target)] },
        });
      }
      return next;
    });
    if (!saved) return stepGone(this.tasks, operationId);
    if (settle) await this.fields.settle(row, gate, at);
    return { kind: 'continue' };
  }

  /** Цикл качества части; обрыв от модуля LLM (деньги, лимит) уходит исполнителю - пауза. */
  private async loop(
    row: ContentDraft,
    gate: DraftGate,
    slot: PendingSlot,
    part: PartInput,
    operationId: string,
    ctx: LlmTaskContext,
  ): Promise<WriteItem | null> {
    const base = itemBase(part);
    const op = await this.prisma.llmOperation.findUnique({
      where: { id: operationId },
      select: { settingsSnapshot: true },
    });
    const snapshot = op?.settingsSnapshot ?? null;
    // Перегенерацию ждёт редактор: проверка - синхронной моделью перед батчем (`T252`, как у анализа).
    const review = await stepReviewModels(this.llm, SUMMARY_REVIEW_STAGE, snapshot, gate.regen);
    const key = partKey(part.target, base.number);
    const current = await this.fields.read(row, gate);
    if (!current) return null;
    const pending = slot.read(current);
    const resume =
      pending && pending.key === key && pending.operationId === operationId
        ? pending.resume
        : undefined;
    // Не влезает во вход автора или проверяющей - «не удалось» до вызова (решение арбитра
    // `F06 | F06-2`, Р4; вход проверяющей - `T257`, как `stepInputFits` анализа). Оплаченный текст
    // части уже сохранён (обрыв после вызова) - не меряется: смена настроек за паузу его не бросает.
    const fit = {
      authorStage: AUTHOR_STAGE[part.target],
      reviewStage: SUMMARY_REVIEW_STAGE,
      author: part.author(null),
      review: part.review(''),
    };
    if (!resume && !(await reviewInputFits(this.llm, fit, review.measure))) {
      return { ...base, verdict: 'failed', outcome: 'none', failedReason: DRAFT_TOO_LONG };
    }
    // Строку отбросили или перегенерацию сняли посреди цикла: дальше ни одного платного вызова
    // (решение арбитра, круг 3) - цикл обрывается, шаг кончается.
    const keep = async (resume: PendingText['resume']) => {
      const saved = await this.fields.mutate(row, gate, (data) =>
        slot.write(data, { key, operationId, resume }),
      );
      if (saved === null) throw new RunGone();
    };
    let result: Awaited<ReturnType<typeof runQualityLoop<string>>>;
    try {
      result = await this.runLoop(operationId, ctx, part, snapshot, review.call, keep, resume);
    } catch (error) {
      if (error instanceof RunGone) return null;
      throw error;
    }
    if (!result.ok) {
      return { ...base, verdict: 'failed', outcome: 'none', failedReason: DRAFT_INVALID_RESPONSE };
    }
    return this.itemOfResult(base, result.draft, result);
  }

  private runLoop(
    operationId: string,
    ctx: LlmTaskContext,
    part: PartInput,
    snapshot: Prisma.JsonValue | null,
    review: StageModels,
    keep: (resume: PendingText['resume']) => Promise<void>,
    resume: PendingText['resume'] | undefined,
  ) {
    return runQualityLoop(this.llm, operationId, ctx, {
      ...loopSpec(part, {
        author: runStageModels(snapshot, null, AUTHOR_STAGE[part.target]),
        review,
      }),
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
  }

  /** Итог цикла с текстом → текст хода: видимый текст и предел поля проверяются здесь же. */
  private itemOfResult(
    base: WriteItem,
    draft: string,
    result: Extract<Awaited<ReturnType<typeof runQualityLoop<string>>>, { ok: true }>,
  ): WriteItem {
    const html = summaryHtml(draft);
    // Запись идёт мимо валидаторов DTO ручек: длина и видимый текст - здесь же (`@RichHtml`).
    if (!hasVisibleText(html)) {
      return { ...base, verdict: 'failed', outcome: 'none', failedReason: DRAFT_INVALID_RESPONSE };
    }
    if (html.length > RICH_HTML_MAX_LENGTH.text) {
      return { ...base, verdict: 'failed', outcome: 'none', failedReason: DRAFT_TOO_LONG };
    }
    return {
      ...base,
      text: draft,
      attempt: result.attempt,
      verdict: result.verdict,
      remarks: result.remarks,
      review: result.review,
      authorModel: result.authorModel,
      outcome: 'waiting',
    };
  }

  /** Контекст шага: одна сборка с оценкой перегенерации (`summaryContextOf`). */
  private contextOf(row: ContentDraft, dossier: unknown): Promise<SummaryContext> {
    return summaryContextOf(this.prisma, row, dossier);
  }

  /**
   * Индекс цитат полного и «Очень кратко» по всей версии (`QUOTE_NOT_VERBATIM`): главы идут
   * страницами (`F05-Rb`), в памяти остаются только абзацы для сверки, а не строки глав с HTML.
   */
  private async quoteIndex(versionId: string): Promise<ChapterIndex> {
    const paragraphs = new Map<number, string>();
    for await (const page of chapterPages(this.prisma, versionId, {
      number: true,
      content: true,
    })) {
      for (const c of page) paragraphs.set(c.number, htmlToParagraphs(c.content));
    }
    return indexChapters(paragraphs);
  }

  private async finishRegen(operationId: string): Promise<LlmTaskStepResult> {
    // Отметка снимается в той же транзакции, что закрывает операцию: обрыв между ними не оставляет
    // операцию без отметки, которую «Continue» уже не найдёт (круг 4).
    await this.tasks.completeOperation(operationId, (tx) => this.clearRegenMark(operationId, tx));
    return { kind: 'done' };
  }
}

/** Часть, которую не из чего писать: раздел без текста глав (`tech.md` §4 шаг 1). */
interface FailedPart {
  failed: string;
  target: SummaryTarget;
  source?: ReturnType<typeof sectionSource>;
}

function itemBase(part: {
  target: SummaryTarget;
  source?: ReturnType<typeof sectionSource>;
}): WriteItem {
  return {
    target: part.target,
    number: part.source?.section.number ?? null,
    title: part.source?.title ?? null,
    readerChapter: part.source?.readerChapter ?? null,
    chapters: part.source ? [...part.source.section.chapters].sort((a, b) => a - b) : null,
    text: '',
    attempt: 1,
    verdict: 'failed',
    remarks: [],
    review: null,
    outcome: 'none',
    failedReason: null,
    authorModel: null,
    fieldHash: null,
    fieldMode: null,
    fieldBase: null,
    regenFailedReason: null,
    regen: null,
  };
}

const failedItem = (part: FailedPart): WriteItem => ({
  ...itemBase(part),
  failedReason: part.failed,
});

/** Часть достройки - полный или «Очень кратко»; раздел сюда не попадает по построению. */
function tailTarget(target: SummaryTarget): 'full' | 'brief' {
  if (target === 'section') throw new Error('A section is not a tail part');
  return target;
}
