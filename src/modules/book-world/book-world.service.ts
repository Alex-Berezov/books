import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ModeratorRolesService } from '../../common/roles/moderator-roles.service';
import { PrismaService } from '../../prisma/prisma.service';
import { loadChapterNumbers } from '../../shared/chapters/chapter-numbers';
import {
  assertExpectedRowShape,
  assertRowAsExpected,
  recordChanged,
  type ExpectedRow,
} from '../../shared/dto/expected-row.util';
import { isRecord } from '../../shared/prisma/json-record.util';
import { stableJson } from '../../shared/json/stable-json';
import { compactBlock } from '../../shared/prisma/compact-block.util';
import { jsonField } from '../../shared/prisma/json-field.util';
import { codedConflict } from '../../shared/errors/coded-conflict';
import { readableVersion, writableVersionLanguage } from '../../common/roles/readable-version';
import { AUTO_TEXT_NONE } from '../translation/content-draft/content-draft.constants';
import { htmlToParagraphs } from '../translation/content-draft/content-draft.text';
import {
  BOOK_WORLD_PUBLIC_SELECT,
  BOOK_WORLD_SELECT,
  WORLD_EDITOR_SUMMARY_SELECT,
  WORLD_READER_SUMMARY_SELECT,
  coPresenceKeys,
  editorOf,
  entityEditorOf,
  mergeEntity,
  readAliasChapterExclusions,
  readAliasExclusions,
  worldMentionSourceOf,
  readStoredBlocks,
  readStoredEntity,
  readStringList,
  worldTypeHasBlock,
  toEntityDto,
  toEntityWrite,
  toReaderSummary,
  toSummary,
  worldContentChanged,
  worldEntityEdited,
  type StoredWorldEntity,
  type WorldEditorRow,
  type WorldEditorSummaryRow,
} from './book-world-data';
import { runInWorldTx, type WorldVersionState } from './book-world-lock';
import { BOOK_WORLD_KEY_REGEX, BOOK_WORLD_LIMITS } from './dto/book-world-blocks.dto';
import type { MarkWorldReadDto } from './dto/mark-world-read.dto';
import type { SetWorldFlagsDto } from './dto/set-world-flags.dto';
import type {
  BookWorldEntityResponseDto,
  BookWorldEntitySaveResponseDto,
  BookWorldEntitySummaryDto,
  BookWorldListResponseDto,
  BookWorldSaveResponseDto,
  BookWorldWarningDto,
} from './dto/book-world-response.dto';
import type {
  BookWorldEntityInputDto,
  UpdateBookWorldDto,
  UpdateBookWorldEntityDto,
} from './dto/update-book-world.dto';
import { computeWorldCore, eventSceneChapters, type WorldCoreResult } from './world-core';
import {
  chapterDigests,
  chapterTexts,
  quoteParagraphs,
  quoteStandsIn,
  worldChapterIssues,
  worldChapterItems,
  worldQuoteKey,
} from './world-quote-check';
import {
  activeChapterExclusions,
  mentionForms,
  normalizeChapterExclusions,
} from './world-mentions';
import { isWorldRecountPending, markWorldMentionsDirty } from './world-mentions-queue';
import {
  WORLD_ENTITY_PUBLIC_WHERE,
  isWorldEntityPublic,
  heroesFirst,
  worldMembersReader,
  type WorldMembersReader,
  relistWorldPairs,
  worldDerivedUnchanged,
  worldListedWrite,
} from './world-public';
import { worldAlternates } from './world-alternates';
import { worldPlaceCards } from './world-place-cards';
import { worldObjectCards } from './world-object-cards';
import { WorldGeoPass, WorldGeoService } from './world-geo.service';
import { acceptedWorldImage } from './world-image-public';
import { WorldMapService } from './world-map.service';
import { SeoUsageService } from '../seo-core/seo-usage.service';
import { bookMapPoints, placeMapPoint } from './world-map';
import {
  checkWorldPair,
  checkCharacterKey,
  checkThemeKeys,
  checkWorldRefs,
  checkWorldTypeFields,
  duplicateWorldKeys,
  entitiesReferring,
  pairEvidenceOf,
  pairMembers,
  pairsHolding,
  savedMentionsOf,
  type WorldRefError,
} from './world-refs';

/** 409: сущность была на сайте — удаляется только снятием «показывать» (`tech.md` §2, R2). */
export const WORLD_ENTITY_PUBLISHED = 'WORLD_ENTITY_PUBLISHED';
/** 409: на сущность ссылаются другие сущности версии (`worldEntityRefs`). */
export const WORLD_ENTITY_REFERENCED = 'WORLD_ENTITY_REFERENCED';
/** 409 «прочитано»: показанный вкладке `autoTextAt` уже не последний текст модели (R5). */
export const WORLD_TEXT_CHANGED = 'WORLD_TEXT_CHANGED';

type Actor = { userId: string; email: string } | undefined;

/** Сущность тела после слияния и проверок — то, что запишется (или записалось бы при `dryRun`). */
interface PlannedEntity {
  existing: WorldEditorRow | null;
  merged: StoredWorldEntity & { name: string };
  /** Содержание изменилось после слияния — импорт ставит `autoTextAt` (решение арбитра R9). */
  changed: boolean;
  /**
   * Запись изменилась после слияния, включая служебные блоки (`imageBrief`, решение `F08 | F08-11d-2`
   * R9): по нему решается, писать ли строку; `autoTextAt` — только по `changed`.
   */
  edited: boolean;
  /** Исключения форм имени после слияния: не содержание (решение арбитра `F08 | F08-2` Q4). */
  exclusions: string[] | null;
  /** Исключённые главы у формы после слияния (`F08-8a`): тоже не содержание, `autoTextAt` не ставят. */
  chapterExclusions: ReturnType<typeof normalizeChapterExclusions>;
  core: WorldCoreResult;
  warnings: BookWorldWarningDto[];
}

/**
 * Что уже проверено о главах версии: есть ли номер и стоит ли цитата дословно. Заполняется
 * проверкой до транзакции; в транзакции запрашивается только то, чего здесь нет (слияние
 * под замком принесло чужую цитату или главу).
 */
