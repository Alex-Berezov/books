import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, SeoIntent, SeoTarget } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { parseJsonStringArray } from '../../shared/prisma/json-string-array.util';
import { readerNameForms } from '../book-world/book-world-data';
import type { AddSeoKeywordDto } from './dto/add-seo-keyword.dto';
import type { BulkSeoKeywordsDto } from './dto/bulk-seo-keywords.dto';
import { SEO_CORE_LIMITS, type UpdateSeoKeywordDto } from './dto/update-seo-keyword.dto';
import type {
  SeoBulkResponseDto,
  SeoCoreResponseDto,
  SeoCoreSectionDto,
  SeoKeywordDto,
} from './dto/seo-core-response.dto';
import { SEO_LEXICONS } from './lexicon';
import { toSeoCsv, type SeoCsvRow } from './seo-csv';
import {
  compareSeoVolume,
  distributeSeoCore,
  intentForTarget,
  SEO_EXCLUDE_EDITOR,
  type SeoDistributeContext,
  type SeoPlacement,
} from './seo-distribute';
import { cleanSeoPhrase, normalizeSeoPhrase } from './seo-normalize';
import { seedSeoCandidates } from './seo-seed';

/** Потолок строк ядра одной версии: выборки собираются в память целиком. */
export const SEO_CORE_MAX_KEYWORDS = 5000;
/** Потолок сущностей мира версии в затравке и правиле 2. */
const SEO_CORE_MAX_ENTITIES = 500;
/**
 * Транзакции затравки и группового действия: затравка на тысячах строк не укладывается в 5 с
 * по умолчанию, а групповое действие ждёт её блокировок строк (L-020).
 */
const SEO_CORE_TX = { timeout: 30_000, maxWait: 10_000 };

/** Разделы в порядке таблицы `product.md` §1 — порядок enum в схеме; новый раздел не потеряется. */
export const SEO_TARGET_ORDER: readonly SeoTarget[] = Object.values(SeoTarget);

const KEYWORD_SELECT = {
  id: true,
  phrase: true,
  normalized: true,
  target: true,
  intent: true,
  origin: true,
  volume: true,
  volumeCheckedAt: true,
  tier: true,
  excludeReason: true,
  gscImpressions: true,
  gscClicks: true,
  gscPosition: true,
  editorLocked: true,
  worldEntity: { select: { id: true, key: true, name: true } },
} satisfies Prisma.SeoKeywordSelect;

type KeywordRow = Prisma.SeoKeywordGetPayload<{ select: typeof KEYWORD_SELECT }>;

interface Placement {
  target: SeoTarget;
  worldEntityId: string | null;
  excludeReason: string | null;
}

/**
 * SEO-ядро версии (F09-1): чтение для вкладки «SEO», затравка шаблонами с раскладкой правилами
 * кода, ручные правки редактора и выгрузка CSV. Модели и провайдеров здесь нет (`F09-3`, `F09-4`).
 * Публичных ручек нет (U3): ядро читают только админские ручки этого модуля.
 */
@Injectable()
export class SeoCoreService {
  constructor(private readonly prisma: PrismaService) {}

  async get(versionId: string): Promise<SeoCoreResponseDto> {
    await this.requireVersion(versionId);
    return this.view(versionId);
  }

