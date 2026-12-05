import { ContentDraft, Prisma } from '@prisma/client';
import type { LlmTaskService } from '../../llm-worker/llm-task.service';
import type { LlmTaskStepResult } from '../../llm-worker/llm-task.types';

/**
 * Концы шага хода пересказа и анализа: общие для двух обработчиков (`T178`, без смены поведения).
 * Запись данных шага (`persistStepData`, `nextStep`) — у шаговых ходов, которые держат состояние
 * в `ContentDraft.data` (`seo_meta_write`, `faq_write`).
 */

/** Строка хода больше не принимает запись этой операции: цикл качества обрывается без вызовов. */
export class RunGone extends Error {
  constructor() {
    super('The draft run no longer takes this step');
    this.name = 'RunGone';
  }
}

type Tasks = Pick<LlmTaskService, 'completeOperation' | 'failOperation'>;

/** Шаг, который строка уже не принимает: операция закрывается (уже закрытая - без изменений). */
export async function stepGone(tasks: Tasks, operationId: string): Promise<LlmTaskStepResult> {
  await tasks.completeOperation(operationId);
  return { kind: 'done' };
}

/** Конец хода: `ready` вместе с концом операции; операция не идёт - ждёт «Continue». */
export async function finishRun(tasks: Tasks, row: ContentDraft): Promise<LlmTaskStepResult> {
  await tasks.completeOperation(row.operationId, async (tx) => {
    await tx.contentDraft.updateMany({
      where: { id: row.id, status: 'building', operationId: row.operationId },
      data: { status: 'ready', waitingFor: null },
    });
  });
  return { kind: 'done' };
}

/** Окончательный отказ хода: операция `failed`, ход `failed` с причиной одной записью. */
export async function failRun(
  tasks: Tasks,
  row: ContentDraft,
  reason: string,
): Promise<LlmTaskStepResult> {
  await tasks.failOperation(row.operationId, async (tx) => {
    await tx.contentDraft.updateMany({
      where: { id: row.id, status: 'building' },
      data: { status: 'failed', failedReason: reason },
    });
  });
  return { kind: 'done' };
}

type StepDataWriter = Pick<Prisma.TransactionClient, 'contentDraft'>;

/**
 * Данные шага в строку хода — только пока ход строится этой операцией; записано — `row.data`
 * обновляется, следующий шаг той же задачи видит их. Одна запись на шаговые ходы, которые держат
 * состояние в `ContentDraft.data` (`seo_meta_write`, `faq_write`); `db` — транзакция шага или клиент.
 */
export async function persistStepData(
  db: StepDataWriter,
  row: Pick<ContentDraft, 'id' | 'operationId' | 'data'>,
  data: Prisma.InputJsonValue,
): Promise<boolean> {
  const { count } = await db.contentDraft.updateMany({
    where: { id: row.id, status: 'building', operationId: row.operationId },
    data: { data },
  });
  if (count > 0) row.data = data as Prisma.JsonValue;
  return count > 0;
}

/** Шаг записан — следующий шаг следующей задачей; строка ушла — операция закрывается. */
export async function nextStep(
  db: StepDataWriter,
  tasks: Tasks,
  row: Pick<ContentDraft, 'id' | 'operationId' | 'data'>,
  data: Prisma.InputJsonValue,
): Promise<LlmTaskStepResult> {
  return (await persistStepData(db, row, data))
    ? { kind: 'continue' }
    : stepGone(tasks, row.operationId);
}
