import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SeoUsageService } from '../seo-core/seo-usage.service';
import { FAQ_ITEM_ORDER, FAQ_ITEMS_MAX, SEO_FAQ_RUN_BUILDING } from '../../shared/constants/faq';
import { codedConflict } from '../../shared/errors/coded-conflict';
import { assertRowAsExpected, type ExpectedRow } from '../../shared/dto/expected-row.util';
import { BOOK_FAQ_TX_OPTIONS, lockBookFaq } from './book-faq.lock';
import { faqSaveAhead } from '../translation/faq-write/faq-write.data';
import {
  compactFaqPositions,
  faqTail,
  LLM_DRAFT,
  ownFaqKeywordIds,
  renumberFaqItems,
} from './book-faq.write';
import type { BookFaqItemResponseDto } from './dto/book-faq-item-response.dto';
import type { CreateBookFaqItemDto } from './dto/create-book-faq-item.dto';
import type { ReorderBookFaqDto } from './dto/reorder-book-faq.dto';
import type { UpdateBookFaqItemDto } from './dto/update-book-faq-item.dto';

type Tx = Prisma.TransactionClient;

/** Поля пары в ответе админки — белым списком, без `bookVersionId`. */
const FAQ_ITEM_SELECT = {
  id: true,
  position: true,
  question: true,
  answer: true,
  isSpoiler: true,
  status: true,
  origin: true,
  keywordIds: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.FaqItemSelect;

/**
 * Пары блока «Вопросы о книге» версии (`F09-7a`, `tech.md` §8; решение арбитра `F09 | F09-7a`):
 * список, ручная пара (сразу `read`), правка без смены статуса, удаление с уплотнением позиций,
 * порядок, отметка «прочитано». Предел — 12 пар на версию. Запись идёт под замком пар версии
 * (`lockBookFaq`), после неё — тихий пересчёт покрытия раздела `main_faq` (Q10).
 */
@Injectable()
export class BookFaqService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly seoUsage: SeoUsageService,
  ) {}

  async list(bookVersionId: string): Promise<BookFaqItemResponseDto[]> {
    await this.ensureVersion(this.prisma, bookVersionId);
    return this.items(this.prisma, bookVersionId);
  }

  async create(bookVersionId: string, dto: CreateBookFaqItemDto): Promise<BookFaqItemResponseDto> {
    const created = await this.write(bookVersionId, async (tx) => {
      await this.ensureVersion(tx, bookVersionId);
      const tail = await faqTail(tx, bookVersionId);
      if (tail.count >= FAQ_ITEMS_MAX) {
        throw new ConflictException(`A version has at most ${FAQ_ITEMS_MAX} FAQ items`);
      }
      const keywordIds = await this.checkKeywords(tx, bookVersionId, dto.keywordIds ?? []);
      return tx.faqItem.create({
        data: {
          bookVersionId,
          position: tail.nextPosition,
          question: dto.question,
          answer: dto.answer,
          isSpoiler: dto.isSpoiler ?? false,
          status: 'read',
          origin: 'editor',
          keywordIds,
        },
        select: FAQ_ITEM_SELECT,
      });
    });
    await this.seoUsage.markFaqUsageQuietly(bookVersionId);
    return created;
  }

  /** `expected.expectedUpdatedAt` (`T265`): `updatedAt` пары, который видела вкладка; сверка под замком пар версии. */
  async update(
    id: string,
    dto: UpdateBookFaqItemDto,
    expected: ExpectedRow = {},
  ): Promise<BookFaqItemResponseDto> {
    const item = await this.findItem(this.prisma, id);
    const updated = await this.write(item.bookVersionId, async (tx) => {
      // Пару могли удалить, пока ждали замок.
      const current = await this.findItem(tx, id);
      assertRowAsExpected(current, expected, 'The FAQ item was changed by another editor');
      await this.ensureNotReplacedByRun(tx, item.bookVersionId, current);
      const keywordIds =
        dto.keywordIds === undefined
          ? undefined
          : await this.checkKeywords(tx, item.bookVersionId, dto.keywordIds, current.keywordIds);
      return tx.faqItem.update({
        where: { id },
        data: {
          question: dto.question,
          answer: dto.answer,
          isSpoiler: dto.isSpoiler,
          keywordIds,
        },
        select: FAQ_ITEM_SELECT,
      });
    });
    await this.seoUsage.markFaqUsageQuietly(item.bookVersionId);
    return updated;
  }

  async remove(id: string): Promise<void> {
    const item = await this.findItem(this.prisma, id);
    await this.write(item.bookVersionId, async (tx) => {
      await this.findItem(tx, id);
      await tx.faqItem.delete({ where: { id } });
      await compactFaqPositions(tx, item.bookVersionId);
    });
    await this.seoUsage.markFaqUsageQuietly(item.bookVersionId);
  }

  async reorder(bookVersionId: string, dto: ReorderBookFaqDto): Promise<BookFaqItemResponseDto[]> {
    return this.write(bookVersionId, async (tx) => {
      await this.ensureVersion(tx, bookVersionId);
      const current = await tx.faqItem.findMany({
        where: { bookVersionId },
        select: { id: true, position: true },
        orderBy: FAQ_ITEM_ORDER,
        take: FAQ_ITEMS_MAX + 1,
      });
      const known = new Set(current.map((r) => r.id));
      const isFullSet =
        dto.ids.length === current.length &&
        new Set(dto.ids).size === dto.ids.length &&
        dto.ids.every((itemId) => known.has(itemId));
      if (!isFullSet) {
        throw new BadRequestException('ids must list every FAQ item of the version exactly once');
      }
      await renumberFaqItems(tx, current, dto.ids);
      return this.items(tx, bookVersionId);
    });
  }

  /** Отметка «прочитано» (`T184`): `draft` → `read`; уже прочитанная пара — как есть. */
  async markRead(id: string): Promise<BookFaqItemResponseDto> {
    const item = await this.findItem(this.prisma, id);
    if (item.status === 'read') return this.one(id);
    const updated = await this.write(item.bookVersionId, async (tx) => {
      const current = await this.findItem(tx, id);
      await this.ensureNotReplacedByRun(tx, item.bookVersionId, current);
      return tx.faqItem.update({
        where: { id },
        data: { status: 'read' },
        select: FAQ_ITEM_SELECT,
      });
    });
    await this.seoUsage.markFaqUsageQuietly(item.bookVersionId);
    return updated;
  }

  /**
   * Транзакция записи под замком пар версии с явными границами (`L-020`). Версию удалили посреди
   * записи — FK-отказ (P2003) или снятая каскадом строка (P2025) отдаются 404, а не 500.
   */
  private async write<T>(bookVersionId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockBookFaq(tx, bookVersionId);
        return fn(tx);
      }, BOOK_FAQ_TX_OPTIONS);
    } catch (e: unknown) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        (e.code === 'P2003' || e.code === 'P2025')
      ) {
        throw new NotFoundException('FAQ item or version not found');
      }
      throw e;
    }
  }

  /**
   * Ключи пары — строки ядра этой версии в разделе `main_faq` (решение арбитра Q10); новый чужой или
   * не из `main_faq` ключ — 400. Ключ, уже записанный у пары (`kept`) и с тех пор ушедший из
   * `main_faq`, при правке тихо отбрасывается: редактор не обязан чистить его руками.
   */
  private async checkKeywords(
    tx: Tx,
    bookVersionId: string,
    keywordIds: readonly string[],
    kept: readonly string[] = [],
  ): Promise<string[]> {
    const ids = [...new Set(keywordIds)];
    const own = await ownFaqKeywordIds(tx, bookVersionId, ids);
    const was = new Set(kept);
    if (ids.some((id) => !own.has(id) && !was.has(id))) {
      throw new BadRequestException(
        'keywordIds must be keywords of the main_faq section of this version',
      );
    }
    return ids.filter((id) => own.has(id));
  }

  private items(db: Pick<Tx, 'faqItem'>, bookVersionId: string): Promise<BookFaqItemResponseDto[]> {
    return db.faqItem.findMany({
      where: { bookVersionId },
      select: FAQ_ITEM_SELECT,
      orderBy: FAQ_ITEM_ORDER,
      take: FAQ_ITEMS_MAX,
    });
  }

  /**
   * Черновую пару модели заменит шаг записи строящегося хода `faq_write` (`book-faq.write.ts`):
   * её правка и отметка «прочитано» — 409 `SEO_FAQ_RUN_BUILDING`, а не молчаливая потеря (решение
   * арбитра `F09 | F09-7b` круг 3). Отказ — только пока шаг записи хода впереди: ход, стоящий после
   * записи (пауза до `finishRun`), пары уже не заменит. Проверка — в транзакции под замком пар
   * версии: шаг записи берёт тот же замок и отмечает себя пройденным в той же транзакции. Ручные
   * и прочитанные пары ход не трогает — для них отказа нет.
   */
  private async ensureNotReplacedByRun(
    tx: Tx,
    bookVersionId: string,
    item: { origin: 'llm' | 'editor'; status: 'draft' | 'read' },
  ): Promise<void> {
    if (item.origin !== LLM_DRAFT.origin || item.status !== LLM_DRAFT.status) return;
    // Строящийся ход у версии один (частичный уникальный индекс `ContentDraft_building_key`).
    const run = await tx.contentDraft.findFirst({
      where: { bookVersionId, kind: 'faq_write', status: 'building' },
      select: { data: true },
    });
    // Ход на паузе до записи тоже отказывает: после «Continue» запись заменит пары (круг 6).
    if (run && faqSaveAhead(run.data)) {
      throw codedConflict(
        SEO_FAQ_RUN_BUILDING,
        'A «Write FAQ» run of the version (running or paused before its save step) replaces the model draft items: finish or discard it first',
      );
    }
  }

  private async one(id: string): Promise<BookFaqItemResponseDto> {
    const item = await this.prisma.faqItem.findUnique({ where: { id }, select: FAQ_ITEM_SELECT });
    if (!item) throw new NotFoundException('FAQ item not found');
    return item;
  }

  private async findItem(
    db: Pick<Tx, 'faqItem'>,
    id: string,
  ): Promise<{
    bookVersionId: string;
    status: 'draft' | 'read';
    origin: 'llm' | 'editor';
    keywordIds: string[];
    updatedAt: Date;
  }> {
    const item = await db.faqItem.findUnique({
      where: { id },
      select: {
        bookVersionId: true,
        status: true,
        origin: true,
        keywordIds: true,
        updatedAt: true,
      },
    });
    if (!item) throw new NotFoundException('FAQ item not found');
    return item;
  }

  private async ensureVersion(db: Pick<Tx, 'bookVersion'>, bookVersionId: string): Promise<void> {
    const version = await db.bookVersion.findUnique({
      where: { id: bookVersionId },
      select: { id: true },
    });
    if (!version) throw new NotFoundException('BookVersion not found');
  }
}
