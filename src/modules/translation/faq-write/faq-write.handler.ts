import { Injectable } from '@nestjs/common';
import { ContentDraft, LlmTask } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { LlmService } from '../../llm/llm.service';
import { EnqueueTaskInput, LlmTaskService } from '../../llm-worker/llm-task.service';
import { LlmTaskContext, LlmTaskHandler, LlmTaskStepResult } from '../../llm-worker/llm-task.types';
import { BOOK_FAQ_TX_OPTIONS, lockBookFaq } from '../../book-faq/book-faq.lock';
import { writeLlmDrafts } from '../../book-faq/book-faq.write';
import { SeoUsageService } from '../../seo-core/seo-usage.service';
import { ownsStepRun } from '../content-draft/step-run';
import { draftRowOf, runTaskInput } from '../draft-quality/run-regen';
import {
  failRun,
  finishRun,
  nextStep,
  persistStepData,
  stepGone,
} from '../draft-quality/run-steps';
import { callShaped } from '../llm-shaped-call';
import { pauseOnFailure } from '../pause-by-failure';
import { applyReview, checkWritten, reviewSources } from './faq-write.checks';
import {
  FAQ_REMARKS,
  FAQ_REVIEW_STAGE,
  FAQ_WRITE_STAGE,
  FAQ_WRITE_TASK_KIND,
  SEO_FAQ_INVALID_RESPONSE,
  SEO_FAQ_NO_KEYWORDS,
  SEO_FAQ_NO_SOURCE,
  SEO_FAQ_STEP_UNKNOWN,
} from './faq-write.constants';
import {
  addFaqCost,
  FAQ_LIMIT_FULL_NOTE,
  FAQ_NONE_PASSED_NOTE,
  FAQ_STEPS,
  faqSaveAhead,
  faqStepName,
  faqWriteDataJson,
  readFaqWriteData,
  type FaqDrop,
  type FaqStepName,
  type FaqWriteData,
  withFaqStepDone,
} from './faq-write.data';
import {
  FAQ_REVIEW_SHAPE,
  FAQ_WRITE_SHAPE,
  faqReviewErrors,
  faqReviewRequest,
  faqWriteRequest,
  type FaqReviewItem,
  type FaqWriteItem,
} from './faq-write.prompts';
import { hasFaqSource, readFaqSource, type FaqSource } from './faq-write.source';

const KIND = 'faq_write' as const;

/** Задача хода «Write FAQ»: перегенераций у хода нет — `index` не бывает. */
export const faqWriteTaskInput = (
  row: Pick<ContentDraft, 'id' | 'bookVersionId' | 'language'>,
  operationId: string,
): EnqueueTaskInput => runTaskInput(FAQ_WRITE_TASK_KIND, row, operationId, null);

/**
 * Шаги хода «Write FAQ» (`F09-7a`, `features/F09-seo-core/tech.md` §8; решение `F09 | F09-7a`):
 * `write` — пары модели по запросам `main_faq` с опорой, проверки кода; `review` — проверяющая
 * снимает пары, в которых сомневается (Q6); `save` — одной транзакцией под строкой хода и замком
 * пар версии общий помощник `writeLlmDrafts` (`book-faq.write.ts`) удаляет пары `llm` + `draft` (Q2)
 * и дописывает новые `draft` под общий предел 12 (Q9). Ни одна пара не прошла — тот же `save`:
 * прежние `llm` + `draft` сняты (повторный ход заменяет черновики модели, Q2), ход `ready`
 * с пометкой `none_passed` в данных; пары `read` и ручные не трогаются.
 */
