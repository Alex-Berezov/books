import { Prisma } from '@prisma/client';
import {
  AUTO_TEXT_MARKS_SELECT,
  AutoTextKind,
  unreadAutoTextKinds,
} from '../../book-version/auto-text-marks';
import { AUTO_TEXT_NOT_READ_CODE } from '../../book-version/publication-gate.constants';
import { llmTaskConflict } from '../../llm-worker/llm-worker.errors';
import { stableJson } from '../../../shared/json/stable-json';
import { lockVersionRow } from '../version-lock';
import { AUTO_TEXT_READ_REQUIRED } from './content-draft.constants';

/**
 * `T184`: отметка редактора «прочитано» перед публикацией автотекста (слово владельца 09.11.2026;
 * решение арбитра 12.11.2026 `T184 | LEGACY-493 | LEGACY-495`, `decisions-log.md`).
 *
 * Автотекст - факт, а не ход: текст модели лёг в поля версии. Время последнего такого вклада
 * лежит на версии (`summaryAutoTextAt`, `analysisAutoTextAt`) и ставится в той же транзакции,
 * что и запись хода; отметка «прочитано» действует, только если она не раньше этого времени.
 * Так новый ход, «Accept», «Accept all», принятая перегенерация и дописанные ждущие элементы
 * после отметки снимают её сами, а «Discard run» после «Accept all» - нет: текст остался в полях.
 * Опубликованная версия (`T196`): принятие в поля - только через `acceptReader`, отметка ставится
 * той же записью. Ручная правка редактором времени не двигает. Чтение отметок - `book-version/auto-text-marks.ts`,
 * сама отметка - `auto-text-read.service.ts`.
 */

/** Исходы элемента хода, при которых его текст лежит в поле версии. */
const LANDED_OUTCOMES: ReadonlySet<string> = new Set(['written', 'accepted']);

/** Общая часть данных хода пересказа и анализа, по которой видно, что текст лёг в поля. */
export interface LandingData {
  readonly items: readonly { readonly outcome: string }[];
  readonly written: unknown;
}

/**
 * Лёг ли текст модели этой записью данных хода: элемент стал записанным или принятым, или
 * изменился отпечаток записанного (перегенерация записанного элемента пишет поле заново, исход
 * остаётся `written`; блоки связей анализа пишутся вместе с темой).
 */
export function autoTextLanded(prev: LandingData, next: LandingData): boolean {
  if (stableJson(prev.written) !== stableJson(next.written)) return true;
  return next.items.some(
    (item, index) =>
      LANDED_OUTCOMES.has(item.outcome) && prev.items[index]?.outcome !== item.outcome,
  );
}

/**
 * Что редактор подтвердил в «Accept» (`T196`): отпечаток предложения, которое он видел, и кто
 * подтвердил «прочитано» (`null` или нет поля - подтверждения не было).
 */
export interface AcceptConfirm {
  readonly expectedPrint?: string;
  readonly readerId?: string | null;
}

/** «Accept all» с подтверждением: принимаются только показанные предложения `items`. */
export interface AcceptAllConfirm {
  readonly items?: ReadonlyArray<{ readonly index: number; readonly print: string }> | null;
  readonly readerId?: string | null;
}

/**
 * Показанные предложения «Accept all»: `has` - брать ли пункт (списка нет - любой), `of` -
 * подтверждение для «Accept» этого пункта.
 */
export function shownProposals({ items, readerId }: AcceptAllConfirm) {
  const prints = items ? new Map(items.map((i) => [i.index, i.print] as const)) : null;
  return {
    has: (index: number): boolean => prints === null || prints.has(index),
    of: (index: number): AcceptConfirm => ({ expectedPrint: prints?.get(index), readerId }),
  };
}

/**
 * Кто отмечает принятый текст прочитанным (`T196`, решение арбитра 07.12.2026 `T196 | LEGACY-505`).
 * Принятый текст опубликованной версии посетитель видит сразу, поэтому «Accept» на ней - только с
 * подтверждением «прочитано» и отпечатком показанного предложения. Прежний текст модели вкладки не
 * прочитан - отказ: подтверждение одного предложения не отмечает прочитанной всю вкладку.
 * Неопубликованная версия - `null`, отметку спросит публикация. Звать под замком строки версии.
 */
