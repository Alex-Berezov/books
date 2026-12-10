import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateAudioChapterDto } from './dto/create-audio-chapter.dto';
import { UpdateAudioChapterDto } from './dto/update-audio-chapter.dto';
import { RightsContentHashService } from '../rights-intake/rights-content-hash.service';
import { RightsClearanceLockService } from '../rights-intake/rights-clearance-lock.service';
import { AdminAuditService } from '../../shared/admin-audit/admin-audit.service';
import { Prisma, AdminAuditAction, AdminAuditTargetType } from '@prisma/client';
import { GeoBlockRuleService } from '../geo-block/geo-block-rule.service';
import { GeoBlockScope } from '../geo-block/dto/geo-block.dto';
import { assertRowAsExpected } from '../../shared/dto/expected-row.util';
import { PUBLIC_AUDIO_CHAPTER_SELECT } from '../../common/selects/public-audio-chapter.select';

const AUDIO_CHAPTER_CHANGED = 'The audio chapter was changed after it was opened';

export interface PaginatedAudioChapters<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

@Injectable()
export class AudioChapterService {
  constructor(
    private prisma: PrismaService,
    private rightsContentHashService: RightsContentHashService,
    private geoBlockRuleService: GeoBlockRuleService,
    private clearanceLock: RightsClearanceLockService,
    // `LEGACY-015`, пачка `T19`: удаление аудиоглавы отвечает критерию
    // админского действия из докблока `AdminAuditEvent`.
    private adminAudit: AdminAuditService,
  ) {}

  private normalizePage(page = 1, limit = 50) {
    const p = Math.max(1, Math.floor(page));
    const l = Math.min(100, Math.max(1, Math.floor(limit)));
    return { page: p, limit: l };
  }

  private async ensureVersionPublished(bookVersionId: string): Promise<void> {
    const version = await this.prisma.bookVersion.findUnique({
      where: { id: bookVersionId },
      select: { id: true, status: true },
    });
    if (!version || version.status !== 'published') {
      throw new NotFoundException('Book version not found');
    }
  }

  private async ensureVersionExists(bookVersionId: string): Promise<void> {
    const version = await this.prisma.bookVersion.findUnique({
      where: { id: bookVersionId },
      select: { id: true },
    });
    if (!version) throw new NotFoundException('Book version not found');
  }

  private async validateMediaId(mediaId: string | undefined | null): Promise<void> {
    if (!mediaId) return;
    const media = await this.prisma.mediaAsset.findUnique({
      where: { id: mediaId },
      select: { id: true, isDeleted: true },
    });
    if (!media || media.isDeleted) {
      throw new BadRequestException('Referenced mediaId does not exist');
    }
  }

  private conflict(number: number) {
    return new ConflictException({
      statusCode: 409,
      error: 'Conflict',
      message: `Audio chapter with number ${number} already exists in this version`,
      field: 'number',
    });
  }

  async listPublic(
    bookVersionId: string,
    page = 1,
    limit = 50,
    countryCode: string | null = null,
  ): Promise<PaginatedAudioChapters<unknown>> {
    await this.ensureVersionPublished(bookVersionId);
    await this.geoBlockRuleService.assertAccess({
      bookVersionId,
      countryCode,
      scope: GeoBlockScope.AUDIO,
    });
    // `LEGACY-518`: расшифровка главы плееру и миру книги не нужна, а вес ответа растёт с длиной книги.
    return this.listInternal(bookVersionId, page, limit, PUBLIC_AUDIO_CHAPTER_SELECT);
  }

  async listAdmin(
    bookVersionId: string,
    page = 1,
    limit = 50,
  ): Promise<PaginatedAudioChapters<unknown>> {
    await this.ensureVersionExists(bookVersionId);
    return this.listInternal(bookVersionId, page, limit);
  }

