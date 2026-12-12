import { HttpException, Injectable } from '@nestjs/common';
import { ContentDraft, Language, LlmOperation, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { moneyUsd } from '../../llm/dto/llm-money';
import { LlmBudgetService } from '../../llm/llm-budget.service';
import { LlmService } from '../../llm/llm.service';
import { toOperationDto } from '../../llm-worker/llm-operation.mapper';
import { LlmTaskService } from '../../llm-worker/llm-task.service';
import { httpCode, llmTaskConflict } from '../../llm-worker/llm-worker.errors';
import { SeoCoreService } from '../../seo-core/seo-core.service';
import { AutostartLink, assertNoLiveRun } from '../autostart/content-autostart.start';
import { DRAFT_LIMIT_FACTOR } from '../content-draft/content-draft.constants';
import { StepRun } from '../content-draft/step-run';
import {
  SeoCoreWriteDto,
  SeoCoreWriteEstimateDto,
  SeoCoreWriteStateDto,
} from '../dto/seo-core-write-response.dto';
import { stageEstimatorFor } from '../llm-model-checks';
import { STAGE_UNAVAILABLE_CODES } from '../check/independent-call';
import { newVersionInput, seoBuildUsd } from './seo-core-estimate';
import { SEO_CORE_CLASSIFY_STAGE, SEO_CORE_EXPAND_STAGE } from './seo-core-write.constants';
import { emptySeoWriteData, readSeoWriteData, seoWriteDataJson } from './seo-core-write.data';
import { SeoCoreWriteHandler, seoCoreWriteTaskInput } from './seo-core-write.handler';
import { SeoProvidersConfig } from '../../seo-core/providers/seo-providers.config';

const KIND = 'seo_core_write' as const;

/**
 * Ход «Build SEO core» (`F09-3`; `features/F09-seo-core/tech.md` §4): оценка, старт, чтение и отмена.
 * Ручки — как у соседних ходов (`versions/:id/drafts/seo_core_write`, только `admin`; отмена — общая
 * `content-drafts/:id/discard-run`, решение арбитра `F09 | F09-3` Q1). Предложений и перегенераций нет:
 * ход пишет ядро сам, «Continue» — общий `resumeTasks`.
 */
@Injectable()
export class SeoCoreWriteService {
  private readonly run: StepRun<SeoCoreWriteDto>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly budget: LlmBudgetService,
    tasks: LlmTaskService,
    private readonly seoCore: SeoCoreService,
    private readonly handler: SeoCoreWriteHandler,
    private readonly providers: SeoProvidersConfig,
  ) {
    this.run = new StepRun(prisma, tasks, {
      kind: KIND,
      notFound: 'SEO core run not found',
      emptyData: () => seoWriteDataJson(emptySeoWriteData()),
      taskInput: seoCoreWriteTaskInput,
      toDto,
    });
  }

  async estimate(versionId: string): Promise<SeoCoreWriteEstimateDto> {
    return (await this.estimateOf(versionId)).dto;
  }

  /**
   * Ручной старт: прежний готовый или упавший ход отбрасывается; один строящийся ход на версию —
   * частичным уникальным индексом (`DRAFT_IN_PROGRESS`, L-019). Автозапуск (`autostart`, `F09-8`)
   * прежние ходы не отбрасывает; живой ход главнее отказов старта, как у разделов.
   */
  async start(
    versionId: string,
    limitUsd: Prisma.Decimal | undefined,
    createdById: string | null,
    autostart: AutostartLink | null = null,
  ): Promise<SeoCoreWriteDto> {
    if (autostart) await assertNoLiveRun(this.prisma, versionId, KIND);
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
      translationRunId: autostart?.translationRunId ?? null,
      contentKind: KIND,
    });
    return this.run.start(versionId, estimate.language, opData, autostart);
  }

  latest(versionId: string): Promise<SeoCoreWriteStateDto> {
    return this.run.latest(versionId);
  }

  get(id: string): Promise<SeoCoreWriteDto> {
    return this.run.get(id);
  }

  /**
   * Отмена хода: строящийся — отмена операции с `discarded` одной транзакцией; готовый или упавший —
   * только `discarded`. Ядро не трогается: записанное ходом остаётся (правка обратима на вкладке).
   */
  discard(id: string): Promise<SeoCoreWriteDto> {
    return this.run.discard(id);
  }

  /**
   * Верхняя оценка автосборки по языкам запуска перевода (`F09 | F09-8`, Q5): LLM и DataForSEO вместе,
   * версии языка ещё нет. Этап сборки выключен или без цены — `null`: автосборка денег не потратит
   * (её старт откажет), а перевод из-за неё не встаёт.
   */
  async upperUsd(
    sourceVersionId: string,
    languages: readonly Language[],
  ): Promise<Map<Language, Prisma.Decimal> | null> {
    let calls: Awaited<ReturnType<SeoCoreWriteService['estimators']>>;
    try {
      calls = await this.estimators();
    } catch (error) {
      if (error instanceof HttpException && STAGE_UNAVAILABLE_CODES.includes(httpCode(error)))
        return null;
      throw error;
    }
    const source = await this.seoCore.buildInput(sourceVersionId);
    const scope = {
      themes: [],
      unlocked: 0,
      locked: 0,
      hasGsc: this.providers.gsc() !== null,
    };
    return new Map(
      languages.map((language) => {
        const { usd, providerUsd } = seoBuildUsd(calls, newVersionInput(source, language), {
          ...scope,
          hasDataForSeo: this.providers.dataForSeoFor(language) !== null,
        });
        return [language, usd.add(providerUsd)] as const;
      }),
    );
  }

  private async estimators() {
    const [expand, classify] = await Promise.all([
      stageEstimatorFor(this.llm, SEO_CORE_EXPAND_STAGE),
      stageEstimatorFor(this.llm, SEO_CORE_CLASSIFY_STAGE),
    ]);
    return { expand, classify };
  }

  private async estimateOf(versionId: string) {
    const input = await this.seoCore.buildInput(versionId);
    const calls = await this.estimators();
    const { themes } = await this.handler.expandData(versionId);
    const [unlocked, locked, isVolumeRecent] = await Promise.all([
      this.prisma.seoKeyword.count({
        where: { core: { bookVersionId: versionId }, editorLocked: false },
      }),
      this.prisma.seoKeyword.count({
        where: { core: { bookVersionId: versionId }, editorLocked: true },
      }),
      this.seoCore.isVolumeRecent(versionId),
    ]);
    const { queries, batches, usd, providerUsd } = seoBuildUsd(calls, input, {
      themes,
      unlocked,
      locked,
      hasGsc: this.providers.gsc() !== null,
      hasDataForSeo: this.providers.dataForSeoFor(input.language) !== null && !isVolumeRecent,
    });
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