  /**
   * Затравка (`product.md` §3 п.1, §4): новые фразы шаблонов добавляются, а все строки без
   * `editorLocked` раскладываются заново (решение арбитра `F09 | F09-1` п.5). Закреплённые строки
   * не меняются. Повторный вызов без новых данных ничего не меняет.
   */
  async seed(versionId: string): Promise<SeoCoreResponseDto> {
    const { ctx, title, altTitles, author, heroes } = await this.context(versionId);
    const candidates = seedSeoCandidates(ctx.lexicon, title, author, heroes, altTitles);
    await this.prisma.$transaction(async (tx) => {
      const core = await this.ensureCore(tx, versionId);
      const existing = await tx.seoKeyword.findMany({
        where: { coreId: core.id },
        select: {
          id: true,
          normalized: true,
          volume: true,
          tier: true,
          editorLocked: true,
          target: true,
          intent: true,
          worldEntityId: true,
          excludeReason: true,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: SEO_CORE_MAX_KEYWORDS,
      });
      const known = new Set(existing.map((row) => row.normalized));
      const fresh = candidates
        .filter((c) => !known.has(c.normalized))
        .slice(0, Math.max(0, SEO_CORE_MAX_KEYWORDS - existing.length));
      const unlocked = existing.filter((row) => !row.editorLocked);
      const lockedMeta = existing.filter(
        (row) => row.editorLocked && row.target === 'main_meta',
      ).length;
      const placed = distributeSeoCore(
        [
          ...unlocked.map((row) => ({
            normalized: row.normalized,
            volume: row.volume,
            tier: row.tier,
          })),
          ...fresh.map((c) => ({ normalized: c.normalized, volume: null, tier: null })),
        ],
        ctx,
        lockedMeta,
      );
      // Перераскладка группами по месту: одна запись на группу, а не на строку (L-020). Условие
      // `editorLocked: false` — строку, закреплённую редактором после чтения, затравка не трогает.
      const groups = new Map<string, { data: SeoPlacement; ids: string[] }>();
      for (const [index, row] of unlocked.entries()) {
        const p = placed[index];
        if (
          p.target === row.target &&
          p.intent === row.intent &&
          p.worldEntityId === row.worldEntityId &&
          p.excludeReason === row.excludeReason
        ) {
          continue;
        }
        const key = JSON.stringify([p.target, p.intent, p.worldEntityId, p.excludeReason]);
        const group = groups.get(key) ?? { data: p, ids: [] };
        group.ids.push(row.id);
        groups.set(key, group);
      }
      for (const { data, ids } of groups.values()) {
        await tx.seoKeyword.updateMany({
          where: { id: { in: ids }, editorLocked: false },
          data,
        });
      }
      if (fresh.length > 0) {
        await tx.seoKeyword.createMany({
          data: fresh.map((c, i) => ({
            coreId: core.id,
            phrase: c.phrase,
            normalized: c.normalized,
            origin: 'template' as const,
            ...placed[unlocked.length + i],
          })),
          skipDuplicates: true,
        });
      }
      await tx.seoCore.update({ where: { id: core.id }, data: { builtAt: new Date() } });
    }, SEO_CORE_TX);
    return this.view(versionId);
  }

  /** Ручное добавление: `origin: manual`, закреплено; намерение — по разделу (`intentForTarget`). */
  async add(versionId: string, dto: AddSeoKeywordDto): Promise<SeoKeywordDto> {
    const normalized = normalizeSeoPhrase(dto.phrase);
    if (normalized === '') throw new BadRequestException('phrase is empty after normalization');
    const { ctx } = await this.context(versionId);
    const placement = await this.placement(versionId, dto);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const core = await this.ensureCore(tx, versionId);
        const size = await tx.seoKeyword.count({ where: { coreId: core.id } });
        if (size >= SEO_CORE_MAX_KEYWORDS) {
          throw new ConflictException(
            `The SEO core of the version is full (${SEO_CORE_MAX_KEYWORDS} keywords)`,
          );
        }
        const row = await tx.seoKeyword.create({
          data: {
            coreId: core.id,
            phrase: cleanSeoPhrase(dto.phrase),
            normalized,
            origin: 'manual',
            intent: intentForTarget(normalized, placement.target, ctx),
            editorLocked: true,
            ...placement,
          },
          select: KEYWORD_SELECT,
        });
        return toKeywordDto(row);
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('This phrase is already in the SEO core of the version');
      }
      throw e;
    }
  }

  /** Перенос, исключение, возврат из исключённых: строка закрепляется, намерение — по разделу. */
  async update(keywordId: string, dto: UpdateSeoKeywordDto): Promise<SeoKeywordDto> {
    const row = await this.prisma.seoKeyword.findUnique({
      where: { id: keywordId },
      select: {
        normalized: true,
        target: true,
        excludeReason: true,
        core: { select: { bookVersionId: true } },
      },
    });
    if (!row) throw new NotFoundException('SEO keyword not found');
    const versionId = row.core.bookVersionId;
    const { ctx } = await this.context(versionId);
    const placement = await this.placement(versionId, dto);
    const keepReason = keepsExcludeReason(dto, row.target);
    try {
      const updated = await this.prisma.seoKeyword.update({
        where: { id: keywordId },
        data: {
          ...placement,
          ...(keepReason ? { excludeReason: row.excludeReason } : {}),
          intent: intentForTarget(row.normalized, placement.target, ctx),
          editorLocked: true,
        },
        select: KEYWORD_SELECT,
      });
      return toKeywordDto(updated);
    } catch (e) {
      // Строку удалили между чтением и записью (каскад от версии): 404, а не 500.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
        throw new NotFoundException('SEO keyword not found');
      }
      throw e;
    }
  }

  /** Групповой перенос или исключение: все `ids` обязаны быть запросами этой версии. */
  async bulk(versionId: string, dto: BulkSeoKeywordsDto): Promise<SeoBulkResponseDto> {
    const { ctx } = await this.context(versionId);
    const placement = await this.placement(versionId, dto);
    // id в базе — текст в нижнем регистре: `@IsUUID` пропускает и верхний (иначе ложный 404).
    const wanted = [...new Set(dto.ids.map((id) => id.toLowerCase()))];
    const where = { id: { in: wanted }, core: { bookVersionId: versionId } };
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.seoKeyword.findMany({
        where,
        select: { id: true, normalized: true, target: true },
        take: SEO_CORE_LIMITS.bulkIds,
      });
      if (rows.length !== wanted.length) {
        throw new NotFoundException('Some keywords are not in the SEO core of this version');
      }
      // Ключ группы — намерение и «оставить свою причину исключения» (уже исключённые строки
      // без явной причины в теле не теряют `piracy` / `no_reader`).
      const groups = new Map<string, { intent: SeoIntent; keepReason: boolean; ids: string[] }>();
      for (const row of rows) {
        const intent = intentForTarget(row.normalized, placement.target, ctx);
        const keepReason = keepsExcludeReason(dto, row.target);
        const key = `${intent}:${keepReason}`;
        const group = groups.get(key) ?? { intent, keepReason, ids: [] };
        group.ids.push(row.id);
        groups.set(key, group);
      }
      let updated = 0;
      for (const { intent, keepReason, ids } of groups.values()) {
        const { excludeReason, ...rest } = placement;
        const { count } = await tx.seoKeyword.updateMany({
          where: { id: { in: ids } },
          data: { ...rest, ...(keepReason ? {} : { excludeReason }), intent, editorLocked: true },
        });
        updated += count;
      }
      return { updated };
    }, SEO_CORE_TX);
  }

  async exportCsv(versionId: string): Promise<{ fileName: string; csv: string }> {
    const version = await this.requireVersion(versionId);
    const core = await this.view(versionId);
    const rows: SeoCsvRow[] = core.sections.flatMap((section) =>
      section.keywords.map((k) => ({
        phrase: k.phrase,
        target: k.target,
        entity: k.entity?.key ?? null,
        volume: k.volume,
        tier: k.tier,
        intent: k.intent,
        exclude_reason: k.excludeReason,
      })),
    );
    return { fileName: `seo-core-${version.language}-${versionId}.csv`, csv: toSeoCsv(rows) };
  }

  /** Ядро версии: создаётся при первой записи. */
  private ensureCore(tx: Prisma.TransactionClient, versionId: string) {
    return tx.seoCore.upsert({
      where: { bookVersionId: versionId },
      create: { bookVersionId: versionId },
      update: {},
      select: { id: true },
    });
  }

  private async requireVersion(versionId: string) {
    const version = await this.prisma.bookVersion.findUnique({
      where: { id: versionId },
      select: { id: true, language: true },
    });
    if (!version) throw new NotFoundException('Book version not found');
    return version;
  }

  /** Данные правил: словарь языка, название, автор, читалка, формы имён сущностей мира. */
  private async context(versionId: string) {
    const version = await this.prisma.bookVersion.findUnique({
      where: { id: versionId },
      select: {
        language: true,
        title: true,
        alternativeTitles: true,
        author: true,
        type: true,
        chapters: { select: { id: true }, take: 1 },
        worldEntities: {
          select: {
            id: true,
            type: true,
            key: true,
            name: true,
            aliases: true,
            aliasExclusions: true,
          },
          orderBy: { key: 'asc' },
          take: SEO_CORE_MAX_ENTITIES,
        },
      },
    });
    if (!version) throw new NotFoundException('Book version not found');
    const altTitles = (parseJsonStringArray(version.alternativeTitles) ?? [])
      .map((t) => t.trim())
      .filter((t) => normalizeSeoPhrase(t) !== '');
    const entities = version.worldEntities.map((e) => ({
      id: e.id,
      type: e.type,
      name: e.name,
      forms: [...new Set(readerNameForms(e).map(normalizeSeoPhrase))].filter((f) => f !== ''),
    }));
    const ctx: SeoDistributeContext = {
      lexicon: SEO_LEXICONS[version.language],
      title: normalizeSeoPhrase(version.title),
      altTitles: altTitles.map(normalizeSeoPhrase),
      author: normalizeSeoPhrase(version.author),
      hasReader: version.type === 'text' && version.chapters.length > 0,
      entities: entities.map(({ id, forms }) => ({ id, forms })),
    };
    return {
      ctx,
      title: version.title,
      author: version.author,
      altTitles,
      // Шаблоны `{n}` — про героя (`product.md` §3 п.1): только `character`, и только с именем
      // среди форм `readerNameForms`: то, что правило 2 не узнает как форму, в шаблон не идёт.
      heroes: entities
        .filter((e) => e.type === 'character' && e.forms.includes(normalizeSeoPhrase(e.name)))
        .map((e) => ({ name: e.name })),
    };
  }

  /** Раздел, сущность и причина из тела ручки: сущность — только этой версии (404 иначе). */
  private async placement(versionId: string, dto: UpdateSeoKeywordDto): Promise<Placement> {
    if (dto.target === 'excluded') {
      const reason = dto.excludeReason?.trim();
      return {
        target: 'excluded',
        worldEntityId: null,
        excludeReason: reason ? reason : SEO_EXCLUDE_EDITOR,
      };
    }
    if (dto.target !== 'world_entity') {
      return { target: dto.target, worldEntityId: null, excludeReason: null };
    }
    if (!dto.entityKey) throw new BadRequestException('entityKey is required for world_entity');
    const entity = await this.prisma.bookWorldEntity.findUnique({
      where: { bookVersionId_key: { bookVersionId: versionId, key: dto.entityKey } },
      select: { id: true },
    });
    if (!entity) throw new NotFoundException('World entity not found in this version');
    return { target: 'world_entity', worldEntityId: entity.id, excludeReason: null };
  }

  private async view(versionId: string): Promise<SeoCoreResponseDto> {
    const core = await this.prisma.seoCore.findUnique({
      where: { bookVersionId: versionId },
      select: {
        builtAt: true,
        volumeSource: true,
        lastCostUsd: true,
        gscSyncedAt: true,
        keywords: {
          select: KEYWORD_SELECT,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: SEO_CORE_MAX_KEYWORDS,
        },
      },
    });
    const keywords = (core?.keywords ?? []).map(toKeywordDto).sort(compareKeywords);
    const sections: SeoCoreSectionDto[] = SEO_TARGET_ORDER.map((target) => ({
      target,
      keywords: keywords.filter((k) => k.target === target),
    }));
    return {
      versionId,
      builtAt: core?.builtAt ?? null,
      volumeSource: core?.volumeSource ?? null,
      lastCostUsd: core?.lastCostUsd == null ? null : Number(core.lastCostUsd),
      gscSyncedAt: core?.gscSyncedAt ?? null,
      total: keywords.length,
      sections,
    };
  }
}