  private async listInternal(
    bookVersionId: string,
    page: number,
    limit: number,
    select?: Prisma.AudioChapterSelect,
  ): Promise<PaginatedAudioChapters<unknown>> {
    const { page: p, limit: l } = this.normalizePage(page, limit);
    const skip = (p - 1) * l;
    const [items, total] = await this.prisma.$transaction([
      this.prisma.audioChapter.findMany({
        where: { bookVersionId },
        orderBy: { number: 'asc' },
        skip,
        take: l,
        select,
      }),
      this.prisma.audioChapter.count({ where: { bookVersionId } }),
    ]);
    return {
      items,
      total,
      page: p,
      limit: l,
      // Названное исключение из `totalPagesOf` (`T82`): на пустом списке 1, а не 0, — плоская
      // форма публичного ответа не меняется ради единообразия (арбитр 01.10.2026, `decisions-log.md`).
      totalPages: Math.max(1, Math.ceil(total / l)),
    };
  }

  async create(bookVersionId: string, dto: CreateAudioChapterDto) {
    await this.ensureVersionExists(bookVersionId);
    await this.validateMediaId(dto.mediaId);

    const exists = await this.prisma.audioChapter.findFirst({
      where: { bookVersionId, number: dto.number },
      select: { id: true },
    });
    if (exists) throw this.conflict(dto.number);

    try {
      const item = await this.clearanceLock.runInLockedClearance(bookVersionId, async (tx) => {
        const created = await tx.audioChapter.create({
          data: {
            bookVersionId,
            number: dto.number,
            title: dto.title,
            audioUrl: dto.audioUrl,
            duration: dto.duration,
            description: dto.description ?? null,
            transcript: dto.transcript ?? null,
            mediaId: dto.mediaId ?? null,
          },
        });
        await this.rightsContentHashService.checkVersionStaleness(
          bookVersionId,
          'AUDIO_CHAPTER_CREATED',
          null,
          true,
          tx,
        );
        return created;
      });
      return item;
    } catch (e) {
      if ((e as Prisma.PrismaClientKnownRequestError).code === 'P2002') {
        throw this.conflict(dto.number);
      }
      throw e;
    }
  }

  async getPublic(id: string, countryCode: string | null = null) {
    const item = await this.prisma.audioChapter.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Audio chapter not found');
    const version = await this.prisma.bookVersion.findUnique({
      where: { id: item.bookVersionId },
      select: { status: true },
    });
    if (!version || version.status !== 'published') {
      throw new NotFoundException('Audio chapter not found');
    }
    await this.geoBlockRuleService.assertAccess({
      bookVersionId: item.bookVersionId,
      countryCode,
      scope: GeoBlockScope.AUDIO,
    });
    return item;
  }

  async getAdmin(id: string) {
    const item = await this.prisma.audioChapter.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Audio chapter not found');
    return item;
  }

  /**
   * `expectedUpdatedAt` — `updatedAt`, который видел редактор; аудиоглаву успели изменить, в том
   * числе перестановкой, — 409 `RECORD_CHANGED`, ничего не записано (LEGACY-515, решение арбитра
   * `T203 | LEGACY-515`). Сверка — под замком, в запись поле не идёт.
   */
  async update(id: string, { expectedUpdatedAt, ...dto }: UpdateAudioChapterDto) {
    const item = await this.prisma.audioChapter.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Audio chapter not found');
    // До проверки номера: иначе переставленная соседом глава ответит «номер занят», а не 409.
    assertRowAsExpected(item, { expectedUpdatedAt }, AUDIO_CHAPTER_CHANGED);

    if (dto.mediaId !== undefined) {
      await this.validateMediaId(dto.mediaId);
    }

    if (dto.number !== undefined && dto.number !== item.number) {
      const dup = await this.prisma.audioChapter.findFirst({
        where: { bookVersionId: item.bookVersionId, number: dto.number },
        select: { id: true },
      });
      if (dup) throw this.conflict(dto.number);
    }

    try {
      const updated = await this.clearanceLock.runInLockedClearance(
        item.bookVersionId,
        async (tx) => {
          // Чтение до замка не видит правку соседа: под замком строка перечитывается.
          if (expectedUpdatedAt !== undefined) {
            const current = await tx.audioChapter.findUnique({
              where: { id },
              select: { updatedAt: true },
            });
            if (!current) throw new NotFoundException('Audio chapter not found');
            assertRowAsExpected(current, { expectedUpdatedAt }, AUDIO_CHAPTER_CHANGED);
          }
          const result = await tx.audioChapter.update({ where: { id }, data: dto });
          await this.rightsContentHashService.checkVersionStaleness(
            item.bookVersionId,
            'AUDIO_CHAPTER_UPDATED',
            null,
            true,
            tx,
          );
          return result;
        },
      );
      return updated;
    } catch (e) {
      if ((e as Prisma.PrismaClientKnownRequestError).code === 'P2002') {
        throw this.conflict(dto.number ?? item.number);
      }
      throw e;
    }
  }

