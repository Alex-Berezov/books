import { createHash } from 'crypto';
import { isRecord } from '../../shared/prisma/json-record.util';
import type { BatchCallRow } from './llm-budget.service';
import type { LlmCallModel, LlmChatRequest, OpenRouterChatBody } from './openrouter.client';

/**
 * Чистые правила вызова моделей `:batch` через Batch API OpenRouter (решения арбитра 14.11.2026,
 * `2026-11-14-llm-batch-models`): формы ответа батча, отпечаток запроса, когда батч отправлять
 * заново. Походы наружу и деньги - в `OpenRouterClient`.
 */

/** Батч OpenRouter (`GET /api/v1/batches/{id}`): только то, что читает клиент. */
export interface OpenRouterBatch {
  id?: unknown;
  status?: string;
  provider?: unknown;
  usage?: { cost?: unknown } | null;
  results?: unknown;
  error?: unknown;
  /** Список ошибок батча в форме OpenAI Batch API: `{ data: [{ code, message, line }] }`. */
  errors?: unknown;
}

/**
 * Батч кончился: `completed` - ответ, `failed`/`expired`/`cancelled` - отказ. Любой другой статус -
 * батч открыт (до срока `BATCH_DEADLINE_MS`): незнакомый статус, сочтённый отказом, оплатил бы
 * запасную, а батч доработал бы и списал деньги мимо учёта (решение арбитра 14.11.2026, п.1а).
 */
export const BATCH_FINAL = new Set(['completed', 'failed', 'expired', 'cancelled']);

/** Известные статусы работы батча; открытый статус вне этого набора пишется в журнал как незнакомый. */
export const BATCH_KNOWN_OPEN = new Set(['validating', 'in_progress', 'finalizing']);

/**
 * Ответ батча забран этапом: `consumed` - годный, `unusable` - оплачен, но без содержания по форме.
 * Забранный ответ второй раз деньгами не считается: факт уже ушёл в стоимость этапа.
 */
export const BATCH_CONSUMED = 'consumed';
export const BATCH_UNUSABLE = 'unusable';

/**
 * Батч точно не создан (нет соединения, отправку отвергли, прервано до отправки): денег нет,
 * и такая строка повтор не держит - тот же запрос уходит снова, в любой задаче.
 */
export const BATCH_NOT_SUBMITTED = 'not_submitted';

/**
 * Сколько ждать батч, прежде чем считать его пропавшим: окно Batch API - 24 ч, у Vertex - до 96 ч
 * (документация OpenRouter), плюс запас. Дольше - отказ модели с фактом = резерв.
 */
export const BATCH_DEADLINE_MS = 100 * 3600_000;

/** Таймаут одного опроса батча: ответ - короткий JSON статуса, а уборка опрашивает их подряд. */
export const BATCH_POLL_TIMEOUT_MS = 15_000;

/**
 * Исход законченного батча. `billed` - модель, возможно, отработала и деньги списаны, а ответа нет
 * (свой результат не найден или нечитаем): факт - `usage.cost` или резерв с пометкой оценки, а не 0
 * (решение арбитра 14.11.2026, п.3).
 */
export type BatchResult =
  | { kind: 'answer'; body: OpenRouterChatBody | null }
  | { kind: 'failed'; errorClass: string; billed: boolean };

/**
 * Ответ запроса `customId` в законченном батче. У каждого результата - `response` или `error`;
 * тело ответа - сам ответ `chat/completions` или он же в `body`. Батч `failed`/`expired`/`cancelled`,
 * запрос с `error` или кодом ответа от 400 - отказ модели: дальше запасная, как у синхронного 404.
 */
