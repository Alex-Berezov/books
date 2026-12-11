import { Injectable } from '@nestjs/common';
import { ContentDraft, LlmTask } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { htmlToParagraphs } from '../content-draft/content-draft.text';
import { LlmService } from '../../llm/llm.service';
import { EnqueueTaskInput, LlmTaskService } from '../../llm-worker/llm-task.service';
import { LlmTaskContext, LlmTaskHandler, LlmTaskStepResult } from '../../llm-worker/llm-task.types';
import { keywordsForTarget } from '../../seo-core/prompt-keywords';
import { draftRowOf, runTaskInput } from '../draft-quality/run-regen';
import { failRun, finishRun, nextStep, stepGone } from '../draft-quality/run-steps';
import { callShaped } from '../llm-shaped-call';
import { pauseOnFailure } from '../pause-by-failure';
import {
  SEO_META_INVALID_RESPONSE,
  SEO_META_NO_KEYWORDS,
  SEO_META_REMARKS,
  SEO_META_STEP_UNKNOWN,
  SEO_META_SUMMARY_MAX,
  SEO_META_WRITE_STAGE,
  SEO_META_WRITE_TASK_KIND,
} from './seo-meta-write.constants';
import {
  addMetaCost,
  readSeoMetaData,
  SEO_META_NO_KEYWORDS_NOTE,
  SEO_META_NO_SOURCE_NOTE,
  SEO_META_STEPS,
  seoMetaDataJson,
  seoMetaStepName,
  type SeoMetaData,
  type SeoMetaStepName,
  withMetaStepDone,
} from './seo-meta-write.data';
import {
  SEO_DESCRIPTION_SHAPE,
  SEO_META_SHAPE,
  seoDescriptionErrors,
  seoDescriptionRequest,
  clipMetaDescription,
  clipSeoDescription,
  hasDescriptionSource,
  seoMetaErrors,
  seoMetaRequest,
  unsupportedNumberErrors,
  type SeoMetaInput,
} from './seo-meta-write.prompts';

const KIND = 'seo_meta_write' as const;

/** Раздел ядра шага: мета — `main_meta`, описание — `main_description` (`tech.md` §7). */
export const SEO_META_STEP_TARGET = {
  meta: 'main_meta',
  description: 'main_description',
} as const satisfies Record<SeoMetaStepName, string>;

/** Задача хода «Generate meta from core»: перегенераций у хода нет — `index` не бывает. */
export const seoMetaWriteTaskInput = (
  row: Pick<ContentDraft, 'id' | 'bookVersionId' | 'language'>,
  operationId: string,
): EnqueueTaskInput => runTaskInput(SEO_META_WRITE_TASK_KIND, row, operationId, null);

/** Опора без ключей (решение `F09 | F09-6` Q4): название, автор, описание и пересказ версии. */
export type SeoMetaBook = Omit<SeoMetaInput, 'keys'>;

/**
 * Шаги хода «Generate meta from core» (`F09-6`, `features/F09-seo-core/tech.md` §7): мета главной
 * по ключам `main_meta`, затем описание версии по ключам `main_description`. Пустой раздел — шаг
 * пропущен с пометкой `no_keywords`, модель не зовётся (Q9); ответ не по форме после замечаний —
 * шаг `failed`, ход идёт дальше; ни одного готового шага — ход падает (Q12). Ход в версию ничего не пишет: предложение
 * лежит в данных хода, редактор принимает его в форму версии и сохраняет сам (решение `F09 | F09-6`
 * Q2) — готовое описание без нажатия редактора не перезаписывается.
 */
