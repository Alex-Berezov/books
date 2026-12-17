import { NotFoundException } from '@nestjs/common';
import { ContentDraft, Language, LlmOperation, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import type { EnqueueTaskInput, LlmTaskService } from '../../llm-worker/llm-task.service';
import { AutostartLink, assertNoLiveRun } from '../autostart/content-autostart.start';
import { discardPrevious, RunKind } from '../draft-quality/run-regen';
import { DRAFT_TX_OPTIONS } from './content-draft.constants';
import { startConflict } from './start-conflict';

export type StepRunRow = ContentDraft & { operation: LlmOperation };

/**
 * Условие «ход строится этой операцией» в сыром SQL — одно на проверку владения (`ownsStepRun`)
 * и сырые записи данных хода (`persistSeoRun`, `addSeoRunProviderCost`). `finishRun`
 * и `persistStepData` (`draft-quality/run-steps.ts`) держат его формой `where` (равносильно:
 * `ContentDraft.operationId` обязателен).
 */
export const ownedStepRunSql = (row: Pick<ContentDraft, 'id' | 'operationId'>): Prisma.Sql =>
  Prisma.sql`"id" = ${row.id} AND "status" = 'building' AND "operationId" = ${row.operationId}`;

/**
 * Ход ещё строится этой операцией — строка хода под замком транзакции записи хода (`SELECT … FOR
 * UPDATE`): отмена ждёт конца записи или опережает её, и тогда ход ничего не пишет. Одна проверка
 * на шаговые ходы, которые пишут сами (`seo_core_write`, `faq_write`).
 */
export async function ownsStepRun(
  tx: Prisma.TransactionClient,
  row: Pick<ContentDraft, 'id' | 'operationId'>,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "ContentDraft"
    WHERE ${ownedStepRunSql(row)}
    FOR UPDATE`;
  return rows.length > 0;
}

/** Что отличает один шаговый ход от другого в общем жизненном цикле. */
export interface StepRunSpec<Dto> {
  kind: RunKind;
  /** Текст 404 хода: у каждого хода свой (ответ ручки не меняется при выносе). */
  notFound: string;
  /** Пустые данные хода на старте. */
  emptyData: () => Prisma.InputJsonValue;
  taskInput: (row: ContentDraft, operationId: string) => EnqueueTaskInput;
  toDto: (row: StepRunRow) => Dto;
}

/**
 * Общий жизненный цикл шагового хода (`seo_core_write`, `seo_meta_write`, `faq_write`; решение арбитра
 * `F09 | F09-6` о дубле сервиса хода): старт одной транзакцией (прежний ход отбрасывается, операция,
 * строка хода и задача — вместе; один строящийся ход на версию — `DRAFT_IN_PROGRESS`, L-019), последний
 * ход версии, чтение и отмена. Автозапуск (`autostart`, `F09-8`) прежние ходы не отбрасывает: живой
 * ход вида — `AUTOSTART_SKIPPED_*`, второй автозапуск языка — `AUTOSTART_DUPLICATE` индексом (L-019).
 * Оценка, бюджет и данные хода остаются в сервисе хода.
 */
export class StepRun<Dto> {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tasks: LlmTaskService,
    private readonly spec: StepRunSpec<Dto>,
  ) {}

  async start(
    versionId: string,
    language: Language,
    opData: Prisma.LlmOperationUncheckedCreateInput,
    autostart: AutostartLink | null = null,
    /** Данные хода на старте вместо `emptyData` (ход «только мета», `F09-9` п.7b). */
    data?: Prisma.InputJsonValue,
  ): Promise<Dto> {
    const { kind } = this.spec;
    let id: string;
    try {
      id = await this.prisma.$transaction(async (tx) => {
        if (autostart) await assertNoLiveRun(tx, versionId, kind);
        else await discardPrevious(tx, versionId, kind);
        const op = await tx.llmOperation.create({ data: opData, select: { id: true } });
        const row = await tx.contentDraft.create({
          data: {
            bookVersionId: versionId,
            kind,
            language,
            operationId: op.id,
            ...(autostart ? { translationRunLanguageId: autostart.translationRunLanguageId } : {}),
            data: data ?? this.spec.emptyData(),
          },
        });
        await this.tasks.enqueue(this.spec.taskInput(row, op.id), tx);
        return row.id;
      }, DRAFT_TX_OPTIONS);
    } catch (error) {
      throw startConflict(error, autostart !== null, kind);
    }
    return this.get(id);
  }

  async latest(versionId: string): Promise<{ draft: Dto | null }> {
    const row = await this.prisma.contentDraft.findFirst({
      where: { bookVersionId: versionId, kind: this.spec.kind, status: { not: 'discarded' } },
      include: { operation: true },
      orderBy: { createdAt: 'desc' },
    });
    return { draft: row ? this.spec.toDto(row) : null };
  }

  async get(id: string): Promise<Dto> {
    const row = await this.prisma.contentDraft.findUnique({
      where: { id },
      include: { operation: true },
    });
    if (!row || row.kind !== this.spec.kind) throw new NotFoundException(this.spec.notFound);
    return this.spec.toDto(row);
  }

  /**
   * Отмена хода: строящийся — отмена операции с `discarded` одной транзакцией; готовый или упавший —
   * только `discarded`. Записанное ходом остаётся.
   */
  async discard(id: string): Promise<Dto> {
    const row = await this.prisma.contentDraft.findUnique({ where: { id } });
    if (!row || row.kind !== this.spec.kind) throw new NotFoundException(this.spec.notFound);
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
}