export function batchResult(batch: OpenRouterBatch, customId: string): BatchResult {
  if (batch.status !== 'completed') {
    return { kind: 'failed', errorClass: `batch_${batch.status}`, billed: false };
  }
  const item = ownResult(batch, customId);
  if (!item) return { kind: 'failed', errorClass: 'batch_result_missing', billed: true };
  // Отказ запроса самим поставщиком - без генерации; деньги - только если батч их назвал.
  if (item.error) return { kind: 'failed', errorClass: 'batch_request_failed', billed: false };
  const response = item.response;
  if (!isRecord(response))
    return { kind: 'failed', errorClass: 'batch_result_missing', billed: true };
  const code = Number(response.status_code);
  if (Number.isInteger(code) && code >= 400) {
    return { kind: 'failed', errorClass: `batch_http_${code}`, billed: false };
  }
  const inner = response.choices === undefined ? response.body : undefined;
  const body = isRecord(inner) ? inner : response;
  return { kind: 'answer', body: body as OpenRouterChatBody };
}

/**
 * Результат запроса `customId` в батче: свой по `custom_id`, а если результат один - он (батч на один
 * запрос). Одно правило для исхода (`batchResult`) и для причины отказа в журнале (`batchFailureNote`).
 */
function ownResult(batch: OpenRouterBatch, customId: string): Record<string, unknown> | undefined {
  const results = Array.isArray(batch.results) ? batch.results.filter(isRecord) : [];
  return (
    results.find((r) => r.custom_id === customId) ?? (results.length === 1 ? results[0] : undefined)
  );
}

/** Сколько знаков причины отказа батча идёт в журнал сервера, вместе с многоточием обрезки. */
export const FAILURE_NOTE_MAX = 300;

/**
 * Сколько знаков текста ошибки поставщика (`message` или ошибка строкой) идёт в журнал: текст
 * поставщика может процитировать вход, поэтому он короче всей причины, а код и тип - ещё короче.
 */
export const FAILURE_MESSAGE_MAX = 120;
const FAILURE_CODE_MAX = 40;

/** Сколько ошибок из списка `errors` батча идёт в журнал: первые - причина, прочие - шум. */
const FAILURE_LIST_MAX = 2;

/**
 * Управляющие знаки, переключатели направления и невидимые знаки: журнал не должен их исполнять
 * и прятать за ними часть строки.
 */
const UNSAFE_CHARS =
  // eslint-disable-next-line no-control-regex -- управляющие знаки и есть то, что вычищается из журнала
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\ufff9-\ufffb]/g;

/**
 * Строка поставщика для журнала: без управляющих и невидимых знаков, в одну строку, не длиннее `max`
 * кодовых точек вместе с многоточием (суррогатная пара не рвётся).
 */