interface ChapterCheck {
  known: Map<number, boolean>;
  verbatim: Map<string, boolean>;
  /**
   * Отпечаток текста прочитанной главы (`md5` базы): по нему видно правку текста между
   * проверкой и записью (`revalidateChapters`). `Chapter.updatedAt` меняется и без правки текста.
   */
  digest: Map<number, string>;
}

/** Глав с текстом в одной выборке сверки цитат (`checkChapters`). */
export const WORLD_QUOTE_CHAPTERS_BATCH = 20;

const newChapterCheck = (): ChapterCheck => ({
  known: new Map(),
  verbatim: new Map(),
  digest: new Map(),
});

const notFoundEntity = () => new NotFoundException('World entity not found');

/**
 * Мир книги версии (F08-1, `books-app-docs/features/F08-book-wiki/tech.md` §2-§3; решения арбитра
 * `F08 | F08-1`). Записи — под замком мира версии и замком строки версии (публикация ставит
 * `firstPublishedAt` под тем же замком строки), каждая пересчитывает ядро и `isListed`.
 */
@Injectable()
export class BookWorldService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly moderatorRoles: ModeratorRolesService,
    private readonly geo: WorldGeoService,
    private readonly worldMap: WorldMapService,
    private readonly seoUsage: SeoUsageService,
  ) {}

  /**
   * Список: читателю — только публичные сущности, редактору — все с отметками; без `blocks`.
   * Литературная карта (`F08-12d`) — только читателю и только по `map` (страница `/wiki`): тайлы
   * OSM берутся там, где карту видят (решение арбитра `F08 | F08-12d` Р3).
   */
  async getList(
    bookVersionId: string,
    actor: Actor,
    options: { map?: boolean } = {},
  ): Promise<BookWorldListResponseDto> {
    const { language, editor } = await readableVersion(
      this.prisma,
      this.moderatorRoles,
      bookVersionId,
      actor,
    );
    // hreflang общей страницы — правилом карты сайта (решение арбитра `F08 | F08-3a`), одно для всех.
    const [entities, alternates, places, cards] = await Promise.all([
      editor
        ? this.prisma.bookWorldEntity
            .findMany({
              where: { bookVersionId },
              select: WORLD_EDITOR_SUMMARY_SELECT,
              orderBy: { key: 'asc' },
              take: BOOK_WORLD_LIMITS.entities,
            })
            .then((rows) => rows.map(withEditor))
        : this.prisma.bookWorldEntity
            .findMany({
              where: { bookVersionId, ...WORLD_ENTITY_PUBLIC_WHERE },
              select: WORLD_READER_SUMMARY_SELECT,
              orderBy: { key: 'asc' },
              take: BOOK_WORLD_LIMITS.entities,
            })
            .then((rows) => rows.map(toReaderSummary)),
      worldAlternates(this.prisma, bookVersionId),
      worldPlaceCards(this.prisma, bookVersionId),
      worldObjectCards(this.prisma, bookVersionId),
    ]);
    const map =
      options.map && !editor ? await this.worldMap.buildBookMap(bookMapPoints(places)) : null;
    return { language, entities, alternates, places, ...cards, map };
  }

  /** Страница сущности: непубличная не редактору — 404, как и черновик версии. */
  async getEntity(
    bookVersionId: string,
    key: string,
    actor: Actor,
  ): Promise<BookWorldEntityResponseDto> {
    if (!BOOK_WORLD_KEY_REGEX.test(key)) throw notFoundEntity();
    const { language, editor } = await readableVersion(
      this.prisma,
      this.moderatorRoles,
      bookVersionId,
      actor,
    );
    const where = { bookVersionId_key: { bookVersionId, key } };
    const [entity, chapterNumbers, alternates] = await Promise.all([
      editor
        ? Promise.all([
            this.prisma.bookWorldEntity.findUnique({ where, select: BOOK_WORLD_SELECT }),
            isWorldRecountPending(this.prisma, bookVersionId),
          ]).then(([row, pending]) =>
            row ? { ...toEntityDto(row), editor: entityEditorOf(row, pending) } : null,
          )
        : this.readerEntity(bookVersionId, key),
      loadChapterNumbers(this.prisma, bookVersionId),
      worldAlternates(this.prisma, bookVersionId, key),
    ]);
    if (!entity) throw notFoundEntity();
    // Право на картинку - у сущности этой версии (решение `F08 | F08-11a` Q1): после неё, не рядом.
    const image = await acceptedWorldImage(this.prisma, bookVersionId, key, entity);
    // Малая карта (`F08-12d`, Q7) — читателю, только реальному месту с проверенной точкой.
    const point = editor ? null : placeMapPoint(entity);
    const map = point ? await this.worldMap.buildPlaceMap(point) : null;
    return { language, chapterNumbers, entity, alternates, image, map };
  }

  /**
   * Импорт версии: слияние по ключу; сущности вне тела не трогаются. Сверка `expected` — по всей
   * версии (R6): наибольший `updatedAt` её сущностей или «сущностей нет». Главы и дословность
   * цитат проверяются до транзакции, вне замков; `dryRun` целиком вне замков и без записи.
   */
  async saveVersion(
    bookVersionId: string,
    dto: UpdateBookWorldDto,
    dryRun: boolean,
    expected: ExpectedRow & { expectedCount?: number } = {},
  ): Promise<BookWorldSaveResponseDto> {
    if (!dryRun) {
      assertExpectedRowShape(expected);
      if (expected.expectedAbsent && expected.expectedCount !== undefined) {
        throw new BadRequestException('expectedAbsent and expectedCount are mutually exclusive');
      }
    }
    const language = await writableVersionLanguage(this.prisma, bookVersionId, dto.language);
    throwIfErrors(duplicateWorldKeys(dto.entities));
    const prefix = (i: number) => `entities.${i}.`;
    const chapters = newChapterCheck();
    const checked = await this.plan(this.prisma, bookVersionId, dto.entities, prefix, chapters);
    if (dryRun) return { world: null, entities: checked.map(savedSummary) };

    const { planned, rows } = await runInWorldTx(
      this.prisma,
      bookVersionId,
      async (tx, version) => {
        const latest = await tx.bookWorldEntity.findFirst({
          where: { bookVersionId },
          orderBy: { updatedAt: 'desc' },
          select: { updatedAt: true },
        });
        const message = 'The world of this version was changed by another editor';
        assertWorldAsExpected(latest, expected, message);
        if (
          expected.expectedCount !== undefined &&
          (await tx.bookWorldEntity.count({ where: { bookVersionId } })) !== expected.expectedCount
        ) {
          throw recordChanged(message);
        }
        await revalidateChapters(tx, bookVersionId, chapters);
        const result = await this.plan(tx, bookVersionId, dto.entities, prefix, chapters);
        const now = new Date();
        let needsRecount = false;
        let listedMoved = false;
        const membersOf = worldMembersReader(tx, bookVersionId);
        // Герои — раньше пар: публичность пары читает `isListed` героев (решение арбитра
        // `F08 | F08-8c` Q3); пары вне тела догоняет `relistWorldPairs`.
        for (const p of [...result].sort((x, y) => heroesFirst(x.merged, y.merged))) {
          const written = await writePlanned(tx, bookVersionId, p, version, now, membersOf);
          needsRecount ||= written.needsRecount;
          listedMoved ||= characterListedMoved(p.existing, written.row);
        }
        if (listedMoved) await relistWorldPairs(tx, bookVersionId, version, now);
        // Присутствие считает только пересчёт (решение арбитра `F08 | F08-2` R2); очередь — только
        // если запись изменила вход подсчёта (R4, S2): формы имени, исключения, тип или набор.
        if (needsRecount) await markWorldMentionsDirty(tx, bookVersionId);
        // Список ответа — под тем же замком после записи: чужая запись не вклинится между ними.
        const world = await tx.bookWorldEntity.findMany({
          where: { bookVersionId },
          select: WORLD_EDITOR_SUMMARY_SELECT,
          orderBy: { key: 'asc' },
          take: BOOK_WORLD_LIMITS.entities,
        });
        return { planned: result, rows: world };
      },
    );
    // Точки мест — после транзакции (решение арбитра `F08 | F08-12` Q2): запрос к Wikidata не держит
    // замок мира, отказ Wikidata запись не валит.
    await this.geo.refresh(bookVersionId, language, placeKeys(planned));
    // Импорт меняет тексты своих сущностей: отметка `usage` - ключей только записанных импортом
    // (одной транзакцией на все), а не всех сущностей версии.
    const importedKeys = planned.map((p) => p.merged.key);
    if (importedKeys.length > 0) {
      await this.seoUsage.refreshQuietly(bookVersionId, 'world_entity', importedKeys);
    }
    // Три независимых чтения - вместе (`F08-13b-3`), а не по очереди.
    const [alternates, places, objectCards] = await Promise.all([
      worldAlternates(this.prisma, bookVersionId),
      worldPlaceCards(this.prisma, bookVersionId),
      worldObjectCards(this.prisma, bookVersionId),
    ]);
    return {
      world: {
        language,
        entities: rows.map(withEditor),
        alternates,
        places,
        ...objectCards,
        // Карта — только читателю страницы (`F08-12d`): запись тайлы OSM не берёт.
        map: null,
      },
      entities: planned.map(savedSummary),
    };
  }

  /**
   * Импорт одной сущности; ключ тела, если есть, равен адресу. Сверка `expected` — по сущности.
   * `within` — запись вызывающего в той же транзакции после записи сущности (ход мира `F08-4a`:
   * отметка пункта хода под замком своей строки); отказ в ней откатывает и запись сущности.
   */
  async saveEntity(
    bookVersionId: string,
    key: string,
    dto: UpdateBookWorldEntityDto,
    dryRun: boolean,
    expected: ExpectedRow = {},
    within?: (tx: Prisma.TransactionClient) => Promise<void>,
    geoPass: WorldGeoPass | null = null,
  ): Promise<BookWorldEntitySaveResponseDto> {
    if (!BOOK_WORLD_KEY_REGEX.test(key)) throw notFoundEntity();
    if (dto.key !== undefined && dto.key !== key) {
      throw new BadRequestException([`key: "${dto.key}" in the body is not "${key}" in the path`]);
    }
    if (!dryRun) assertExpectedRowShape(expected);
    const language = await writableVersionLanguage(this.prisma, bookVersionId, dto.language);
    // `language` тела слиянию не мешает: `mergeEntity` читает только поля сущности.
    const input: BookWorldEntityInputDto = { ...dto, key };
    const prefix = () => '';
    const chapters = newChapterCheck();
    const [checked] = await this.plan(this.prisma, bookVersionId, [input], prefix, chapters);
    if (dryRun) {
      return {
        entity: null,
        hasCore: checked.core.hasCore,
        warnings: checked.warnings,
        recountQueued: false,
      };
    }

    const saved = await runInWorldTx(this.prisma, bookVersionId, async (tx, version) => {
      const current = await tx.bookWorldEntity.findUnique({
        where: { bookVersionId_key: { bookVersionId, key } },
        select: { updatedAt: true },
      });
      assertWorldAsExpected(current, expected, 'The entity was changed by another editor');
      await revalidateChapters(tx, bookVersionId, chapters);
      const [p] = await this.plan(tx, bookVersionId, [input], prefix, chapters);
      const now = new Date();
      const written = await writePlanned(
        tx,
        bookVersionId,
        p,
        version,
        now,
        worldMembersReader(tx, bookVersionId),
      );
      if (characterListedMoved(p.existing, written.row)) {
        await relistWorldPairs(tx, bookVersionId, version, now);
      }
      // `recountQueued` — из той же ветки, что ставит очередь (S5): фронт условие R4/S2 не повторяет.
      const recountQueued =
        written.needsRecount && (await markWorldMentionsDirty(tx, bookVersionId));
      const pending = recountQueued || (await isWorldRecountPending(tx, bookVersionId));
      if (within) await within(tx);
      return { row: written.row, planned: p, recountQueued, pending };
    });
    // Точка места — после транзакции (Q2); записанная точка — в ответ, перечитанной строкой.
    // В ответ берётся только колонка `geo` и только если строку после этой записи никто не правил
    // (`updatedAt` тот же: запись точки его не сдвигает) — иначе ответ показал бы чужую правку
    // с чужим `updatedAt`, и следующая запись вкладки прошла бы мимо сверки.
    // Проход хода мира несёт `geoPass` (`F08 | F08-12b` Q3): после отказа Wikidata в нём - без запроса.
    const geoWritten = await this.geo.refresh(
      bookVersionId,
      language,
      placeKeys([saved.planned]),
      geoPass,
    );
    const fresh =
      geoWritten > 0
        ? await this.prisma.bookWorldEntity.findUnique({
            where: { bookVersionId_key: { bookVersionId, key } },
            select: { geo: true, updatedAt: true },
          })
        : null;
    const row =
      fresh && fresh.updatedAt.getTime() === saved.row.updatedAt.getTime()
        ? { ...saved.row, geo: fresh.geo }
        : saved.row;
    // Ручное сохранение: отметка `usage` ключей сущности. Запись хода мира (`within`) ведёт учёт
    // сама (`WorldWriteFields`) - вместе со сводкой черновика, второй пересчёт не нужен.
    if (!within) await this.seoUsage.refreshQuietly(bookVersionId, 'world_entity', [key]);
    return {
      entity: { ...toEntityDto(row), editor: entityEditorOf(row, saved.pending) },
      hasCore: saved.planned.core.hasCore,
      warnings: saved.planned.warnings,
      recountQueued: saved.recountQueued,
    };
  }

  /**
   * Жёсткое удаление (решение арбитра PM-5): была на сайте или публична сейчас — 409
   * `WORLD_ENTITY_PUBLISHED` (скрывается снятием «показывать»); на неё ссылаются — 409
   * `WORLD_ENTITY_REFERENCED`.
   */
  async remove(bookVersionId: string, key: string): Promise<void> {
    if (!BOOK_WORLD_KEY_REGEX.test(key)) throw notFoundEntity();
    await runInWorldTx(this.prisma, bookVersionId, async (tx, version) => {
      const entity = await tx.bookWorldEntity.findUnique({
        where: { bookVersionId_key: { bookVersionId, key } },
        select: { isListed: true, firstPublishedAt: true },
      });
      if (!entity) throw notFoundEntity();
      if (entity.firstPublishedAt || isWorldEntityPublic(entity, version)) {
        throw codedConflict(
          WORLD_ENTITY_PUBLISHED,
          'The entity has been on the site: hide it (isVisible=false) instead of deleting',
        );
      }
      const [others, analysis] = await Promise.all([
        tx.bookWorldEntity.findMany({
          where: { bookVersionId, key: { not: key } },
          select: { key: true, type: true, blocks: true },
          orderBy: { key: 'asc' },
          take: BOOK_WORLD_LIMITS.entities,
        }),
        tx.bookAnalysis.findUnique({ where: { bookVersionId }, select: { characters: true } }),
      ]);
      // Ссылка на ключ, который есть и у героя анализа, после удаления остаётся действительной
      // (`checkWorldRefs` принимает ключи анализа) — удалению она не мешает. Герой ключа пары —
      // только герой мира: его ключ анализа не заменяет (`F08-8c`); кто держит героя — `pairsHolding`,
      // одно правило со сменой типа героя.
      const referring = new Set([
        ...pairsHolding(key, others),
        ...entitiesReferring(key, others, analysisKeysOf(analysis?.characters)),
      ]);
      const referencedBy = others.filter((o) => referring.has(o.key)).map((o) => o.key);
      if (referencedBy.length > 0) {
        throw codedConflict(
          WORLD_ENTITY_REFERENCED,
          `Other entities refer to "${key}": ${referencedBy.join(', ')}`,
          { referencedBy },
        );
      }
      await tx.bookWorldEntity.delete({ where: { bookVersionId_key: { bookVersionId, key } } });
      // Совместное присутствие соседей ссылается на удалённую (Q3).
      await markWorldMentionsDirty(tx, bookVersionId);
    });
    // Строки ключей удалённой сущности остались без страницы (`worldEntityId` снят `SetNull`):
    // пересчёт раздела без ключей снимает их отметку `usage` (решение `F09 | F09-5 круг 1` S8).
    await this.seoUsage.refreshQuietly(bookVersionId, 'world_entity');
  }

  /**
   * «Прочитано» (решение арбитра R5, только `admin`): текста модели нет — 409 `AUTO_TEXT_NONE`;
   * показанный вкладке `autoTextAt` не последний — 409 `WORLD_TEXT_CHANGED`. Ядро не проверяется.
   */
  async markRead(
    bookVersionId: string,
    key: string,
    dto: MarkWorldReadDto,
  ): Promise<BookWorldEntitySummaryDto> {
    if (!BOOK_WORLD_KEY_REGEX.test(key)) throw notFoundEntity();
    const row = await runInWorldTx(this.prisma, bookVersionId, async (tx, version) => {
      const entity = await findEntity(tx, bookVersionId, key);
      if (!entity.autoTextAt) {
        throw codedConflict(AUTO_TEXT_NONE, 'No model text has been written here');
      }
      if (
        dto.autoTextAt === null ||
        entity.autoTextAt.getTime() !== new Date(dto.autoTextAt).getTime()
      ) {
        throw codedConflict(
          WORLD_TEXT_CHANGED,
          'New model text was written after the tab was shown: read it first',
          { current: { autoTextAt: entity.autoTextAt } },
        );
      }
      // Не раньше последнего текста модели: часы другого экземпляра могли уйти вперёд (как `T184`).
      const readAt = new Date(Math.max(Date.now(), entity.autoTextAt.getTime()));
      const row = await updateState(tx, bookVersionId, entity, { readAt }, version);
      if (characterListedMoved(entity, row)) {
        await relistWorldPairs(tx, bookVersionId, version, new Date());
      }
      return row;
    });
    return withEditor(row);
  }

  /** «Показывать» и «индексировать»; хотя бы одна отметка в теле. Текст не меняют (R9). */
  async setFlags(
    bookVersionId: string,
    key: string,
    dto: SetWorldFlagsDto,
  ): Promise<BookWorldEntitySummaryDto> {
    if (!BOOK_WORLD_KEY_REGEX.test(key)) throw notFoundEntity();
    if (dto.isVisible === undefined && dto.isIndexable === undefined) {
      throw new BadRequestException(['isVisible or isIndexable is required']);
    }
    const patch = {
      ...(dto.isVisible !== undefined ? { isVisible: dto.isVisible } : {}),
      ...(dto.isIndexable !== undefined ? { isIndexable: dto.isIndexable } : {}),
    };
    const row = await runInWorldTx(this.prisma, bookVersionId, async (tx, version) => {
      const entity = await findEntity(tx, bookVersionId, key);
      const updated = await updateState(tx, bookVersionId, entity, patch, version);
      if (characterListedMoved(entity, updated)) {
        await relistWorldPairs(tx, bookVersionId, version, new Date());
      }
      return updated;
    });
    return withEditor(row);
  }

  /**
   * Страница читателю: без несошедшихся пунктов, в `coPresence` — только публичные соседи
   * (Q2, Q3). Соседи читаются вторым запросом только по ключам из `coPresence` сущности.
   */
  private async readerEntity(bookVersionId: string, key: string) {
    const row = await this.prisma.bookWorldEntity.findFirst({
      where: { bookVersionId, key, ...WORLD_ENTITY_PUBLIC_WHERE },
      select: BOOK_WORLD_PUBLIC_SELECT,
    });
    if (!row) return null;
    // Публичные соседи — и для `coPresence`, и для героев предмета и события (`characterKeys`,
    // `F08-13a`): ключ героя не на сайте читателю не уходит.
    const neighbours = [
      ...new Set([
        ...coPresenceKeys(row.mentions),
        ...(readStringList(readStoredBlocks(row.blocks).characterKeys) ?? []),
      ]),
    ];
    // Темы анализа — только типу с темами (решение `F08 | F08-13a` R1): читателю ключи тем текущего
    // анализа, и только публичного — у анализа без ядра страницы нет (шлюз `BookAnalysisService`).
    const [listed, analysis] = await Promise.all([
      neighbours.length === 0
        ? ([] as { key: string }[])
        : this.prisma.bookWorldEntity.findMany({
            where: { bookVersionId, key: { in: neighbours }, ...WORLD_ENTITY_PUBLIC_WHERE },
            select: { key: true },
            take: BOOK_WORLD_LIMITS.entities,
          }),
      worldTypeHasBlock(row.type, 'themeKeys')
        ? this.prisma.bookAnalysis.findUnique({
            where: { bookVersionId },
            select: { themes: true, hasCore: true },
          })
        : null,
    ]);
    return toEntityDto(row, {
      visibleKeys: new Set(listed.map((r) => r.key)),
      themeKeys: analysis?.hasCore ? analysisKeysOf(analysis.themes) : new Set<string>(),
    });
  }

  /**
   * Слияние и проверки сущностей тела — на слитом наборе версии: имя (R7), ссылки, предел
   * сущностей версии, главы версии (R4) и дословность цитат в своей главе (R8). Ошибки — одним 400
   * с путями полей; затем ядро и предупреждения `core_incomplete`. Главы — через `chapters`:
   * второй вызов (в транзакции) читает только то, чего не видел первый.
   */
  private async plan(
    client: Prisma.TransactionClient,
    bookVersionId: string,
    inputs: readonly BookWorldEntityInputDto[],
    prefix: (i: number) => string,
    chapters: ChapterCheck,
  ): Promise<PlannedEntity[]> {
    const pairKeys = inputs.flatMap((i) => (i.type === 'pair' ? (pairMembers(i.key) ?? []) : []));
    const [existingRows, versionKeys, analysis, memberMentions] = await Promise.all([
      client.bookWorldEntity.findMany({
        where: { bookVersionId, key: { in: inputs.map((i) => i.key) } },
        select: BOOK_WORLD_SELECT,
      }),
      client.bookWorldEntity.findMany({
        where: { bookVersionId },
        select: { key: true, type: true },
        orderBy: { key: 'asc' },
        take: BOOK_WORLD_LIMITS.entities,
      }),
      client.bookAnalysis.findUnique({
        where: { bookVersionId },
        select: { characters: true, themes: true },
      }),
      // Присутствие героев пар тела — вход условия заведения (Q4); без пар не читается.
      savedMentionsOf(client, bookVersionId, pairKeys),
    ]);
    const byKey = new Map(existingRows.map((r) => [r.key, r]));
    const entityKeys = new Set([...versionKeys.map((r) => r.key), ...inputs.map((i) => i.key)]);
    // Тип после записи: пришедший в теле поверх сохранённого.
    const typeOf = new Map<string, string>([
      ...versionKeys.map((r) => [r.key, r.type] as const),
      ...inputs.map((i) => [i.key, i.type] as const),
    ]);
    const characterKeys = new Set(
      [...typeOf].flatMap(([key, type]) => (type === 'character' ? [key] : [])),
    );
    const evidence = pairEvidenceOf(analysis?.characters, memberMentions);
    const errors: WorldRefError[] = [];
    if (entityKeys.size > BOOK_WORLD_LIMITS.entities) {
      errors.push({
        path: 'entities',
        message: `the version would hold ${entityKeys.size} entities, at most ${BOOK_WORLD_LIMITS.entities}`,
      });
    }
    const ctx = {
      entityKeys,
      characterKeys,
      analysisKeys: analysisKeysOf(analysis?.characters),
    };
    const themeKeys = analysisKeysOf(analysis?.themes);

    // Герои, уходящие из героев сменой типа (с `F08-12a` — в место): на них не должны ссылаться
    // другие сущности версии — то же правило, что у отказа удаления (`WORLD_ENTITY_REFERENCED`).
    const leaving: { key: string; path: string }[] = [];
    const merged = inputs.map((input, i) => {
      const row = byKey.get(input.key) ?? null;
      const stored = row ? readStoredEntity(row) : null;
      const entity = mergeEntity(stored, input);
      if (entity.name === null) {
        errors.push({
          path: `${prefix(i)}name`,
          message: row ? 'name cannot be cleared' : 'name is required for a new entity',
        });
      }
      const typeErrors = checkWorldTypeFields(entity, {
        aliasExclusions:
          input.aliasExclusions === undefined
            ? readAliasExclusions(row?.aliasExclusions)
            : compactBlock(input.aliasExclusions),
        aliasChapterExclusions:
          input.aliasChapterExclusions === undefined
            ? readAliasChapterExclusions(row?.aliasChapterExclusions)
            : compactBlock(input.aliasChapterExclusions),
      });
      // Условие заведения — только у новой пары (строки нет или она была не парой; решение арбитра
      // `F08 | F08-8c-1` R1): заведённая пара правится, даже если общих глав стало меньше трети.
      const pairErrors =
        entity.type === 'pair'
          ? checkWorldPair(entity, ctx, row?.type === 'pair' ? null : evidence)
          : [];
      // Герой пары не меняет тип: пара осталась бы с не-героем (как удаление — 409 по `member`).
      if (row?.type === 'character' && entity.type !== 'character') {
        const pairs = pairsHolding(input.key, versionKeys);
        if (pairs.length > 0) {
          errors.push({
            path: `${prefix(i)}type`,
            message: `"${input.key}" is a character of pairs ${pairs.join(', ')}: its type cannot change`,
          });
        }
        leaving.push({ key: input.key, path: `${prefix(i)}type` });
      }
      const keyErrors = checkCharacterKey(entity, row?.type ?? null);
      for (const e of [
        ...keyErrors,
        ...typeErrors,
        ...checkWorldRefs(entity, ctx),
        // Темы — только у предмета; у другого типа поле уже 400 `checkWorldTypeFields`.
        ...(worldTypeHasBlock(entity.type, 'themeKeys')
          ? checkThemeKeys(input.themeKeys, stored?.themeKeys, themeKeys)
          : []),
        ...pairErrors,
      ]) {
        errors.push({ path: `${prefix(i)}${e.path}`, message: e.message });
      }
      // Предел глав на запись (решение арбитра `F08 | F08-8a` п.5) — и после слияния повторов формы:
      // DTO видит записи по одной, а «Simon» и «SIMON» по 500 глав сольются в одну на 1000.
      for (const e of normalizeChapterExclusions(input.aliasChapterExclusions ?? null) ?? []) {
        if (e.chapters.length > BOOK_WORLD_LIMITS.chapterExclusionChapters) {
          errors.push({
            path: `${prefix(i)}aliasChapterExclusions`,
            message: `form "${e.form}" excludes ${e.chapters.length} chapters after merging repeated forms, at most ${BOOK_WORLD_LIMITS.chapterExclusionChapters}`,
          });
        }
      }
      return { row, stored, entity };
    });
    errors.push(
      ...(await referencedTypeChanges(
        client,
        bookVersionId,
        leaving,
        inputs.map((i) => i.key),
        ctx.analysisKeys,
      )),
    );
    errors.push(
      ...(await checkChapters(
        client,
        bookVersionId,
        merged.map((m) => m.entity),
        prefix,
        chapters,
      )),
    );
    throwIfErrors(errors);

    // Присутствие не считается в записи (решение арбитра `F08 | F08-2` R2): ядро — от записанного
    // присутствия, у новой сущности его нет; пересчитает очередь.
    return merged.map(({ row, stored, entity }, i) => {
      const incoming = inputs[i].aliasExclusions;
      const exclusions =
        incoming === undefined
          ? readAliasExclusions(row?.aliasExclusions)
          : ((compactBlock(incoming) as string[] | null) ?? null);
      const incomingChapters = inputs[i].aliasChapterExclusions;
      const chapterExclusions =
        incomingChapters === undefined
          ? readAliasChapterExclusions(row?.aliasChapterExclusions)
          : normalizeChapterExclusions(incomingChapters);
      const mentions = row?.mentions ?? null;
      const core = computeWorldCore({ ...entity, mentions });
      return {
        existing: row,
        merged: entity as StoredWorldEntity & { name: string },
        changed: worldContentChanged(stored, entity),
        edited: worldEntityEdited(stored, entity),
        exclusions,
        chapterExclusions,
        core,
        warnings: core.missing.map((m) => ({
          code: 'core_incomplete' as const,
          path: `${prefix(i)}${m.part}`,
          message: coreMessage(m, entity.type),
        })),
      };
    });
  }
}

