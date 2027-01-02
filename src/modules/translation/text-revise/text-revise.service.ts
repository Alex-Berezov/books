import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ContentDraft, Language, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { codedConflict } from '../../../shared/errors/coded-conflict';
import { codedBadRequest } from '../../../shared/errors/coded-error';
import { stableJson } from '../../../shared/json/stable-json';
import { EMPTY_BOOK_ANALYSIS } from '../../book-analysis/book-analysis-data';
import { BookAnalysisService } from '../../book-analysis/book-analysis.service';
import { BookSummarySectionsService } from '../../book-summary/book-summary-sections.service';
import { BookSummaryService } from '../../book-summary/book-summary.service';
import { moneyUsd } from '../../llm/dto/llm-money';
import { LlmBudgetService } from '../../llm/llm-budget.service';
import { LlmService, StageCallEstimator } from '../../llm/llm.service';
import { LlmTaskService } from '../../llm-worker/llm-task.service';
import { httpCode, llmTaskConflict } from '../../llm-worker/llm-worker.errors';
import { seoCoverageDto } from '../../seo-core/dto/seo-coverage-response.dto';
import { SeoPromptKeywords, untakenKeywords } from '../../seo-core/prompt-keywords';
import { seoKeywordUsageOf, SeoUsageService } from '../../seo-core/seo-usage.service';
import { ANALYSIS_BLOCK_CHANGED } from '../analysis-write/analysis-write.constants';
import { blockPrint, targetValue } from '../analysis-write/analysis-write.data';
import {
  analysisWriteRefused,
  AnalysisWriteFields,
  importBodyOf,
  PLAN_ATTEMPTS,
} from '../analysis-write/analysis-write.fields';
import { AcceptConfirm, acceptReader, noteAutoText } from '../content-draft/auto-text-landing';
import {
  DRAFT_LIMIT_FACTOR,
  DRAFT_LIMIT_TOO_LOW,
  DRAFT_TX_OPTIONS,
} from '../content-draft/content-draft.constants';
import { regenReview } from '../draft-quality/regen-review';
import { cancelRegens } from '../draft-quality/run-regen';
import { stageEstimatorFor } from '../llm-model-checks';
import {
  TextReviseDto,
  TextReviseEstimateDto,
  TextReviseItemDto,
  TextReviseRunDto,
  TextReviseRunItemDto,
} from '../dto/text-revise-response.dto';
import {
  SUMMARY_FIELD_CHANGED,
  SUMMARY_FULL_UNFINISHED,
} from '../summary-write/summary-write.constants';
import { fieldPrint, sectionPrint } from '../summary-write/summary-write.data';
import { SummaryWriteFields } from '../summary-write/summary-write.fields';
import { lockVersionRow } from '../version-lock';
import {
  REVISE_ROW_TARGETS_MAX,
  REVISE_TARGETS_MAX,
  ReviseNothingReason,
  TEXT_REVISE_ITEM_NOT_PROPOSED,
  TEXT_REVISE_ITEM_UNKNOWN,
  TEXT_REVISE_NO_TEXT,
  TEXT_REVISE_NOTHING_TO_DO,
  TEXT_REVISE_ONE_BY_ONE,
  TEXT_REVISE_REVIEW_STAGE,
  TEXT_REVISE_ROW_FULL,
  TEXT_REVISE_TARGET_BUSY,
  TEXT_REVISE_TARGET_UNKNOWN,
  TEXT_REVISE_WRITE_STAGE,
} from './text-revise.constants';
import {
  afterPrint,
  isLiveOutcome,
  readReviseData,
  ReviseData,
  ReviseItem,
  reviseDataJson,
  ReviseTarget,
  reviseTargetKey,
  reviseTargetOf,
  withReviseItem,
} from './text-revise.data';
import { textReviseTaskInput, TextReviseHandler } from './text-revise.handler';
import { layoutKeys } from './text-revise.keys';
import { reviseLoopInput } from './text-revise.loop';
import { reviseAuthorRequest } from './text-revise.prompts';
import { lockedRow, mutateRow, saveRow, TEXT_REVISE_KIND } from './text-revise.row';
import { promptText, savedTarget, storedAnalysis } from './text-revise.sources';

/** Автор и проверка - × 2 прохода (одна переделка), сверху. */
const PASSES = 2;

/** Цель, готовая к старту: сохранённый текст, его отпечаток и невзятые ключи раскладкой вида. */
interface PreparedTarget {
  target: ReviseTarget;
  before: unknown;
  basePrint: string;
  keywords: SeoPromptKeywords | null;
}

interface Version {
  id: string;
  language: Language;
  title: string;
  author: string;
  alternativeTitles: Prisma.JsonValue;
}

