import { Injectable, NotFoundException } from '@nestjs/common';
import { ContentDraft, LlmOperation, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { moneyUsd } from '../../llm/dto/llm-money';
import { LlmBudgetService } from '../../llm/llm-budget.service';
import { LlmService } from '../../llm/llm.service';
import { toOperationDto } from '../../llm-worker/llm-operation.mapper';
import { LlmTaskService } from '../../llm-worker/llm-task.service';
import { llmTaskConflict } from '../../llm-worker/llm-worker.errors';
import { keywordsForTarget } from '../../seo-core/prompt-keywords';
import { DRAFT_LIMIT_FACTOR, DRAFT_TX_OPTIONS } from '../content-draft/content-draft.constants';
import { startConflict } from '../content-draft/start-conflict';
import { discardPrevious } from '../draft-quality/run-regen';
import {
  SeoMetaWriteResponseDto,
  SeoMetaWriteEstimateResponseDto,
  SeoMetaWriteStateResponseDto,
} from '../dto/seo-meta-write-response.dto';
import { stageEstimatorFor } from '../llm-model-checks';
import {
  SEO_META_NO_KEYWORDS,
  SEO_META_NOTHING_TO_WRITE,
  SEO_META_REMARKS,
  SEO_META_WRITE_STAGE,
} from './seo-meta-write.constants';
import { emptySeoMetaData, readSeoMetaData, seoMetaDataJson } from './seo-meta-write.data';
import {
  SEO_META_STEP_TARGET,
  SeoMetaWriteHandler,
  seoMetaWriteTaskInput,
} from './seo-meta-write.handler';
import {
  hasDescriptionSource,
  seoDescriptionRequest,
  seoMetaRequest,
} from './seo-meta-write.prompts';

const KIND = 'seo_meta_write' as const;

/** Каждый вызов оценки — с повторами по замечанию (`SEO_META_REMARKS`). */
const PASSES = SEO_META_REMARKS + 1;

/**
 * Ход «Generate meta from core» (`F09-6`; `features/F09-seo-core/tech.md` §7; решение `F09 | F09-6`
 * Q3): оценка, старт, чтение и отмена. Ручки — как у сборки ядра (`versions/:id/drafts/seo_meta_write`,
 * только `admin`; отмена — общая `content-drafts/:id/discard-run`). Предложение лежит в данных хода:
 * принять его — форма версии на вкладке Overview (Q2).
 */
@Injectable()
export class SeoMetaWriteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly budget: LlmBudgetService,
    private readonly tasks: LlmTaskService,
    private readonly handler: SeoMetaWriteHandler,
  ) {}

  async estimate(versionId: string): Promise<SeoMetaWriteEstimateResponseDto> {
    return (await this.estimateOf(versionId)).dto;
  }

  /**
   * Ручной старт: прежний ход отбрасывается; один строящийся ход на версию — частичным
   * уникальным индексом (`DRAFT_IN_PROGRESS`, L-019). Оба раздела пусты — отказ до операции.
   */
  async start(
    versionId: string,
    limitUsd: Prisma.Decimal | undefined,
    createdById: string | null,
  ): Promise<SeoMetaWriteResponseDto> {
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
            data: seoMetaDataJson(emptySeoMetaData()),
          },
        });
        await this.tasks.enqueue(seoMetaWriteTaskInput(row, op.id), tx);
        return row.id;
      }, DRAFT_TX_OPTIONS);
    } catch (error) {
      throw startConflict(error, false, KIND);
    }
    return this.get(id);
  }

  async latest(versionId: string): Promise<SeoMetaWriteStateResponseDto> {
    const row = await this.prisma.contentDraft.findFirst({
      where: { bookVersionId: versionId, kind: KIND, status: { not: 'discarded' } },
      include: { operation: true },
      orderBy: { createdAt: 'desc' },
    });
    return { draft: row ? toDto(row) : null };
  }

  async get(id: string): Promise<SeoMetaWriteResponseDto> {
    const row = await this.prisma.contentDraft.findUnique({
      where: { id },
      include: { operation: true },
    });
    if (!row || row.kind !== KIND) throw new NotFoundException('Meta run not found');
    return toDto(row);
  }

  /** Отмена хода: строящийся — отмена операции с `discarded`; иначе только `discarded`. */
  async discard(id: string): Promise<SeoMetaWriteResponseDto> {
    const row = await this.prisma.contentDraft.findUnique({ where: { id } });
    if (!row || row.kind !== KIND) throw new NotFoundException('Meta run not found');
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
   * Оценка сверху: вызов на каждый непустой раздел (`main_meta`, `main_description`) × проходы.
   * Версии нет — 404; оба раздела пусты — 409 `SEO_META_NO_KEYWORDS`; вызывать нечего (`main_meta`
   * пуст, у описания нет опоры) — 409 `SEO_META_NOTHING_TO_WRITE` (Q16), тоже до операции.
   */
  private async estimateOf(versionId: string) {
    const book = await this.handler.book(versionId);
    if (book === null) throw new NotFoundException('Book version not found');
    const [meta, description] = await Promise.all([
      keywordsForTarget(this.prisma, versionId, SEO_META_STEP_TARGET.meta),
      keywordsForTarget(this.prisma, versionId, SEO_META_STEP_TARGET.description),
    ]);
    if (meta === null && description === null) {
      throw llmTaskConflict(
        SEO_META_NO_KEYWORDS,
        'The main_meta and main_description sections of the SEO core are empty',
      );
    }
    const stage = await stageEstimatorFor(this.llm, SEO_META_WRITE_STAGE);
    let usd = new Prisma.Decimal(0);
    if (meta !== null) usd = usd.add(stage.estimate(seoMetaRequest({ ...book, keys: meta })));
    // Описание без опоры обработчик пропускает без вызова модели (Q13) — в оценку оно не идёт.
    const writesDescription = description !== null && hasDescriptionSource(book);
    if (writesDescription) {
      usd = usd.add(stage.estimate(seoDescriptionRequest({ ...book, keys: description })));
    }
    if (meta === null && !writesDescription) {
      throw llmTaskConflict(
        SEO_META_NOTHING_TO_WRITE,
        'The main_meta section is empty and the version has no description or summary to write the description from',
      );
    }
    usd = usd.mul(PASSES);
    const suggestedLimitUsd = usd.mul(DRAFT_LIMIT_FACTOR);
    const count = (k: typeof meta) => (k === null ? 0 : k.primary.length + k.secondary.length);
    return {
      language: book.language,
      suggestedLimitUsd,
      dto: {
        metaKeywords: count(meta),
        // Ключи описания уходят модели, только если у описания есть опора (Q13).
        descriptionKeywords: writesDescription ? count(description) : 0,
        calls: (meta === null ? 0 : 1) + (writesDescription ? 1 : 0),
        stageUsd: moneyUsd(usd),
        suggestedLimitUsd: moneyUsd(suggestedLimitUsd),
      } satisfies SeoMetaWriteEstimateResponseDto,
    };
  }
}

function toDto(row: ContentDraft & { operation: LlmOperation }): SeoMetaWriteResponseDto {
  const data = readSeoMetaData(row.data);
  return {
    id: row.id,
    bookVersionId: row.bookVersionId,
    status: row.status,
    language: row.language,
    failedReason: row.failedReason,
    operation: toOperationDto(row.operation),
    steps: data.steps,
    proposal: data.proposal,
    costUsd: moneyUsd(new Prisma.Decimal(data.costUsd)),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