@Injectable()
export class SeoMetaWriteHandler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly tasks: LlmTaskService,
  ) {}

  readonly handler: LlmTaskHandler = {
    run: (task, ctx) => this.run(task, ctx),
    onFailed: (task, reason) => pauseOnFailure(this.tasks, task, reason),
  };

  private async run(task: LlmTask, ctx: LlmTaskContext): Promise<LlmTaskStepResult> {
    const row = await draftRowOf(this.prisma, task);
    if (
      !row ||
      row.kind !== KIND ||
      row.status !== 'building' ||
      row.operationId !== task.operationId
    ) {
      return stepGone(this.tasks, task.operationId);
    }
    const data = readSeoMetaData(row.data);
    if (data.step === SEO_META_STEPS.length + 1) {
      // Ни одного готового шага — предлагать нечего: ход падает (решение `F09 | F09-6` Q12). Оба
      // шага пропущены (ключи ушли из разделов после старта) — честная причина, а не ошибка модели.
      if (data.steps.some((s) => s.status === 'done')) return finishRun(this.tasks, row);
      const allSkipped = data.steps.every((s) => s.status === 'skipped');
      return failRun(
        this.tasks,
        row,
        allSkipped ? SEO_META_NO_KEYWORDS : SEO_META_INVALID_RESPONSE,
      );
    }
    const name = seoMetaStepName(data.step);
    if (name === null) return failRun(this.tasks, row, SEO_META_STEP_UNKNOWN);
    const keys = await keywordsForTarget(
      this.prisma,
      row.bookVersionId,
      SEO_META_STEP_TARGET[name],
    );
    if (keys === null) {
      return this.save(row, withMetaStepDone(data, name, 'skipped', {}, SEO_META_NO_KEYWORDS_NOTE));
    }
    const book = await this.book(row.bookVersionId);
    if (book === null) return stepGone(this.tasks, row.operationId);
    // Описанию «о чём книга» по одним названию и автору опереться не на что: модель писала бы по
    // памяти (решение `F09 | F09-6` Q13). Мете на одно-два предложения их хватает (Q4).
    if (name === 'description' && !hasDescriptionSource(book)) {
      return this.save(row, withMetaStepDone(data, name, 'skipped', {}, SEO_META_NO_SOURCE_NOTE));
    }
    return name === 'meta'
      ? this.meta(row, data, { ...book, keys }, ctx)
      : this.description(row, data, { ...book, keys }, ctx);
  }

  private async meta(
    row: ContentDraft,
    data: SeoMetaData,
    input: SeoMetaInput,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    const answer = await callShaped(
      this.llm,
      row.operationId,
      SEO_META_WRITE_STAGE,
      seoMetaRequest(input),
      SEO_META_SHAPE,
      ctx,
      {
        remarks: SEO_META_REMARKS,
        extraErrors: (v, last) => {
          const { title, description } = v as { title: string; description: string };
          return [
            ...seoMetaErrors(v, last),
            ...unsupportedNumberErrors(input, [title, clipMetaDescription(description)]),
          ];
        },
      },
    );
    const costUsd = addMetaCost(data, answer.costUsd);
    if (!answer.ok) return this.fail(row, data, 'meta', costUsd);
    const value = answer.value as { title: string; description: string };
    return this.save(
      row,
      withMetaStepDone(data, 'meta', 'done', {
        costUsd,
        proposal: {
          ...data.proposal,
          metaTitle: value.title.trim(),
          // Длиннее предела только после последнего замечания — обрезка кодом (Q14).
          metaDescription: clipMetaDescription(value.description),
        },
      }),
    );
  }

  private async description(
    row: ContentDraft,
    data: SeoMetaData,
    input: SeoMetaInput,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    const answer = await callShaped(
      this.llm,
      row.operationId,
      SEO_META_WRITE_STAGE,
      seoDescriptionRequest(input),
      SEO_DESCRIPTION_SHAPE,
      ctx,
      {
        remarks: SEO_META_REMARKS,
        extraErrors: (v, last) => {
          const { description } = v as { description: string };
          const kept = clipSeoDescription(description) ?? description;
          return [...seoDescriptionErrors(v, last), ...unsupportedNumberErrors(input, [kept])];
        },
      },
    );
    const costUsd = addMetaCost(data, answer.costUsd);
    if (!answer.ok) return this.fail(row, data, 'description', costUsd);
    const value = answer.value as { description: string };
    return this.save(
      row,
      withMetaStepDone(data, 'description', 'done', {
        costUsd,
        // Длиннее предела только последний ответ — обрезка по абзацам или предложению (Q17).
        proposal: {
          ...data.proposal,
          description: clipSeoDescription(value.description) ?? value.description.trim(),
        },
      }),
    );
  }

  /** Опора версии (Q4); версии нет — `null`. Пересказ — краткий, затем полный, до предела. */
  async book(versionId: string): Promise<SeoMetaBook | null> {
    const version = await this.prisma.bookVersion.findUnique({
      where: { id: versionId },
      select: { language: true, title: true, author: true, description: true },
    });
    if (!version) return null;
    const summary = await this.prisma.bookSummary.findUnique({
      where: { bookVersionId: versionId },
      select: { brief: true, summary: true },
    });
    const summaryText = [summary?.brief ?? '', summary?.summary ?? '']
      .map((html) => htmlToParagraphs(html ?? '').trim())
      .filter((t) => t !== '')
      .join('\n\n')
      .slice(0, SEO_META_SUMMARY_MAX);
    return {
      language: version.language,
      title: version.title,
      author: version.author,
      description: htmlToParagraphs(version.description ?? '').trim(),
      summary: summaryText,
    };
  }

  /**
   * Ответ не по форме, длине или с числом вне опоры после повторов: шаг `failed`, оплаченное записано, ход идёт
   * к следующему шагу — шаги независимы (решение `F09 | F09-6` Q12). Поле шага остаётся `null`.
   */
  private fail(
    row: ContentDraft,
    data: SeoMetaData,
    name: SeoMetaStepName,
    costUsd: string,
  ): Promise<LlmTaskStepResult> {
    return this.save(
      row,
      withMetaStepDone(data, name, 'failed', { costUsd }, SEO_META_INVALID_RESPONSE),
    );
  }

  /** Шаг записан — следующий шаг следующей задачей; строка ушла — операция закрывается. */
  private save(row: ContentDraft, data: SeoMetaData): Promise<LlmTaskStepResult> {
    return nextStep(this.prisma, this.tasks, row, seoMetaDataJson(data));
  }
}