const VERSION_SELECT = {
  id: true,
  language: true,
  title: true,
  author: true,
  alternativeTitles: true,
} as const;

const unknownTarget = () =>
  codedBadRequest(
    TEXT_REVISE_TARGET_UNKNOWN,
    'A target is summary brief|full|section with a number, or an analysis block of steps 1-4',
  );

/** Цель дважды в одном запросе: вторая правка того же текста ушла бы в `stale` (Q4). */
const repeatedTarget = (target: ReviseTarget) =>
  codedBadRequest(
    TEXT_REVISE_TARGET_UNKNOWN,
    `A target is repeated in the request (${reviseTargetKey(target)}): each target goes once`,
  );

const nothingToDo = (reason: ReviseNothingReason) =>
  codedBadRequest(
    TEXT_REVISE_NOTHING_TO_DO,
    reason === 'no_seo_core'
      ? 'The version has no keyword core: write a remark or build the core first'
      : reason === 'all_keys_taken'
        ? 'Every keyword of this text is already in it: write a remark'
        : 'This text gets no keywords: write a remark',
    { reason },
  );

const notProposed = () =>
  llmTaskConflict(TEXT_REVISE_ITEM_NOT_PROPOSED, 'The revision is not a proposal');

/** Текст цели изменили после старта: 409 кода вида с содержимым сейчас (решение арбитра В4). */
const textChanged = (target: ReviseTarget, current: unknown) =>
  codedConflict(
    target.kind === 'analysis' ? ANALYSIS_BLOCK_CHANGED : SUMMARY_FIELD_CHANGED,
    'The text was changed after the revision started: reload it',
    { current: current ?? null },
  );

/** Цель уже правится или ждёт решения в открытой строке версии (решение `F10 | F10-1 круг 1 Q4`). */
const busyTarget = (target: ReviseTarget) =>
  llmTaskConflict(
    TEXT_REVISE_TARGET_BUSY,
    `The target is already being revised or waits for a decision (${reviseTargetKey(target)}): accept or discard it first`,
  );

/** Цели, которые держит открытая строка: `building` и `proposed` (`isLiveOutcome`). */
const liveKeys = (items: readonly ReviseItem[]): Set<string> =>
  new Set(
    items
      .filter((i) => !('broken' in i) && isLiveOutcome(i.outcome))
      .map((i) => reviseTargetKey(i.target)),
  );

/** Отметки операций целей, которых нет среди уже снятых `cancelled` (чтение под замком строки). */
const lateRegens = (items: readonly ReviseItem[], cancelled: readonly string[]): string[] =>
  items.flatMap((i) =>
    i.regen && !cancelled.includes(i.regen.operationId) ? [i.regen.operationId] : [],
  );

function assertNotBusy(items: readonly ReviseItem[], targets: readonly ReviseTarget[]): void {
  const live = liveKeys(items);
  const busy = targets.find((t) => live.has(reviseTargetKey(t)));
  if (busy) throw busyTarget(busy);
}

/**
 * Ход «Revise» (`F10-1`; `features/F10-text-revision/tech.md` §3): правка сохранённого текста
 * пересказа и анализа под невзятые ключи и замечание редактора. Итог - всегда предложение:
 * «Accept» сверяет отпечаток текста на старте под замком вида и пишет тем же телом, что ход вида.
 */