export function logSafe(text: string, max: number): string {
  const clean = text.replace(UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  return chars.length > max ? `${chars.slice(0, max - 3).join('')}...` : clean;
}

/**
 * Ошибка поставщика строкой: `code` и `type` - коротко, `message` (или ошибка строкой) - в кавычках
 * и не длиннее `FAILURE_MESSAGE_MAX`; прочие поля (`metadata` с `flagged_input` и `raw`) - никогда.
 */
function errorText(error: unknown): string {
  if (typeof error === 'string')
    return error ? `message=${JSON.stringify(logSafe(error, FAILURE_MESSAGE_MAX))}` : '';
  if (!isRecord(error)) return '';
  const parts: string[] = [];
  for (const field of ['code', 'type'] as const) {
    const value = error[field];
    if (typeof value === 'string' || typeof value === 'number')
      parts.push(`${field}=${logSafe(String(value), FAILURE_CODE_MAX)}`);
  }
  if (typeof error.message === 'string')
    parts.push(`message=${JSON.stringify(logSafe(error.message, FAILURE_MESSAGE_MAX))}`);
  return parts.join(' ');
}

/** Список ошибок батча в форме OpenAI Batch API (`errors.data[]`) или просто массивом. */
function errorList(errors: unknown): unknown[] {
  const list = isRecord(errors) ? errors.data : errors;
  return Array.isArray(list) ? list.slice(0, FAILURE_LIST_MAX) : [];
}

/**
 * Причина отказа батча от поставщика для журнала сервера (`LEGACY-509`: 34 из 34 пакетов `world_*`
 * кончились `failed`, а причину нигде не видно). Сначала своё у запроса (`status_code`, `error`
 * запроса и тела ответа), потом у батча (`error`, первые `errors`): только `code`, `type` и короткий
 * `message` - ни текста запроса, ни ответа модели, ни `metadata`. Не длиннее `FAILURE_NOTE_MAX`.
 * Пусто - причины поставщик не назвал.
 */
export function batchFailureNote(batch: OpenRouterBatch, customId: string): string {
  const parts: string[] = [];
  const item = ownResult(batch, customId);
  if (item) {
    const response = item.response;
    if (isRecord(response)) {
      const code = response.status_code;
      if (typeof code === 'number' || typeof code === 'string')
        parts.push(`status_code=${logSafe(String(code), FAILURE_CODE_MAX)}`);
    }
    parts.push(errorText(item.error));
    if (isRecord(response)) {
      parts.push(errorText(response.error));
      if (isRecord(response.body)) parts.push(errorText(response.body.error));
    }
  }
  parts.push(errorText(batch.error), ...errorList(batch.errors).map(errorText));
  return logSafe(parts.filter((p) => p !== '').join('; '), FAILURE_NOTE_MAX);
}

/** Batch API берёт базовое имя модели и сам находит её вариант `:batch` (живая проба 14.11.2026). */
export function batchBaseModel(id: string): string {
  return id.endsWith(':batch') ? id.slice(0, -':batch'.length) : id;
}

/**
 * Модель идёт батчем, только если её обслуживает один Batch API (`LlmCallModel.batch` из каталога)
 * и она явно выбрана вариантом `:batch`: исключение из Р7 (запрос без `data_collection: deny`)
 * - только по явной отметке (решение арбитра 14.11.2026).
 */
export function isExplicitBatch(model: LlmCallModel): boolean {
  return model.batch === true && model.id.endsWith(':batch');
}

/**
 * Почему модели `:batch` этот вызов не достаётся (дальше запасная), или `null`. Имя `:batch`, а флага
 * каталога нет (модель снята или каталог недоступен) - звать её некуда; выбрана без явного
 * `:batch` (исключение из Р7 - только по отметке); вне задачи исполнителя (ответ ждать некому);
 * без фиксированной цены (`max_price` в батч не уходит); после обрыва прежней модели цепочки -
 * возобновление на батче потеряло бы оплаченный обрыв (`F05 | F05-13d`, круг 2 ревью).
 * Копия на фронте - `batchModelIds` и `batchAlertDescription`
 * (`books-front/components/admin/llm-settings/LlmSettings/llmSettings.utils.ts`): меняй вместе.
 */
export function batchSkipReason(
  request: LlmChatRequest,
  model: LlmCallModel,
  afterCutOff: boolean,
): string | null {
  if (!model.batch) return 'batch_unknown';
  if (!isExplicitBatch(model)) return 'batch_unmarked';
  if (!request.taskId) return 'batch_needs_task';
  if (model.maxPricePerMTok) return 'batch_no_fixed_price';
  if (afterCutOff) return 'batch_after_truncation';
  return null;
}

/**
 * Отпечаток запроса батча: этап, модель и тело; ищется в пределах операции. Повтор шага с тем же
 * входом - в той же задаче или в новой после «продолжить» - находит отправленный батч; другой
 * вход - новый батч. В базу уходит только хэш.
 */
export function batchKeyOf(stage: string, modelId: string, body: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify({ stage, modelId, body })).digest('hex');
}

/**
 * Батч этого запроса отправляется заново, если прежний не создан вовсе, или если он кончился
 * отказом или неразборчивым ответом и спрашивает уже другая задача - после паузы и «продолжить»
 * админ просит повторить. Та же задача получает прежний исход: повтор шага не платит второй раз.
 */
export function resubmits(row: BatchCallRow, request: Pick<LlmChatRequest, 'taskId'>): boolean {
  if (row.batchStatus === BATCH_NOT_SUBMITTED) return true;
  const failed = row.reserveReleasedAt !== null && row.errorClass !== null;
  return (failed || row.batchStatus === BATCH_UNUSABLE) && row.taskId !== request.taskId;
}