/**
 * Исключение без явной причины строки, которая уже исключена: своя причина (`piracy`,
 * `no_reader`) остаётся, а не затирается на `editor`.
 */
function keepsExcludeReason(dto: UpdateSeoKeywordDto, current: SeoTarget): boolean {
  return dto.target === 'excluded' && !dto.excludeReason?.trim() && current === 'excluded';
}

/** Строка `world_entity`, чья сущность удалена (SetNull), читается как `world` (п.13). */
function toKeywordDto(row: KeywordRow): SeoKeywordDto {
  const orphan = row.target === 'world_entity' && row.worldEntity === null;
  return {
    id: row.id,
    phrase: row.phrase,
    target: orphan ? 'world' : row.target,
    entity: row.worldEntity,
    intent: row.intent,
    origin: row.origin,
    volume: row.volume,
    volumeCheckedAt: row.volumeCheckedAt,
    tier: row.tier,
    excludeReason: row.excludeReason,
    gscImpressions: row.gscImpressions,
    gscClicks: row.gscClicks,
    gscPosition: row.gscPosition == null ? null : Number(row.gscPosition),
    editorLocked: row.editorLocked,
  };
}

/** `product.md` §5: порядок по частоте (`compareSeoVolume`, тот же, что у пятёрки meta), затем фраза. */
function compareKeywords(a: SeoKeywordDto, b: SeoKeywordDto): number {
  return compareSeoVolume(a, b) || a.phrase.localeCompare(b.phrase);
}