export async function acceptReader(
  tx: Prisma.TransactionClient,
  bookVersionId: string,
  kind: AutoTextKind,
  published: boolean,
  confirm: AcceptConfirm,
): Promise<string | null> {
  if (!published) return null;
  if (!confirm.readerId || !confirm.expectedPrint) {
    throw llmTaskConflict(
      AUTO_TEXT_READ_REQUIRED,
      'The version is published: confirm that you have read the text',
    );
  }
  const marks = await tx.bookVersion.findUnique({
    where: { id: bookVersionId },
    select: AUTO_TEXT_MARKS_SELECT,
  });
  if (marks && unreadAutoTextKinds(marks).includes(kind)) {
    throw llmTaskConflict(
      AUTO_TEXT_NOT_READ_CODE,
      'Earlier model text of this tab is not marked read: mark it read first',
    );
  }
  return confirm.readerId;
}

/**
 * Запомнить вклад модели в поля версии - тем же `tx`, что и запись данных хода. Время берётся
 * после замка строки версии: отметка «прочитано» ставится под тем же замком (`AutoTextReadService.mark`),
 * и время, взятое до ожидания замка, оказалось бы раньше отметки, закоммиченной, пока запись ждала, -
 * непрочитанный текст сошёл бы за прочитанный. `readerId` (`acceptReader`) - текст принят вместе
 * с подтверждением «прочитано»: отметка ставится той же записью и тем же временем.
 */
export async function noteAutoText(
  tx: Prisma.TransactionClient,
  bookVersionId: string,
  kind: AutoTextKind,
  readerId: string | null = null,
): Promise<void> {
  await lockVersionRow(tx, bookVersionId);
  // Строго позже отметки и прежнего вклада: отметка той же миллисекунды (запись ждала её замок)
  // иначе сошла бы за прочитанное (`readAt >= autoTextAt`), а два вклада с одним временем «Mark as
  // read» с показанным временем не различил бы (`AUTO_TEXT_CHANGED`). Часы процессов порядок не решают.
  const marks = await tx.bookVersion.findUnique({
    where: { id: bookVersionId },
    select: AUTO_TEXT_MARKS_SELECT,
  });
  const [readAt, prevAt] =
    kind === 'summary'
      ? [marks?.summaryReadAt, marks?.summaryAutoTextAt]
      : [marks?.analysisReadAt, marks?.analysisAutoTextAt];
  const after = (value: Date | null | undefined) => (value ? value.getTime() + 1 : 0);
  const at = new Date(Math.max(Date.now(), after(readAt), after(prevAt)));
  await tx.bookVersion.update({
    where: { id: bookVersionId },
    data:
      kind === 'summary'
        ? {
            summaryAutoTextAt: at,
            ...(readerId ? { summaryReadAt: at, summaryReadById: readerId } : {}),
          }
        : {
            analysisAutoTextAt: at,
            ...(readerId ? { analysisReadAt: at, analysisReadById: readerId } : {}),
          },
  });
}

/**
 * Запись данных хода с учётом вклада модели (`T184`): прежние данные читаются тем же `tx` под замком
 * вызывающего, затем `write` пишет новые; лёг текст - время вклада на версии. Одна связка на ход
 * пересказа и ход анализа.
 */
export async function saveNotingAutoText<D extends LandingData>(
  tx: Prisma.TransactionClient,
  id: string,
  kind: AutoTextKind,
  next: D,
  read: (data: unknown) => D,
  write: () => Promise<void>,
  readerId: string | null = null,
): Promise<void> {
  const prev = await tx.contentDraft.findUnique({
    where: { id },
    select: { bookVersionId: true, data: true },
  });
  await write();
  if (prev && autoTextLanded(read(prev.data), next)) {
    await noteAutoText(tx, prev.bookVersionId, kind, readerId);
  }
}