/**
 * Главы сущностей (R4, R8): номер не из версии — 400 с путём; цитата не найдена дословно
 * (`findVerbatim`, нормализация общая с ходом анализа) в абзаце своей главы — 400
 * `…quotes.M.text`. Текст читается только у глав, на которые ссылаются ещё не проверенные цитаты.
 */
async function checkChapters(
  client: Prisma.TransactionClient,
  bookVersionId: string,
  entities: readonly StoredWorldEntity[],
  prefix: (i: number) => string,
  cache: ChapterCheck,
): Promise<WorldRefError[]> {
  // Обход пунктов с главой — тот же, что строит 400 и `stale` (`worldChapterItems`): глава любого
  // вида пункта попадает и в чтение номеров, и в сверку.
  const items = entities.flatMap((e) => worldChapterItems(e));
  const unseen = [...new Set(items.map((r) => r.chapter))].filter((n) => !cache.known.has(n));
  if (unseen.length > 0) {
    const found = new Set(
      (
        await client.chapter.findMany({
          where: { bookVersionId, number: { in: unseen } },
          select: { number: true },
        })
      ).map((c) => c.number),
    );
    for (const n of unseen) cache.known.set(n, found.has(n));
  }

  const pending = items.filter(
    (q) =>
      q.kind === 'quotes' &&
      cache.known.get(q.chapter) &&
      !cache.verbatim.has(worldQuoteKey(q.chapter, q.text)),
  );
  // Тексты глав — порциями: в памяти одна порция глав и её индекс абзацев, а не все главы,
  // на которые ссылаются цитаты версии (до `quotes` × `entities` глав).
  const pendingByChapter = new Map<number, typeof pending>();
  for (const q of pending) {
    const list = pendingByChapter.get(q.chapter);
    if (list) list.push(q);
    else pendingByChapter.set(q.chapter, [q]);
  }
  const pendingChapters = [...pendingByChapter.keys()].sort((a, b) => a - b);
  for (let at = 0; at < pendingChapters.length; at += WORLD_QUOTE_CHAPTERS_BATCH) {
    const batch = new Set(pendingChapters.slice(at, at + WORLD_QUOTE_CHAPTERS_BATCH));
    const texts = await chapterTexts(client, bookVersionId, [...batch]);
    for (const c of texts) {
      cache.digest.set(c.number, c.digest);
      const paragraphs = quoteParagraphs(htmlToParagraphs(c.content));
      for (const q of pendingByChapter.get(c.number) ?? []) {
        cache.verbatim.set(worldQuoteKey(q.chapter, q.text), quoteStandsIn(q.text, paragraphs));
      }
    }
    // Глава без строки в выборке (удалена между запросами) — цитата не сверена: не дословна.
    for (const q of pending) {
      if (batch.has(q.chapter) && !cache.verbatim.has(worldQuoteKey(q.chapter, q.text))) {
        cache.verbatim.set(worldQuoteKey(q.chapter, q.text), false);
      }
    }
  }

  const errors: WorldRefError[] = [];
  entities.forEach((entity, i) => {
    const issues = worldChapterIssues(
      entity,
      (n) => cache.known.get(n) === true,
      (n, text) => cache.verbatim.get(worldQuoteKey(n, text)) === true,
    );
    for (const issue of issues) {
      errors.push(
        issue.kind === 'chapter'
          ? {
              path: `${prefix(i)}${issue.item}.${issue.field}`,
              message: `chapter ${issue.chapter} is not in this version`,
            }
          : {
              path: `${prefix(i)}${issue.item}.text`,
              message: `the quote is not found verbatim in chapter ${issue.chapter}`,
            },
      );
    }
  });
  return errors;
}