@Injectable()
export class TextReviseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly budget: LlmBudgetService,
    private readonly tasks: LlmTaskService,
    private readonly seoUsage: SeoUsageService,
    private readonly handler: TextReviseHandler,
    private readonly summaryFields: SummaryWriteFields,
    private readonly analysisFields: AnalysisWriteFields,
    private readonly summaries: BookSummaryService,
    private readonly sections: BookSummarySectionsService,
    private readonly analyses: BookAnalysisService,
  ) {}

  /** Оценка целей: те же проверки 400/409, что у старта, и те же запросы, что уйдут модели. */
  async estimate(
    versionId: string,
    rawTargets: string,
    rawRemark: string | undefined,
  ): Promise<TextReviseEstimateDto> {
    const version = await this.version(versionId);
    const remark = rawRemark?.trim() || null;
    const targets = parseTargets(rawTargets);
    // Те же отказы и в том же порядке, что у старта: сначала цели (400/409 вида), потом цель
    // открытой строки - 409 (Q4), здесь без замка.
    const prepared = await this.prepareAll(version, targets, remark);
    assertNotBusy(await this.openItems(versionId), targets);
    const usd = (await this.costs(version, prepared, remark)).map(usdUp);
    // Та же сумма, с которой старт сверяет `limitUsd` (`targetLimits`): подсказка не даёт 400.
    const total = stageUsdOf(usd);
    return {
      targets: prepared.map((p, i) => ({
        target: targetDto(p.target),
        usd: moneyUsd(usd[i]),
        keywords: p.keywords ? p.keywords.primary.length + p.keywords.secondary.length : 0,
      })),
      stageUsd: moneyUsd(total),
      suggestedLimitUsd: moneyUsd(total.mul(DRAFT_LIMIT_FACTOR)),
    };
  }

  /**
   * Старт (задание `F10-1` п.4): проверки целей, ключи, оценка, потолок, операция на цель; под
   * замком строки версии цели дописываются в открытую строку версии или заводят новую (В1).
   * `limitUsd` - на весь запрос: доля цели - `limitUsd × usd цели / stageUsd`, сумма не больше
   * `limitUsd`; меньше `stageUsd` - 400 `DRAFT_LIMIT_TOO_LOW`; без него - оценка цели ×
   * `DRAFT_LIMIT_FACTOR` (решение арбитра `F10 | F10-1 круг 1 Q1`). Повтор цели в запросе - 400,
   * цель живая в открытой строке - 409 `TEXT_REVISE_TARGET_BUSY` (Q4).
   */
  async start(
    versionId: string,
    input: { targets: readonly unknown[]; remark?: string; limitUsd?: string },
    createdById: string,
  ): Promise<TextReviseDto> {
    const version = await this.version(versionId);
    const remark = input.remark?.trim() || null;
    const targets = uniqueTargets(input.targets.map((t) => reviseTargetOf(t) ?? throwUnknown()));
    const prepared = await this.prepareAll(version, targets, remark);
    this.llm.assertEnabled();
    const usd = await this.costs(version, prepared, remark);
    if (await this.budget.ceilingReached()) {
      throw llmTaskConflict('LLM_CEILING_REACHED', 'LLM spending ceiling is reached');
    }
    const limits = targetLimits(usd, input.limitUsd);
    const review = await regenReview(this.llm, TEXT_REVISE_REVIEW_STAGE, [TEXT_REVISE_WRITE_STAGE]);
    const opData = await Promise.all(
      limits.map((limitUsd) =>
        this.llm.operationData({
          kind: 'draft',
          bookVersionId: versionId,
          limitUsd,
          createdById,
          contentKind: TEXT_REVISE_KIND,
          models: review.models,
        }),
      ),
    );
    const id = await this.prisma.$transaction(async (tx) => {
      await lockVersionRow(tx, versionId);
      const open = await this.openRow(tx, versionId);
      const have = open?.data.items.length ?? 0;
      if (have + prepared.length > REVISE_ROW_TARGETS_MAX) {
        throw llmTaskConflict(
          TEXT_REVISE_ROW_FULL,
          `A revision run holds at most ${REVISE_ROW_TARGETS_MAX} targets: decide the open ones first`,
        );
      }
      // Под замком версии - до операций: вторая правка живой цели ушла бы в `stale` (Q4).
      assertNotBusy(open?.data.items ?? [], targets);
      const ops: string[] = [];
      for (const data of opData) {
        ops.push((await tx.llmOperation.create({ data, select: { id: true } })).id);
      }
      const items = prepared.map((p, i) => newItem(p, remark, ops[i]));
      const data: ReviseData = { items: [...(open?.data.items ?? []), ...items] };
      const row = open
        ? open.row
        : await tx.contentDraft.create({
            data: {
              bookVersionId: versionId,
              kind: TEXT_REVISE_KIND,
              status: 'ready',
              language: version.language,
              operationId: ops[0],
              data: reviseDataJson(data),
            },
          });
      if (open) await saveRow(tx, row.id, data);
      for (const [i, operationId] of ops.entries()) {
        await this.tasks.enqueue(textReviseTaskInput(row, operationId, have + i), tx);
      }
      return row.id;
    }, DRAFT_TX_OPTIONS);
    return this.get(versionId, id);
  }

  /** Строка хода версии с целями; чужая версия или не этот вид - 404. */
  async get(versionId: string, id: string): Promise<TextReviseDto> {
    const row = await this.prisma.contentDraft.findUnique({ where: { id } });
    if (!row || row.kind !== TEXT_REVISE_KIND || row.bookVersionId !== versionId) {
      throw new NotFoundException('Revision run not found');
    }
    return this.dto(row);
  }

  /**
   * «Accept» цели (задание `F10-1` п.10): только предложение; отпечаток текста на старте сверяется
   * под замком вида; не совпал - 409 кода вида с содержимым (`current`), цель - `stale`.
   * Опубликованная версия - только с «прочитано» и отпечатком показанного предложения (`T196`).
   */
  async accept(id: string, index: number, confirm: AcceptConfirm): Promise<TextReviseRunDto> {
    const row = await this.row(id);
    const item = this.itemOf(readReviseData(row.data), index);
    if (item.outcome !== 'proposed' || item.after === null) throw notProposed();
    if (confirm.expectedPrint !== undefined && confirm.expectedPrint !== afterPrint(item)) {
      throw notProposed();
    }
    try {
      if (item.target.kind === 'analysis') {
        await this.acceptAnalysis(row, index, item, confirm);
      } else {
        await this.acceptSummary(row, index, item, confirm);
      }
    } catch (error) {
      if (isTextChanged(error)) await this.markStale(row.id, index, item.operationId);
      throw error;
    }
    await this.seoUsage.refreshQuietly(
      row.bookVersionId,
      item.target.kind === 'analysis' ? 'analysis' : 'summary',
    );
    return this.runDto(await this.row(id));
  }

  /** «Discard» цели: идущая - операция снимается, итог - `discarded`; текст версии не трогается. */
  async discardItem(id: string, index: number): Promise<TextReviseRunDto> {
    const row = await this.row(id);
    const item = this.itemOf(readReviseData(row.data), index);
    const first = item.regen ? [item.regen.operationId] : [];
    await cancelRegens(this.tasks, this.handler, first);
    // Отметку цели читаем под замком той же записи, что её закрывает: операция, появившаяся
    // у цели после первого чтения, снимается следом, а не остаётся живой с резервом (L-019).
    let late: string[] = [];
    await mutateRow(this.prisma, id, ({ data }) => {
      const it = data.items[index];
      if (!it || (!isLiveOutcome(it.outcome) && it.outcome !== 'failed')) return null;
      late = lateRegens([it], first);
      return withReviseItem(data, index, { outcome: 'discarded', regen: null, pending: null });
    });
    await cancelRegens(this.tasks, this.handler, late);
    return this.runDto(await this.row(id));
  }

  /** «Discard run»: операции идущих целей снимаются, живые цели - `discarded`, строка закрыта. */
  async discard(id: string): Promise<TextReviseRunDto> {
    const row = await this.row(id);
    const data = readReviseData(row.data);
    const ids = data.items.flatMap((i) => (i.regen ? [i.regen.operationId] : []));
    await cancelRegens(this.tasks, this.handler, ids);
    // Операции целей читаются заново под замком, который закрывает строку: цель, дописанная
    // параллельным стартом между первым чтением и замком, закрыта здесь же, а её операция
    // снимается после коммита - живой операции у закрытой цели не остаётся (L-019).
    const late = await this.prisma.$transaction(async (tx) => {
      const current = await lockedRow(tx, id);
      if (!current) return [];
      const next: ReviseData = {
        items: current.data.items.map((i) =>
          isLiveOutcome(i.outcome) || i.outcome === 'failed'
            ? { ...i, outcome: 'discarded' as const, regen: null, pending: null }
            : i,
        ),
      };
      await tx.contentDraft.update({
        where: { id },
        data: { status: 'discarded', data: reviseDataJson(next) },
      });
      return lateRegens(current.data.items, ids);
    }, DRAFT_TX_OPTIONS);
    await cancelRegens(this.tasks, this.handler, late);
    return this.runDto(await this.row(id));
  }

  /** «Accept all» хода правки нет: каждое предложение читается и принимается отдельно (В2). */
  acceptAll(): never {
    throw llmTaskConflict(
      TEXT_REVISE_ONE_BY_ONE,
      'Revisions are accepted one by one: read each proposal and accept it',
    );
  }

  private async acceptSummary(
    row: ContentDraft,
    index: number,
    item: ReviseItem,
    confirm: AcceptConfirm,
  ): Promise<void> {
    const target = item.target;
    if (target.kind !== 'summary') return;
    const html = typeof item.after === 'string' ? item.after : '';
    let readerId: string | null = null;
    // Версия - до строки хода: тот же порядок замков, что у старта (строка версии → строка хода).
    const checked = async (tx: Prisma.TransactionClient) => {
      const state = await this.summaryFields.state(tx, row.bookVersionId, true);
      readerId = await acceptReader(tx, row.bookVersionId, 'summary', state.published, confirm);
      await this.lockedProposal(tx, row.id, index, item);
      return state;
    };
    const accepted = async (tx: Prisma.TransactionClient) => {
      await noteAutoText(tx, row.bookVersionId, 'summary', readerId);
      await this.setOutcome(tx, row.id, index, 'accepted');
    };
    if (target.part === 'section') {
      const own = await this.prisma.bookSummarySection.findUnique({
        where: {
          bookVersionId_number: { bookVersionId: row.bookVersionId, number: target.number },
        },
        select: { title: true, text: true, readerChapter: true },
      });
      if (!own || sectionPrint(own) !== item.basePrint) throw textChanged(target, own);
      // Номер, заголовок и глава читалки - того же раздела: отпечаток на старте их включает.
      const written = await this.sections.writeGuarded(
        row.bookVersionId,
        { title: own.title, text: html, readerChapter: own.readerChapter },
        {
          decide: async (tx) => {
            const state = await checked(tx);
            const now = state.sections.find((s) => s.number === target.number);
            if (!now || sectionPrint(now) !== item.basePrint)
              throw textChanged(target, now ?? null);
            return { kind: 'replace', number: target.number };
          },
          done: (tx) => accepted(tx),
        },
      );
      if (!written) throw textChanged(target, null);
      return;
    }
    const written = await this.summaries.writeGuarded(row.bookVersionId, target.part, html, {
      allow: async (tx) => {
        const state = await checked(tx);
        const value = target.part === 'full' ? state.summary : state.brief;
        if (fieldPrint(value) !== item.basePrint) throw textChanged(target, { text: value });
        if (target.part === 'brief' && !state.hasText) {
          throw llmTaskConflict(SUMMARY_FULL_UNFINISHED, 'Accept or save the full summary first');
        }
        return true;
      },
      done: (tx) => accepted(tx),
    });
    if (!written) throw textChanged(target, null);
  }

  /**
   * Анализ: тело импорта с одним блоком (`importBodyOf`, подполе `facts` - среди сохранённых) через
   * `saveGuarded`; тело зависит от прочих подполей - разошлось под замком, пересобирается.
   */
  private async acceptAnalysis(
    row: ContentDraft,
    index: number,
    item: ReviseItem,
    confirm: AcceptConfirm,
  ): Promise<void> {
    const target = item.target;
    if (target.kind !== 'analysis') return;
    for (let attempt = 0; attempt < PLAN_ATTEMPTS; attempt++) {
      const stored = await storedAnalysis(this.prisma, row.bookVersionId);
      if (blockPrint(targetValue(stored, target.block)) !== item.basePrint) {
        throw textChanged(target, targetValue(stored, target.block));
      }
      const dto = importBodyOf(target.block, item.after, stored, row.language);
      let readerId: string | null = null;
      let retry = false;
      try {
        const written = await this.analyses.saveGuarded(row.bookVersionId, dto, {
          allow: async (tx, before) => {
            const { published } = await this.analysisFields.state(tx, row.bookVersionId, true);
            readerId = await acceptReader(tx, row.bookVersionId, 'analysis', published, confirm);
            await this.lockedProposal(tx, row.id, index, item);
            if (blockPrint(targetValue(before, target.block)) !== item.basePrint) {
              throw textChanged(target, targetValue(before, target.block));
            }
            const again = importBodyOf(target.block, item.after, before, row.language);
            retry = stableJson(again) !== stableJson(dto);
            return !retry;
          },
          done: async (tx) => {
            await noteAutoText(tx, row.bookVersionId, 'analysis', readerId);
            await this.setOutcome(tx, row.id, index, 'accepted');
          },
        });
        if (written) return;
      } catch (error) {
        if (error instanceof BadRequestException) throw analysisWriteRefused(error);
        throw error;
      }
      if (!retry) break;
    }
    const now = await storedAnalysis(this.prisma, row.bookVersionId);
    throw textChanged(target, targetValue(now, target.block));
  }

  /** Строка хода под замком и то же предложение, что видели до замка. */
  private async lockedProposal(
    tx: Prisma.TransactionClient,
    id: string,
    index: number,
    item: ReviseItem,
  ): Promise<void> {
    const current = await lockedRow(tx, id);
    const it = current?.data.items[index];
    if (
      !current ||
      current.row.status !== 'ready' ||
      !it ||
      it.outcome !== 'proposed' ||
      it.operationId !== item.operationId ||
      afterPrint(it) !== afterPrint(item)
    ) {
      throw notProposed();
    }
  }

  private async setOutcome(
    tx: Prisma.TransactionClient,
    id: string,
    index: number,
    outcome: ReviseItem['outcome'],
  ): Promise<void> {
    const current = await lockedRow(tx, id);
    if (!current) throw notProposed();
    await saveRow(tx, id, withReviseItem(current.data, index, { outcome }));
  }

  /** Текст цели изменили: предложение уже не о сохранённом тексте - `stale`, принять нельзя. */
  private async markStale(id: string, index: number, operationId: string): Promise<void> {
    await mutateRow(this.prisma, id, ({ data }) => {
      const it = data.items[index];
      return it && it.outcome === 'proposed' && it.operationId === operationId
        ? withReviseItem(data, index, { outcome: 'stale' })
        : null;
    });
  }

  /** Открытая строка версии под `FOR UPDATE`: последняя `ready` с живой целью (В1, Q3). */
  private async openRow(tx: Prisma.TransactionClient, versionId: string) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "ContentDraft"
      WHERE "bookVersionId" = ${versionId}
        AND "kind" = 'text_revise'::"ContentDraftKind"
        AND "status" = 'ready'::"ContentDraftStatus"
      ORDER BY "createdAt" DESC, "id" DESC
      LIMIT 1
      FOR UPDATE`;
    if (rows.length === 0) return null;
    const current = await lockedRow(tx, rows[0].id);
    return current && current.data.items.some((i) => isLiveOutcome(i.outcome)) ? current : null;
  }

  /** Цели той же строки, что `openRow`, без замка - отказы оценки до денег (Q4). */
  private async openItems(versionId: string): Promise<ReviseItem[]> {
    const row = await this.prisma.contentDraft.findFirst({
      where: { bookVersionId: versionId, kind: TEXT_REVISE_KIND, status: 'ready' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { data: true },
    });
    return row ? readReviseData(row.data).items : [];
  }

  private async prepareAll(
    version: Version,
    targets: readonly ReviseTarget[],
    remark: string | null,
  ): Promise<PreparedTarget[]> {
    const prepared: PreparedTarget[] = [];
    for (const target of targets) prepared.push(await this.prepare(version, target, remark));
    return prepared;
  }

  /**
   * Цель к старту: сохранённый текст (нет - 409 `TEXT_REVISE_NO_TEXT`), невзятые ключи (отметки
   * `usage` нет - сначала пересчёт) и 400 `TEXT_REVISE_NOTHING_TO_DO` по порядку причин (В3).
   */
  private async prepare(
    version: Version,
    target: ReviseTarget,
    remark: string | null,
  ): Promise<PreparedTarget> {
    const saved = await savedTarget(this.prisma, version.id, target);
    if (!saved.hasText) {
      throw llmTaskConflict(TEXT_REVISE_NO_TEXT, 'This text is empty: there is nothing to revise');
    }
    const keywords = await this.keysOf(version, target);
    if (!remark) {
      if (target.kind === 'summary' && target.part === 'section') {
        throw nothingToDo('no_keys_for_target');
      }
      if (keywords.state === 'no_core') throw nothingToDo('no_seo_core');
      if (keywords.state === 'none') throw nothingToDo('no_keys_for_target');
      if (keywords.keys === null) throw nothingToDo('all_keys_taken');
    }
    return { target, before: saved.value, basePrint: saved.print, keywords: keywords.keys };
  }

  private async keysOf(
    version: Version,
    target: ReviseTarget,
  ): Promise<{ state: 'no_core' | 'none' | 'keys'; keys: SeoPromptKeywords | null }> {
    // Раздел пересказа ключей не получает (README U14): ключи другого раздела - никогда.
    if (target.kind === 'summary' && target.part === 'section')
      return { state: 'none', keys: null };
    const core = await this.prisma.seoCore.findUnique({
      where: { bookVersionId: version.id },
      select: { id: true },
    });
    if (!core) return { state: 'no_core', keys: null };
    const seoTarget = target.kind === 'summary' ? 'summary' : 'analysis';
    let untaken = await untakenKeywords(this.prisma, version.id, seoTarget, seoKeywordUsageOf);
    // Отметки «найден» нет у какой-то строки: невзятые по ней не известны - пересчёт до отбора.
    if (untaken.unmarked) {
      await this.seoUsage.refresh(version.id, seoTarget);
      untaken = await untakenKeywords(this.prisma, version.id, seoTarget, seoKeywordUsageOf);
    }
    if (untaken.total === 0) return { state: 'none', keys: null };
    // Все ключи раздела взяты - `all_keys_taken` только здесь (Q6).
    if (!untaken.keys) return { state: 'keys', keys: null };
    // Сохранённые цитаты и стиль нужны только «Главной мысли» (`meaningKeys`).
    const stored =
      target.kind === 'analysis' && target.block === 'mainIdea'
        ? await storedAnalysis(this.prisma, version.id)
        : EMPTY_BOOK_ANALYSIS;
    const keys = layoutKeys(target, untaken.keys, {
      language: version.language,
      title: version.title,
      author: version.author,
      alternativeTitles: version.alternativeTitles,
      stored,
    });
    // Невзятые есть, но раскладка отдала их другой цели (главные полного - «Очень кратко»,
    // `F09` D7, решение `F10-1 круг 1` Q6):
    // этой цели ключей нет - `no_keys_for_target`, а не «все взяты» (Q6).
    const empty = !keys || keys.primary.length + keys.secondary.length === 0;
    return empty ? { state: 'none', keys: null } : { state: 'keys', keys };
  }

  /** Оценка каждой цели: (автор + проверка) × 2 - по тем же запросам, что уйдут модели. */
  private async costs(
    version: Version,
    prepared: readonly PreparedTarget[],
    remark: string | null,
  ): Promise<Prisma.Decimal[]> {
    const [author, review] = await Promise.all([
      stageEstimatorFor(this.llm, TEXT_REVISE_WRITE_STAGE),
      regenReview(this.llm, TEXT_REVISE_REVIEW_STAGE, [TEXT_REVISE_WRITE_STAGE]),
    ]);
    const usd: Prisma.Decimal[] = [];
    for (const p of prepared) {
      const input = await reviseLoopInput(
        { prisma: this.prisma, seoUsage: this.seoUsage },
        version.id,
        version.language,
        { target: p.target, before: p.before, remark, keywords: p.keywords },
      );
      usd.push(
        targetUsd(
          author,
          review.estimator,
          input.author,
          input.review(promptText(p.target, p.before)),
        ),
      );
    }
    return usd;
  }

  private async version(versionId: string): Promise<Version> {
    const version = await this.prisma.bookVersion.findUnique({
      where: { id: versionId },
      select: VERSION_SELECT,
    });
    if (!version) throw new NotFoundException('Book version not found');
    return version;
  }

  private async row(id: string): Promise<ContentDraft> {
    const row = await this.prisma.contentDraft.findUnique({ where: { id } });
    if (!row || row.kind !== TEXT_REVISE_KIND)
      throw new NotFoundException('Revision run not found');
    return row;
  }

  private itemOf(data: ReviseData, index: number): ReviseItem {
    const item = data.items[index];
    if (!item) throw llmTaskConflict(TEXT_REVISE_ITEM_UNKNOWN, 'The run has no such target');
    return item;
  }

  /** Ответ общих ручек решений: цели без покрытия ключей (решение арбитра `F10 | F10-1` В11). */
  private runDto(row: ContentDraft): Promise<TextReviseRunDto> {
    return this.rowDto(row, runItemDto);
  }

  private dto(row: ContentDraft): Promise<TextReviseDto> {
    return this.rowDto(row, itemDto);
  }

  private async rowDto<T>(
    row: ContentDraft,
    toItem: (item: ReviseItem, index: number, states: OperationStates) => T,
  ) {
    const data = readReviseData(row.data);
    // Статус и пауза операций идущих целей - одним запросом (целей в строке не больше 200).
    const ids = data.items.flatMap((i) => (i.regen ? [i.regen.operationId] : []));
    const ops =
      ids.length === 0
        ? []
        : await this.prisma.llmOperation.findMany({
            where: { id: { in: ids } },
            select: { id: true, status: true, pauseReason: true },
            take: REVISE_ROW_TARGETS_MAX,
          });
    const states = new Map(ops.map((op) => [op.id, op] as const));
    return {
      id: row.id,
      bookVersionId: row.bookVersionId,
      status: row.status,
      language: row.language,
      items: data.items.map((item, index) => toItem(item, index, states)),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}

function throwUnknown(): never {
  throw unknownTarget();
}

/** Цели оценки - JSON строкой параметра: не массив, пусто, больше 20, не цель хода или повтор - 400. */
export function parseTargets(raw: string): ReviseTarget[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw unknownTarget();
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > REVISE_TARGETS_MAX) {
    throw unknownTarget();
  }
  return uniqueTargets(value.map((t) => reviseTargetOf(t) ?? throwUnknown()));
}

/** Повтор цели в запросе по `reviseTargetKey` - 400 `TEXT_REVISE_TARGET_UNKNOWN` (Q4). */
function uniqueTargets(targets: ReviseTarget[]): ReviseTarget[] {
  const seen = new Set<string>();
  for (const target of targets) {
    const key = reviseTargetKey(target);
    if (seen.has(key)) throw repeatedTarget(target);
    seen.add(key);
  }
  return targets;
}

/** Оценка цели в долларах вверх до 8 знаков (`moneyUsd`): подсказка и проверка - одна величина. */
const usdUp = (u: Prisma.Decimal): Prisma.Decimal => u.toDecimalPlaces(8, Prisma.Decimal.ROUND_UP);

/** `stageUsd` - сумма оценок целей, каждая вверх до 8 знаков (`usdUp`). */
const stageUsdOf = (usd: readonly Prisma.Decimal[]): Prisma.Decimal =>
  usd.reduce((sum, u) => sum.add(usdUp(u)), new Prisma.Decimal(0));

/**
 * Предел операции каждой цели (Q1): `limitUsd` запроса делится по оценкам целей - доля
 * `limitUsd × usd_i / stageUsd`, сумма не больше `limitUsd`; `limitUsd < stageUsd` - 400 с
 * наименьшей суммой; без `limitUsd` - оценка цели × `DRAFT_LIMIT_FACTOR`.
 */
export function targetLimits(
  usd: readonly Prisma.Decimal[],
  limitUsd: string | undefined,
): Prisma.Decimal[] {
  if (limitUsd === undefined) return usd.map((u) => u.mul(DRAFT_LIMIT_FACTOR));
  const limit = new Prisma.Decimal(limitUsd);
  // Оценки целей - вверх до 8 знаков, как в подсказке оценки: `stageUsd` подсказки - ровно эта
  // сумма, и `limitUsd == stageUsd` проходит; доля `limit × c_i / stage ≥ c_i` - число с 8 знаками,
  // округление вниз не уводит её ниже оценки цели.
  const up = usd.map(usdUp);
  const stage = stageUsdOf(up);
  if (limit.lt(stage)) {
    throw codedBadRequest(
      DRAFT_LIMIT_TOO_LOW,
      `limitUsd is for the whole request and must cover the estimate of every target: at least ${moneyUsd(stage)}`,
    );
  }
  // Оценка ноль (бесплатные модели) - поровну; доли округляются вниз до 8 знаков, сумма не больше.
  return up.map((u) =>
    (stage.isZero() ? limit.div(up.length) : limit.mul(u).div(stage)).toDecimalPlaces(
      8,
      Prisma.Decimal.ROUND_DOWN,
    ),
  );
}

function isTextChanged(error: unknown): boolean {
  if (!(error instanceof ConflictException)) return false;
  const code = httpCode(error);
  return code === SUMMARY_FIELD_CHANGED || code === ANALYSIS_BLOCK_CHANGED;
}

function targetUsd(
  author: StageCallEstimator,
  review: StageCallEstimator,
  input: Parameters<typeof reviseAuthorRequest>[0],
  reviewRequest: ReturnType<typeof reviseAuthorRequest>,
): Prisma.Decimal {
  return author
    .estimate(reviseAuthorRequest(input, null))
    .add(review.estimate(reviewRequest, author.maxTokens))
    .mul(PASSES);
}

function newItem(p: PreparedTarget, remark: string | null, operationId: string): ReviseItem {
  return {
    target: p.target,
    runId: null,
    operationId,
    basePrint: p.basePrint,
    before: p.before,
    remark,
    keywords: p.keywords,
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
    regen: { operationId },
    pending: null,
  };
}

const targetDto = (t: ReviseTarget): TextReviseItemDto['target'] =>
  t.kind === 'analysis'
    ? { kind: 'analysis', part: null, number: null, block: t.block }
    : {
        kind: 'summary',
        part: t.part,
        number: t.part === 'section' ? t.number : null,
        block: null,
      };

type OperationStates = ReadonlyMap<
  string,
  { status: TextReviseItemDto['operationStatus']; pauseReason: TextReviseItemDto['pauseReason'] }
>;

/** Цель с покрытием до/после - ручки хода `text-revise` (В11). */
const itemDto = (item: ReviseItem, index: number, states: OperationStates): TextReviseItemDto => ({
  ...runItemDto(item, index, states),
  coverageBefore: item.coverageBefore ? seoCoverageDto(item.coverageBefore) : null,
  coverageAfter: item.coverageAfter ? seoCoverageDto(item.coverageAfter) : null,
});

/** Цель без покрытия - общие ручки решений `content-drafts/:id/*` (В11). */
function runItemDto(
  item: ReviseItem,
  index: number,
  states: OperationStates,
): TextReviseRunItemDto {
  const state = item.regen ? states.get(item.regen.operationId) : undefined;
  return {
    index,
    target: targetDto(item.target),
    runId: null,
    operationId: item.operationId,
    operationStatus: state?.status ?? null,
    pauseReason: state?.pauseReason ?? null,
    basePrint: item.basePrint,
    before: promptText(item.target, item.before),
    after: item.after === null ? null : promptText(item.target, item.after),
    print: afterPrint(item),
    remark: item.remark,
    keywords: item.keywords,
    remarks: item.remarks,
    review: item.review
      ? {
          kind: item.review.kind,
          model: item.review.kind === 'answered' ? item.review.model : null,
        }
      : null,
    verdict: item.verdict,
    authorModel: item.authorModel,
    attempt: item.attempt,
    outcome: item.outcome,
    failedReason: item.failedReason,
  };
}
