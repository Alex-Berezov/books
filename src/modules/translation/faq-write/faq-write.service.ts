import { Injectable, NotFoundException } from '@nestjs/common';
import { ContentDraft, LlmOperation, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { moneyUsd } from '../../llm/dto/llm-money';
import { LlmBudgetService } from '../../llm/llm-budget.service';
import { LlmService } from '../../llm/llm.service';
import { toOperationDto } from '../../llm-worker/llm-operation.mapper';
import { LlmTaskService } from '../../llm-worker/llm-task.service';
import { llmTaskConflict } from '../../llm-worker/llm-worker.errors';
import { DRAFT_LIMIT_FACTOR } from '../content-draft/content-draft.constants';
import { StepRun } from '../content-draft/step-run';
import {
  FaqWriteEstimateResponseDto,
  FaqWriteResponseDto,
  FaqWriteStateResponseDto,
} from '../dto/faq-write-response.dto';
import { stageEstimatorFor } from '../llm-model-checks';
import {
  FAQ_CANDIDATES_MAX,
  FAQ_REMARKS,
  FAQ_REVIEW_STAGE,
  FAQ_WRITE_STAGE,
  SEO_FAQ_NO_KEYWORDS,
  SEO_FAQ_NO_SOURCE,
} from './faq-write.constants';
import { emptyFaqWriteData, faqWriteDataJson, readFaqWriteData } from './faq-write.data';
import { FaqWriteHandler, faqWriteTaskInput } from './faq-write.handler';
import { faqReviewRequest, faqWriteRequest } from './faq-write.prompts';
import { hasFaqSource } from './faq-write.source';

const KIND = 'faq_write' as const;

/** Каждый вызов оценки — с повтором по замечанию (`FAQ_REMARKS`). */
const PASSES = FAQ_REMARKS + 1;

/** Токенов ответа автора на пару в запросе проверяющей: вопрос, ответ, опора и цитата. */
const REVIEW_TOKENS_PER_PAIR = 400;

/**
 * Ход «Write FAQ» (`F09-7a`; `features/F09-seo-core/tech.md` §8; решение `F09 | F09-7a` Q4): оценка,
 * старт, чтение и отмена — на общем `StepRun`. Ручки — `versions/:id/drafts/faq_write`, только
 * `admin`; отмена — общая `content-drafts/:id/discard-run`. Пары ход пишет сам, статусом `draft`.
 */
@Injectable()
export class FaqWriteService {
  private readonly run: StepRun<FaqWriteResponseDto>;

  constructor(
    prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly budget: LlmBudgetService,
    tasks: LlmTaskService,
    private readonly handler: FaqWriteHandler,
  ) {
    this.run = new StepRun(prisma, tasks, {
      kind: KIND,
      notFound: 'FAQ run not found',
      emptyData: () => faqWriteDataJson(emptyFaqWriteData()),
      taskInput: faqWriteTaskInput,
      toDto,
    });
  }

  async estimate(versionId: string): Promise<FaqWriteEstimateResponseDto> {
    return (await this.estimateOf(versionId)).dto;
  }

  /**
   * Ручной старт: прежний ход отбрасывается; один строящийся ход на версию (`DRAFT_IN_PROGRESS`,
   * L-019). Пустой `main_faq` или нет ни пересказа, ни анализа — отказ до операции.
   */
  async start(
    versionId: string,
    limitUsd: Prisma.Decimal | undefined,
    createdById: string | null,
  ): Promise<FaqWriteResponseDto> {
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
    return this.run.start(versionId, estimate.language, opData);
  }

  latest(versionId: string): Promise<FaqWriteStateResponseDto> {
    return this.run.latest(versionId);
  }

  get(id: string): Promise<FaqWriteResponseDto> {
    return this.run.get(id);
  }

  /** Отмена хода: строящийся — отмена операции с `discarded`; записанные пары остаются. */
  discard(id: string): Promise<FaqWriteResponseDto> {
    return this.run.discard(id);
  }

  /**
   * Оценка сверху: вызов автора по всей опоре и вызов проверяющей — с опорой целиком и парами
   * `FAQ_CANDIDATES_MAX`, каждый × проходы. Версии нет — 404; пустой `main_faq` — 409
   * `SEO_FAQ_NO_KEYWORDS`; нет ни пересказа, ни анализа — 409 `SEO_FAQ_NO_SOURCE`.
   */
  private async estimateOf(versionId: string) {
    const source = await this.handler.source(versionId);
    if (source === null) throw new NotFoundException('Book version not found');
    if (source.keywords.length === 0) {
      throw llmTaskConflict(SEO_FAQ_NO_KEYWORDS, 'The main_faq section of the SEO core is empty');
    }
    if (!hasFaqSource(source)) {
      throw llmTaskConflict(SEO_FAQ_NO_SOURCE, 'The version has neither a summary nor an analysis');
    }
    const [write, review] = await Promise.all([
      stageEstimatorFor(this.llm, FAQ_WRITE_STAGE),
      stageEstimatorFor(this.llm, FAQ_REVIEW_STAGE),
    ]);
    const allSources = [
      ...source.chapters.map((c) => ({ id: `chapter ${c.number}`, text: c.text })),
      ...source.analysis.map((b) => ({ id: `block ${b.id}`, text: b.text })),
    ];
    const usd = write
      .estimate(faqWriteRequest(source))
      .add(
        review.estimate(
          faqReviewRequest(source, [], allSources),
          FAQ_CANDIDATES_MAX * REVIEW_TOKENS_PER_PAIR,
        ),
      )
      .mul(PASSES);
    const suggestedLimitUsd = usd.mul(DRAFT_LIMIT_FACTOR);
    return {
      language: source.language,
      suggestedLimitUsd,
      dto: {
        keywords: source.keywords.length,
        summaryChapters: source.chapters.length,
        analysisBlocks: source.analysis.length,
        calls: 2,
        stageUsd: moneyUsd(usd),
        suggestedLimitUsd: moneyUsd(suggestedLimitUsd),
      } satisfies FaqWriteEstimateResponseDto,
    };
  }
}

function toDto(row: ContentDraft & { operation: LlmOperation }): FaqWriteResponseDto {
  const data = readFaqWriteData(row.data);
  return {
    id: row.id,
    bookVersionId: row.bookVersionId,
    status: row.status,
    language: row.language,
    failedReason: row.failedReason,
    operation: toOperationDto(row.operation),
    steps: data.steps,
    written: data.written,
    dropped: data.dropped,
    costUsd: moneyUsd(new Prisma.Decimal(data.costUsd)),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