@Injectable()
export class FaqWriteHandler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly tasks: LlmTaskService,
    private readonly seoUsage: SeoUsageService,
  ) {}

  readonly handler: LlmTaskHandler = {
    run: (task, ctx) => this.run(task, ctx),
    onFailed: (task, reason) => pauseOnFailure(this.tasks, task, reason),
  };

  /** Опора версии (Q7); версии нет — `null`. */
  source(versionId: string): Promise<FaqSource | null> {
    return readFaqSource(this.prisma, versionId);
  }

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
    const data = readFaqWriteData(row.data);
    if (data.step === FAQ_STEPS.length + 1) {
      // Запись пройдена, ход не закрыт (попытка умерла после записи): покрытие `main_faq` — заново,
      // пересчёт повторяемый (F09-7b круг 8).
      await this.noteFaqUsage(row.bookVersionId);
      return finishRun(this.tasks, row);
    }
    const name = faqStepName(data.step);
    if (name === null) return failRun(this.tasks, row, SEO_FAQ_STEP_UNKNOWN);
    switch (name) {
      case 'write':
        return this.write(row, data, ctx);
      case 'review':
        return this.review(row, data, ctx);
      case 'save':
        return this.save(row, data);
    }
  }

  /** Шаг 1: пары автора и проверки кода; оплаченное — в данных до следующего шага. */
  private async write(
    row: ContentDraft,
    data: FaqWriteData,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    const source = await this.source(row.bookVersionId);
    if (source === null) return stepGone(this.tasks, row.operationId);
    // Страховка от гонки оценки и старта: раздел или опора опустели после старта.
    if (source.keywords.length === 0) return failRun(this.tasks, row, SEO_FAQ_NO_KEYWORDS);
    if (!hasFaqSource(source)) return failRun(this.tasks, row, SEO_FAQ_NO_SOURCE);
    const answer = await callShaped(
      this.llm,
      row.operationId,
      FAQ_WRITE_STAGE,
      faqWriteRequest(source),
      FAQ_WRITE_SHAPE,
      ctx,
      { remarks: FAQ_REMARKS },
    );
    const costUsd = addFaqCost(data, answer.costUsd);
    if (!answer.ok) return this.fail(row, data, 'write', costUsd);
    const checked = checkWritten((answer.value as { items: FaqWriteItem[] }).items, source);
    return this.next(
      row,
      withFaqStepDone(data, 'write', 'done', {
        costUsd,
        candidates: checked.candidates,
        dropped: checked.dropped,
      }),
    );
  }

  /** Шаг 2: проверяющая; ни одной пары — шаг пропущен без вызова модели. */
  private async review(
    row: ContentDraft,
    data: FaqWriteData,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    if (data.candidates.length === 0) {
      return this.next(row, withFaqStepDone(data, 'review', 'skipped', {}, FAQ_NONE_PASSED_NOTE));
    }
    const source = await this.source(row.bookVersionId);
    if (source === null) return stepGone(this.tasks, row.operationId);
    const answer = await callShaped(
      this.llm,
      row.operationId,
      FAQ_REVIEW_STAGE,
      faqReviewRequest(source, data.candidates, reviewSources(data.candidates, source)),
      FAQ_REVIEW_SHAPE,
      ctx,
      { remarks: FAQ_REMARKS, extraErrors: faqReviewErrors(data.candidates.length) },
    );
    const costUsd = addFaqCost(data, answer.costUsd);
    if (!answer.ok) return this.fail(row, data, 'review', costUsd);
    const reviewed = applyReview(
      data.candidates,
      (answer.value as { items: FaqReviewItem[] }).items,
    );
    return this.next(
      row,
      withFaqStepDone(data, 'review', 'done', {
        costUsd,
        candidates: reviewed.candidates,
        dropped: [...data.dropped, ...reviewed.dropped],
      }),
    );
  }

  /**
   * Шаг 3: запись пар (Q2, Q8, Q9) — одной транзакцией, пока ход строится этой операцией (строка хода
   * под замком); отметка шага — в той же транзакции. Ни одной пары — путь тот же: `writeLlmDrafts`
   * с пустым списком снимает прежние `llm` + `draft` (Q2), пометка — `none_passed`.
   * Границы транзакции — как у ручных правок пар (`BOOK_FAQ_TX_OPTIONS`, L-020): ожидание замка
   * пар за правкой редактора не роняет шаг P2028.
   */
  private async save(row: ContentDraft, data: FaqWriteData): Promise<LlmTaskStepResult> {
    const { candidates } = data;
    const written = await this.prisma.$transaction(async (tx) => {
      if (!(await ownsStepRun(tx, row))) return null;
      // Та же очередь, что у ручных правок пар (`book-faq`): предел 12 и позиции — не по устаревшему снимку.
      await lockBookFaq(tx, row.bookVersionId);
      // Запись уже сделана другой попыткой этой задачи (аренда истекла): после неё редактор вправе
      // править черновики (решение `F09 | F09-7b круг 4`), второй `writeLlmDrafts` стёр бы правку.
      // Шаг читается под замком строки хода (`ownsStepRun`, FOR UPDATE), а не из снимка до транзакции.
      const fresh = await tx.contentDraft.findUnique({
        where: { id: row.id },
        select: { data: true },
      });
      if (!faqSaveAhead(fresh?.data)) return 'passed' as const;
      const result = await writeLlmDrafts(
        tx,
        row.bookVersionId,
        candidates.map((c) => ({
          question: c.question,
          answer: c.answer,
          isSpoiler: c.isSpoiler,
          keywordIds: c.keywordIds,
        })),
      );
      const rejected: FaqDrop[] = result.rejected.flatMap((r) => {
        const candidate = candidates[r.index];
        return candidate ? [{ question: candidate.question, reason: r.reason }] : [];
      });
      // Ничего не записано: предел занят — `limit_full`, иначе (ключи ушли из `main_faq`) — `none_passed`;
      // прежние `llm` + `draft` при этом уже сняты (Q2).
      const note =
        result.written > 0
          ? null
          : rejected.some((r) => r.reason === 'LIMIT_FULL')
            ? FAQ_LIMIT_FULL_NOTE
            : FAQ_NONE_PASSED_NOTE;
      await persistStepData(
        tx,
        row,
        faqWriteDataJson(
          withFaqStepDone(
            data,
            'save',
            'done',
            { written: result.written, dropped: [...data.dropped, ...rejected] },
            note,
          ),
        ),
      );
      return result.written;
    }, BOOK_FAQ_TX_OPTIONS);
    if (written === null) return stepGone(this.tasks, row.operationId);
    // Покрытие раздела `main_faq` (решение `F09 | F09-7a` Q10): сбой учёта пары не отменяет. И при
    // 'passed': первая попытка могла умереть после записи, не пересчитав покрытие (пересчёт повторяемый).
    await this.noteFaqUsage(row.bookVersionId);
    return finishRun(this.tasks, row);
  }

  /**
   * Пересчёт `main_faq` до конца и мимо очереди, без предела ручек (`markFaqUsageQuietly`): ход
   * закрывается только после него, иначе умерший процесс отметку не повторит (решение
   * `T199 | LEGACY-511 круг 1`).
   */
  private noteFaqUsage(versionId: string): Promise<void> {
    return this.seoUsage.quietly(`main_faq of version ${versionId}`, () =>
      this.seoUsage.refresh(versionId, 'main_faq'),
    );
  }

  /** Ответ не по форме после повтора: оплаченное записано, ход падает, пары версии не трогаются. */
  private async fail(
    row: ContentDraft,
    data: FaqWriteData,
    name: FaqStepName,
    costUsd: string,
  ): Promise<LlmTaskStepResult> {
    const failed = withFaqStepDone(data, name, 'failed', { costUsd }, SEO_FAQ_INVALID_RESPONSE);
    if (!(await persistStepData(this.prisma, row, faqWriteDataJson(failed)))) {
      return stepGone(this.tasks, row.operationId);
    }
    return failRun(this.tasks, row, SEO_FAQ_INVALID_RESPONSE);
  }

  /** Шаг записан — следующий шаг следующей задачей; строка ушла — операция закрывается. */
  private next(row: ContentDraft, data: FaqWriteData): Promise<LlmTaskStepResult> {
    return nextStep(this.prisma, this.tasks, row, faqWriteDataJson(data));
  }
}