/**
 * Под замком, перед записью: главы, проверенные до транзакции, перечитываются отпечатком
 * (`md5` текста, без самого текста). Глава удалена или появилась — её номер проверяется заново;
 * текст главы изменился — её цитаты сверяются заново, `checkChapters` дочитает текст. Иначе кэш
 * проверки до транзакции верен и в транзакции.
 */
async function revalidateChapters(
  tx: Prisma.TransactionClient,
  bookVersionId: string,
  cache: ChapterCheck,
): Promise<void> {
  const numbers = [...cache.known.keys()];
  if (numbers.length === 0) return;
  const now = await chapterDigests(tx, bookVersionId, numbers);
  const forget = (n: number) => {
    cache.known.delete(n);
    cache.digest.delete(n);
    for (const key of [...cache.verbatim.keys()]) {
      if (key.startsWith(worldQuoteKey(n, ''))) cache.verbatim.delete(key);
    }
  };
  for (const n of numbers) {
    const changed =
      now.has(n) !== cache.known.get(n) ||
      (cache.digest.has(n) && cache.digest.get(n) !== now.get(n));
    if (changed) forget(n);
  }
}

/**
 * Сверка вкладки для мира книги: как `assertRowAsExpected`, но строки нет, а вкладка видела её
 * `updatedAt` — тоже 409 (сущность удалили; у версии — удалили все). У анализа строка не удаляется.
 */
