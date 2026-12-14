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
import { DRAFT_LIMIT_FACTOR } from '../content-draft/content-draft.constants';
import { StepRun } from '../content-draft/step-run';
import {
  SeoMetaWriteResponseDto,
  SeoMetaWriteEstimateResponseDto,
  SeoMetaWriteStateResponseDto,
} from '../dto/seo-meta-write-response.dto';
import { stageEstimatorFor } from '../llm-model-checks';
import {
  SEO_DESCRIPTION_MAX,
  SEO_META_NO_KEYWORDS,
  SEO_META_NOTHING_TO_WRITE,
  SEO_META_REMARKS,
  SEO_META_WRITE_STAGE,
} from './seo-meta-write.constants';
import {
  emptySeoMetaData,
  metaOnlySeoMetaData,
  readSeoMetaData,
  seoMetaDataJson,
} from './seo-meta-write.data';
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
  private readonly run: StepRun<SeoMetaWriteResponseDto>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly budget: LlmBudgetService,
    tasks: LlmTaskService,
    private readonly handler: SeoMetaWriteHandler,
  ) {
    this.run = new StepRun(prisma, tasks, {
      kind: KIND,
      notFound: 'Meta run not found',
      emptyData: () => seoMetaDataJson(emptySeoMetaData()),
      taskInput: seoMetaWriteTaskInput,
      toDto,
    });
  }

  /** `metaOnly` — только шаг меты по сохранённому описанию (решение `F09 | F09-9 п.7b` 5а). */
  async estimate(versionId: string, metaOnly = false): Promise<SeoMetaWriteEstimateResponseDto> {
    return (await this.estimateOf(versionId, metaOnly)).dto;
  }

  /**
   * Ручной старт: прежний ход отбрасывается; один строящийся ход на версию — частичным
   * уникальным индексом (`DRAFT_IN_PROGRESS`, L-019). Оба раздела пусты — отказ до операции.
   */
  async start(
    versionId: string,
    limitUsd: Prisma.Decimal | undefined,
    createdById: string | null,
    metaOnly = false,
  ): Promise<SeoMetaWriteResponseDto> {
    this.llm.assertEnabled();
    const estimate = await this.estimateOf(versionId, metaOnly);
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
    const data = metaOnly ? seoMetaDataJson(metaOnlySeoMetaData()) : undefined;
    return this.run.start(versionId, estimate.language, opData, null, data);
  }

  latest(versionId: string): Promise<SeoMetaWriteStateResponseDto> {
    return this.run.latest(versionId);
  }

  get(id: string): Promise<SeoMetaWriteResponseDto> {
    return this.run.get(id);
  }

  /** Отмена хода: строящийся — отмена операции с `discarded`; иначе только `discarded`. */
  discard(id: string): Promise<SeoMetaWriteResponseDto> {
    return this.run.discard(id);
  }

  /**
   * Оценка сверху: вызов на каждый непустой раздел (`main_meta`, `main_description`) × проходы.
   * Версии нет — 404; оба раздела пусты — 409 `SEO_META_NO_KEYWORDS`; вызывать нечего (`main_meta`
   * пуст, у описания нет опоры) — 409 `SEO_META_NOTHING_TO_WRITE` (Q16), тоже до операции.
   * Ход «только мета» (`metaOnly`): описание не пишется; `main_meta` пуст — 409 `SEO_META_NO_KEYWORDS`.
   */
  private async estimateOf(versionId: string, metaOnly: boolean) {
    const book = await this.handler.book(versionId);
    if (book === null) throw new NotFoundException('Book version not found');
    const [meta, description] = await Promise.all([
      keywordsForTarget(this.prisma, versionId, SEO_META_STEP_TARGET.meta),
      keywordsForTarget(this.prisma, versionId, SEO_META_STEP_TARGET.description),
    ]);
    if (metaOnly && meta === null) {
      throw llmTaskConflict(SEO_META_NO_KEYWORDS, 'The main_meta section of the SEO core is empty');
    }
    if (meta === null && description === null) {
      throw llmTaskConflict(
        SEO_META_NO_KEYWORDS,
        'The main_meta and main_description sections of the SEO core are empty',
      );
    }
    const stage = await stageEstimatorFor(this.llm, SEO_META_WRITE_STAGE);
    let usd = new Prisma.Decimal(0);
    // Описание без опоры обработчик пропускает без вызова модели (Q13) — в оценку оно не идёт.
    const writesDescription = !metaOnly && description !== null && hasDescriptionSource(book);
    if (meta !== null) {
      // Мета идёт после описания и пишется по нему (решение `F09 | F09-9 п.7b`): оценка сверху (Q16)
      // берёт описание предельной длины, а не сохранённое — иначе лимит меньше настоящей цены.
      const metaInput = writesDescription
        ? { ...book, description: 'x'.repeat(SEO_DESCRIPTION_MAX) }
        : book;
      usd = usd.add(stage.estimate(seoMetaRequest({ ...metaInput, keys: meta })));
    }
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
