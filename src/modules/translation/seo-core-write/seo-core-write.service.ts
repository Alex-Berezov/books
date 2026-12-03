import { Injectable, NotFoundException } from '@nestjs/common';
import { ContentDraft, LlmOperation, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { moneyUsd } from '../../llm/dto/llm-money';
import { LlmBudgetService } from '../../llm/llm-budget.service';
import { LlmService } from '../../llm/llm.service';
import { toOperationDto } from '../../llm-worker/llm-operation.mapper';
import { LlmTaskService } from '../../llm-worker/llm-task.service';
import { llmTaskConflict } from '../../llm-worker/llm-worker.errors';
import { SEO_CORE_MAX_KEYWORDS } from '../../seo-core/seo-core.limits';
import { SeoCoreService } from '../../seo-core/seo-core.service';
import { DRAFT_LIMIT_FACTOR, DRAFT_TX_OPTIONS } from '../content-draft/content-draft.constants';
import { startConflict } from '../content-draft/start-conflict';
import { discardPrevious } from '../draft-quality/run-regen';
import {
  SeoCoreWriteDto,
  SeoCoreWriteEstimateDto,
  SeoCoreWriteStateDto,
} from '../dto/seo-core-write-response.dto';
import { stageEstimatorFor } from '../llm-model-checks';
import {
  SEO_CLASSIFY_BATCH,
  SEO_CORE_CLASSIFY_STAGE,
  SEO_CORE_EXPAND_STAGE,
  SEO_EXPAND_MAX,
  SEO_GSC_PHRASES_MAX,
  SEO_SUGGEST_MAX,
} from './seo-core-write.constants';
import { emptySeoWriteData, readSeoWriteData, seoWriteDataJson } from './seo-core-write.data';
import { SeoCoreWriteHandler, seoCoreWriteTaskInput } from './seo-core-write.handler';
import { seoClassifyRequest, seoExpandRequest } from './seo-core-write.prompts';
import { classifyInputOf, expandInputOf, suggestSeeds } from './seo-core-write.steps';
import {
  dataForSeoBuildReserve,
  SEO_PROVIDER_CEILING_USD,
} from '../../seo-core/providers/dataforseo.client';
import { SeoProvidersConfig } from '../../seo-core/providers/seo-providers.config';

const KIND = 'seo_core_write' as const;

/** Каждый вызов оценки — с одним повтором по замечанию (`callShaped`, `remarks: 1`). */
const PASSES = 2;

/** Фраза пакета в оценке: предел длины фразы ядра не нужен — запросы короткие, а это верх среднего. */
const ESTIMATE_PHRASE = 'x'.repeat(60);

/**
 * Ход «Build SEO core» (`F09-3`; `features/F09-seo-core/tech.md` §4): оценка, старт, чтение и отмена.
 * Ручки — как у соседних ходов (`versions/:id/drafts/seo_core_write`, только `admin`; отмена — общая
 * `content-drafts/:id/discard-run`, решение арбитра `F09 | F09-3` Q1). Предложений и перегенераций нет:
 * ход пишет ядро сам, «Continue» — общий `resumeTasks`.
 */
@Injectable()
export class SeoCoreWriteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly budget: LlmBudgetService,
    private readonly tasks: LlmTaskService,
    private readonly seoCore: SeoCoreService,
    private readonly handler: SeoCoreWriteHandler,
    private readonly providers: SeoProvidersConfig,
  ) {}

  async estimate(versionId: string): Promise<SeoCoreWriteEstimateDto> {
    return (await this.estimateOf(versionId)).dto;
  }

  /**
   * Ручной старт: прежний готовый или упавший ход отбрасывается; один строящийся ход на версию —
   * частичным уникальным индексом (`DRAFT_IN_PROGRESS`, L-019).
   */
  async start(
    versionId: string,
    limitUsd: Prisma.Decimal | undefined,
    createdById: string | null,
  ): Promise<SeoCoreWriteDto> {
    this.llm.assertEnabled();
    const estimate = await this.estimateOf(versionId);
    if (await this.budget.ceilingReached()) {
      throw llmTaskConflict('LLM_CEILING_REACHED', 'LLM spending ceiling is reached');
    }
    const opData = await this.llm.operationData({
      kind: 'draft',
      bookVersionId: versionId,
      limitUsd: limitUsd ?? estimate.suggestedLimitUsd,
      createdById,
      contentKind: KIND,
    });
    let id: string;
    try {
      id = await this.prisma.$transaction(async (tx) => {
        await discardPrevious(tx, versionId, KIND);
        const op = await tx.llmOperation.create({ data: opData, select: { id: true } });
        const row = await tx.contentDraft.create({
          data: {
            bookVersionId: versionId,
            kind: KIND,
            language: estimate.language,
            operationId: op.id,
            data: seoWriteDataJson(emptySeoWriteData()),
          },
        });
        await this.tasks.enqueue(seoCoreWriteTaskInput(row, op.id), tx);
        return row.id;
      }, DRAFT_TX_OPTIONS);
    } catch (error) {
      throw startConflict(error, false, KIND);
    }
    return this.get(id);
  }

  async latest(versionId: string): Promise<SeoCoreWriteStateDto> {
    const row = await this.prisma.contentDraft.findFirst({
      where: { bookVersionId: versionId, kind: KIND, status: { not: 'discarded' } },
      include: { operation: true },
      orderBy: { createdAt: 'desc' },
    });
    return { draft: row ? toDto(row) : null };
  }

  async get(id: string): Promise<SeoCoreWriteDto> {
    const row = await this.prisma.contentDraft.findUnique({
      where: { id },
      include: { operation: true },
    });
    if (!row || row.kind !== KIND) throw new NotFoundException('SEO core run not found');
    return toDto(row);
  }

  /**
   * Отмена хода: строящийся — отмена операции с `discarded` одной транзакцией; готовый или упавший —
   * только `discarded`. Ядро не трогается: записанное ходом остаётся (правка обратима на вкладке).
   */
  async discard(id: string): Promise<SeoCoreWriteDto> {
    const row = await this.prisma.contentDraft.findUnique({ where: { id } });
    if (!row || row.kind !== KIND) throw new NotFoundException('SEO core run not found');
    if (row.status === 'building') {
      await this.tasks.cancelOperation(row.operationId, async (tx) => {
        await tx.contentDraft.updateMany({
          where: { id, status: 'building' },
          data: { status: 'discarded' },
        });
      });
    }
    await this.prisma.contentDraft.updateMany({
      where: { id, status: { not: 'discarded' } },
      data: { status: 'discarded' },
    });
    return this.get(id);
  }

  /**
   * Оценка сверху (`tech.md` §4 «Цена»): расширение по затравке и темам анализа, разметка — пакеты
   * по `SEO_CLASSIFY_BATCH` на затравку, `SEO_EXPAND_MAX` фраз модели и незакреплённые строки ядра;
   * каждый вызов × 2 (повтор по замечанию). DataForSEO (`F09-4`) — отдельно и вне лимита LLM:
   * подсказки по затравкам и замер всего списка во всех регионах, не выше потолка U6; без ключей — 0.
   */
  private async estimateOf(versionId: string) {
    const input = await this.seoCore.buildInput(versionId);
    const [expand, classify] = await Promise.all([
      stageEstimatorFor(this.llm, SEO_CORE_EXPAND_STAGE),
      stageEstimatorFor(this.llm, SEO_CORE_CLASSIFY_STAGE),
    ]);
    const { themes } = await this.handler.expandData(versionId);
    const [unlocked, locked] = await Promise.all([
      this.prisma.seoKeyword.count({
        where: { core: { bookVersionId: versionId }, editorLocked: false },
      }),
      this.prisma.seoKeyword.count({
        where: { core: { bookVersionId: versionId }, editorLocked: true },
      }),
    ]);
    // В разметку идут и запросы GSC, и подсказки DataForSEO, если источник включён (ревью круг 4):
    // без них лимит операции по умолчанию меньше, чем стоит разметка, — ход встал бы на паузу.
    const fromProviders =
      (this.providers.gsc() ? SEO_GSC_PHRASES_MAX : 0) +
      (this.providers.dataForSeo() ? SEO_SUGGEST_MAX : 0);
    const queries = Math.min(
      SEO_CORE_MAX_KEYWORDS,
      input.templates.length + SEO_EXPAND_MAX + fromProviders + unlocked,
    );
    const batches = Math.ceil(queries / SEO_CLASSIFY_BATCH);
    const expandUsd = expand.estimate(
      seoExpandRequest(
        expandInputOf(
          input,
          themes,
          input.templates.map((t) => t.phrase),
        ),
      ),
    );
    const batchUsd = classify.estimate(
      seoClassifyRequest(
        classifyInputOf(
          input,
          Array.from({ length: SEO_CLASSIFY_BATCH }, (_, i) => ({
            n: i + 1,
            phrase: ESTIMATE_PHRASE,
            check: true,
          })),
        ),
      ),
    );
    const usd = expandUsd.add(batchUsd.mul(batches)).mul(PASSES);
    const measured = Math.min(SEO_CORE_MAX_KEYWORDS, queries + locked);
    const providerUsd = this.providers.dataForSeo()
      ? Prisma.Decimal.min(
          SEO_PROVIDER_CEILING_USD,
          dataForSeoBuildReserve(measured, suggestSeeds(input).length, input.language),
        )
      : new Prisma.Decimal(0);
    const suggestedLimitUsd = usd.mul(DRAFT_LIMIT_FACTOR);
    return {
      language: input.language,
      suggestedLimitUsd,
      dto: {
        queries,
        batches,
        stageUsd: moneyUsd(usd),
        providerUsd: moneyUsd(providerUsd),
        suggestedLimitUsd: moneyUsd(suggestedLimitUsd),
      } satisfies SeoCoreWriteEstimateDto,
    };
  }
}

function toDto(row: ContentDraft & { operation: LlmOperation }): SeoCoreWriteDto {
  const data = readSeoWriteData(row.data);
  return {
    id: row.id,
    bookVersionId: row.bookVersionId,
    status: row.status,
    language: row.language,
    failedReason: row.failedReason,
    operation: toOperationDto(row.operation),
    steps: data.steps.map((step) => ({ ...step, note: step.note ?? null })),
    batches: data.batches,
    batchesDone: data.batchesDone,
    costUsd: moneyUsd(new Prisma.Decimal(data.costUsd)),
    providerCostUsd: moneyUsd(new Prisma.Decimal(data.providerCostUsd)),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