function assertWorldAsExpected(
  existing: { updatedAt: Date } | null,
  expected: ExpectedRow,
  message: string,
): void {
  if (expected.expectedUpdatedAt !== undefined && existing === null) throw recordChanged(message);
  assertRowAsExpected(existing, expected, message);
}

function throwIfErrors(errors: readonly WorldRefError[]): void {
  if (errors.length > 0) {
    throw new BadRequestException(errors.map((e) => `${e.path}: ${e.message}`));
  }
}

function coreMessage(m: WorldCoreResult['missing'][number], type: string): string {
  if (m.part === 'mentions') {
    return type === 'pair'
      ? 'mentions: no chapter with both characters yet; the page will not be published'
      : 'mentions: the entity is not found in any chapter yet; the page will not be published';
  }
  if (m.need === 1) return `${m.part} is empty; the page will not be published`;
  return `${m.part}: ${m.have} of ${m.need} with a chapter; the page will not be published`;
}

/**
 * Смена типа героя, на которого ссылаются сохранённые сущности вне тела — 400 по пути `type`: ссылки
 * героя ведут только на героев (`checkWorldRefs`), и ссылающийся герой после смены стал бы
 * несохраняемым. Правило ссылающихся — `entitiesReferring`, общее с отказом удаления. Ссылки
 * сущностей самого тела уже отбивает `checkWorldRefs` по типам после записи — второго отказа нет.
 */