  async remove(id: string, actorUserId: string | null) {
    const item = await this.prisma.audioChapter.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Audio chapter not found');
    const bookVersionId = item.bookVersionId;
    const result = await this.clearanceLock.runInLockedClearance(bookVersionId, async (tx) => {
      const deleted = await tx.audioChapter.delete({ where: { id } });

      // `LEGACY-015`, пачка `T19`. Стоит **до** пометки свежести, а не после:
      // спека проверяет, что последней операцией под замком идёт именно она
      // (`allUnderOneLock в audio-chapter.service.spec.ts`), и порядок «удалили → записали → пересчитали»
      // это ожидание сохраняет. Замок группы к этому моменту уже взят —
      // `runInLockedClearance` берёт его первым оператором транзакции (`LEGACY-368`).
      await this.adminAudit.record(tx, {
        action: AdminAuditAction.AUDIO_CHAPTER_DELETED,
        targetType: AdminAuditTargetType.AUDIO_CHAPTER,
        targetId: id,
        actorUserId,
        payload: { bookVersionId },
      });

      await this.rightsContentHashService.checkVersionStaleness(
        bookVersionId,
        'AUDIO_CHAPTER_DELETED',
        null,
        true,
        tx,
      );
      return deleted;
    });
    return result;
  }

  async reorder(bookVersionId: string, audioChapterIds: string[]) {
    await this.ensureVersionExists(bookVersionId);

    const existing = await this.prisma.audioChapter.findMany({
      where: { bookVersionId },
      select: { id: true },
    });
    const existingIds = new Set(existing.map((e) => e.id));

    if (audioChapterIds.length !== existingIds.size) {
      throw new BadRequestException(
        'audioChapterIds must contain every chapter of the version exactly once',
      );
    }
    for (const id of audioChapterIds) {
      if (!existingIds.has(id)) {
        throw new BadRequestException(`Audio chapter ${id} does not belong to this version`);
      }
    }

    // Two-step renumber to avoid unique constraint collisions.
    const OFFSET = 1_000_000;
    const result = await this.clearanceLock.runInLockedClearance(bookVersionId, async (tx) => {
      for (let i = 0; i < audioChapterIds.length; i++) {
        await tx.audioChapter.update({
          where: { id: audioChapterIds[i] },
          data: { number: i + 1 + OFFSET },
        });
      }
      for (let i = 0; i < audioChapterIds.length; i++) {
        await tx.audioChapter.update({
          where: { id: audioChapterIds[i] },
          data: { number: i + 1 },
        });
      }

      const items = await tx.audioChapter.findMany({
        where: { bookVersionId },
        orderBy: { number: 'asc' },
      });

      await this.rightsContentHashService.checkVersionStaleness(
        bookVersionId,
        'AUDIO_CHAPTER_REORDERED',
        null,
        true,
        tx,
      );

      return items;
    });

    return result;
  }
}