async function referencedTypeChanges(
  client: Prisma.TransactionClient,
  bookVersionId: string,
  leaving: readonly { key: string; path: string }[],
  bodyKeys: readonly string[],
  analysisKeys: ReadonlySet<string>,
): Promise<WorldRefError[]> {
  // Ключ героя анализа отношения и реплики держит, а связь предмета и события — нет
  // (`entitiesReferring`): героев анализа здесь не отсеять заранее.
  if (leaving.length === 0) return [];
  const stored = await client.bookWorldEntity.findMany({
    where: { bookVersionId, key: { notIn: [...bodyKeys] } },
    select: { key: true, blocks: true },
    orderBy: { key: 'asc' },
    take: BOOK_WORLD_LIMITS.entities,
  });
  return leaving.flatMap(({ key, path }) => {
    const by = entitiesReferring(key, stored, analysisKeys);
    return by.length > 0
      ? [
          {
            path,
            message: `other entities refer to "${key}" as a character: ${by.join(', ')}; its type cannot change`,
          },
        ]
      : [];
  });
}

/**
 * Сущности тела записи, которым нужна проверка точки (`WorldGeoService.refresh`): места и строки,
 * которые были местами до записи (смена типа снимает прежнюю проверку).
 */
const placeKeys = (planned: readonly PlannedEntity[]) =>
  planned.flatMap((p) =>
    p.merged.type === 'place' || p.existing?.type === 'place' ? [p.merged.key] : [],
  );

function savedSummary(p: PlannedEntity) {
  return {
    key: p.merged.key,
    created: p.existing === null,
    hasCore: p.core.hasCore,
    warnings: p.warnings,
  };
}

function withEditor(row: WorldEditorSummaryRow): BookWorldEntitySummaryDto {
  return { ...toSummary(row), editor: editorOf(row) };
}

/**
 * У героя сменилась публичность — пары версии пересчитываются (`relistWorldPairs`, Q3): герой
 * появился или ушёл с сайта, либо сменил тип. Иначе пары не читаются вовсе.
 */
const characterListedMoved = (
  before: { type: string; isListed: boolean } | null,
  after: { type: string; isListed: boolean },
) =>
  (before?.type === 'character' && before.isListed) !==
  (after.type === 'character' && after.isListed);

/** Ключи элементов списка анализа версии (`characters`, `themes`): только строки `key`. */
function analysisKeysOf(items: Prisma.JsonValue | undefined): Set<string> {
  if (!Array.isArray(items)) return new Set();
  return new Set(items.flatMap((c) => (isRecord(c) && typeof c.key === 'string' ? [c.key] : [])));
}

async function findEntity(
  tx: Prisma.TransactionClient,
  bookVersionId: string,
  key: string,
): Promise<WorldEditorRow> {
  const entity = await tx.bookWorldEntity.findUnique({
    where: { bookVersionId_key: { bookVersionId, key } },
    select: BOOK_WORLD_SELECT,
  });
  if (!entity) throw notFoundEntity();
  return entity;
}

/**
 * Время текста модели при изменившем содержание импорте (R9): не раньше `now` и строго позже
 * прежней отметки «прочитано» — иначе отметка с часов, ушедших вперёд, покрыла бы новый текст.
 */
const autoTextStamp = (now: Date, readAt: Date | null) =>
  new Date(Math.max(now.getTime(), (readAt?.getTime() ?? 0) + 1));

/**
 * Запись сущности тела: блоки, ядро, поля публичности (`worldListedWrite`) и, если содержание
 * изменилось, `autoTextAt` (R9: импорт — текст модели; `readAt` не обнуляется).
 */
async function writePlanned(
  tx: Prisma.TransactionClient,
  bookVersionId: string,
  p: PlannedEntity,
  version: WorldVersionState,
  now: Date,
  membersOf: WorldMembersReader,
): Promise<{ row: WorldEditorRow; needsRecount: boolean }> {
  const state = p.existing ?? {
    isVisible: true,
    readAt: null,
    autoTextAt: null,
    firstPublishedAt: null,
    mentions: null,
    aliasExclusions: null,
    aliasChapterExclusions: null,
  };
  const autoTextAt = p.changed ? autoTextStamp(now, state.readAt) : state.autoTextAt;
  const listed = worldListedWrite(
    {
      ...state,
      autoTextAt,
      type: p.merged.type,
      hasListedMembers: await membersOf(p.merged),
      role: p.merged.role,
      hasCore: p.core.hasCore,
    },
    version,
    now,
  );
  const coreMissing = p.core.missing.map((m) => m.part);
  const exclusionsChanged =
    stableJson(readAliasExclusions(state.aliasExclusions)) !== stableJson(p.exclusions) ||
    stableJson(readAliasChapterExclusions(state.aliasChapterExclusions)) !==
      stableJson(p.chapterExclusions);
  // Ничего не изменилось — ни содержание, ни производные поля: запись не нужна, и `updatedAt`
  // (сверка второй вкладки) не сдвигается от повторного импорта того же JSON.
  if (
    p.existing &&
    !p.edited &&
    !exclusionsChanged &&
    worldDerivedUnchanged(p.existing, { hasCore: p.core.hasCore, coreMissing }, listed)
  ) {
    return { row: p.existing, needsRecount: false };
  }
  const data = {
    ...toEntityWrite(p.merged),
    ...jsonField('aliasExclusions', p.exclusions),
    ...jsonField('aliasChapterExclusions', p.chapterExclusions),
    hasCore: p.core.hasCore,
    coreMissing,
    ...(p.changed ? { autoTextAt } : {}),
    ...listed,
  };
  const row = await (p.existing
    ? tx.bookWorldEntity.update({
        where: { bookVersionId_key: { bookVersionId, key: p.merged.key } },
        data,
        select: BOOK_WORLD_SELECT,
      })
    : tx.bookWorldEntity.create({
        data: { bookVersionId, key: p.merged.key, ...data },
        select: BOOK_WORLD_SELECT,
      }));
  // Вход подсчёта присутствия изменился — очередь пересчёта (решения арбитра R4, S2, S7): новая
  // сущность, тип или итоговые формы поиска (имя, формы имени и исключения вместе). Формы
  // сравниваются без порядка: подсчёт от него не зависит, перестановка форм и исключение формы,
  // которой нет, пересчёт не ставят. Правка цитат, сцен и пути его не ставит: пункты сверены
  // R4/R8 в этой записи, `stale` хранится ключами по содержанию (S1). Исключение — главы сцен
  // события (решение `F08 | F08-13a` R3): они вход его глав (`eventMentions`); смена их набора
  // ставит пересчёт, правка текста, названия и порядка сцен — нет.
  const after = {
    ...p.merged,
    aliasExclusions: p.exclusions,
    aliasChapterExclusions: p.chapterExclusions,
  };
  const needsRecount =
    !p.existing ||
    p.existing.type !== p.merged.type ||
    stableJson(searchInput(worldMentionSourceOf(p.existing))) !== stableJson(searchInput(after)) ||
    (p.merged.type === 'event' &&
      stableJson(eventSceneChapters(readStoredEntity(p.existing).scenes)) !==
        stableJson(eventSceneChapters(p.merged.scenes)));
  return { row, needsRecount };
}

/**
 * Итоговый вход поиска без порядка — только для сравнения «вход подсчёта изменился» (S7): формы
 * и действующие исключения глав у них (`F08-8a`); запись о форме, которой нет, его не меняет.
 */
const searchInput = (entity: Parameters<typeof mentionForms>[0]) => ({
  forms: [...mentionForms(entity)].sort(),
  chapterExclusions: activeChapterExclusions(entity),
});

/**
 * Отметки без смены текста: ядро пересчитывается от сохранённых блоков и присутствия (его пишет
 * не эта ручка), `isListed` и `firstPublishedAt` — заново; `autoTextAt` не трогается (R9).
 */
async function updateState(
  tx: Prisma.TransactionClient,
  bookVersionId: string,
  entity: WorldEditorRow,
  patch: { readAt?: Date; isVisible?: boolean; isIndexable?: boolean },
  version: WorldVersionState,
): Promise<WorldEditorRow> {
  const core = computeWorldCore({ ...readStoredEntity(entity), mentions: entity.mentions });
  const listed = worldListedWrite(
    {
      ...entity,
      ...patch,
      hasListedMembers: await worldMembersReader(tx, bookVersionId)(entity),
      hasCore: core.hasCore,
    },
    version,
    new Date(),
  );
  return tx.bookWorldEntity.update({
    where: { bookVersionId_key: { bookVersionId, key: entity.key } },
    data: {
      ...patch,
      hasCore: core.hasCore,
      coreMissing: core.missing.map((m) => m.part),
      ...listed,
      // Отметки — не правка сущности (решение арбитра R6): сверка вкладки `expectedUpdatedAt`
      // не должна краснеть от чужого «прочитано» или флага. Явное значение Prisma не перезаписывает.
      updatedAt: entity.updatedAt,
    },
    select: BOOK_WORLD_SELECT,
  });
}
