import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  Language,
  Prisma,
  SeoIntent,
  SeoKeywordOrigin,
  SeoTarget,
  SeoVolumeTier,
  WorldEntityType,
} from '@prisma/client';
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
  type SeoModelVerdict,
  type SeoPlacement,
} from './seo-distribute';
import { cleanSeoPhrase, normalizeSeoPhrase } from './seo-normalize';
import { seedSeoCandidates, type SeoSeedCandidate } from './seo-seed';

/** Потолок строк ядра одной версии: выборки собираются в память целиком. */
export const SEO_CORE_MAX_KEYWORDS = 5000;
/** Потолок сущностей мира версии в затравке и правиле 2. */
const SEO_CORE_MAX_ENTITIES = 500;
/**
 * Транзакции записи сборки и группового действия: запись тысяч строк не укладывается в 5 с
 * по умолчанию, а групповое действие ждёт замка ядра (L-020).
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
  noPage: true,
  worldEntity: { select: { id: true, key: true, name: true } },
} satisfies Prisma.SeoKeywordSelect;

type KeywordRow = Prisma.SeoKeywordGetPayload<{ select: typeof KEYWORD_SELECT }>;

type Placement = Omit<SeoPlacement, 'intent'>;

/** Сущность мира версии во входе сборки: ключ для ответа модели, видимость — «нет страницы» (Q5). */
export interface SeoBuildEntity {
  id: string;
  key: string;
  type: WorldEntityType;
  name: string;
  visible: boolean;
}

/** Данные версии для сборки ядра (`F09-3`): правила, затравка и вход модели. */
export interface SeoBuildInput {
  language: Language;
  ctx: SeoDistributeContext;
  title: string;
  author: string;
  altTitles: string[];
  year: number | null;
  entities: SeoBuildEntity[];
  /** Кандидаты затравки шаблонами (шаг 1). */
  templates: SeoSeedCandidate[];
}

/**
 * Ход, который пишет ядро (`F09-3`): `owns` — ход ещё строится этой операцией (до замка ядра);
 * `onWritten` — отметка шага хода в той же транзакции, что запись ядра (обрыв между ними иначе давал
 * повтор с «записано 0», ревью F09-3 круг 2).
 */
export interface SeoBuildRunHooks {
  owns?: (tx: Prisma.TransactionClient) => Promise<boolean>;
  onWritten?: (tx: Prisma.TransactionClient, written: number) => Promise<void>;
}

/** Строка, которую принёс ход сборки (шаги 1–5), для записи шагом 6. */
export interface SeoBuildRow {
  phrase: string;
  normalized: string;
  origin: SeoKeywordOrigin;
  tier: SeoVolumeTier | null;
  model: SeoModelVerdict | null;
}

/**
 * Замок ядра версии (`L-019`, решение `F09 | F09-3` Q10): ядро создаётся при первой записи, его строка
 * берётся `FOR UPDATE` первым шагом каждого писателя — ручное добавление, правка, групповое действие
 * и запись сборки. Потолок строк и закреплённые строки `main_meta` читаются уже под замком: два
 * параллельных писателя встают в очередь, а не считают по одному снимку.
 */
async function lockSeoCore(
  tx: Prisma.TransactionClient,
  versionId: string,
): Promise<{ id: string }> {
  const core = await tx.seoCore.upsert({
    where: { bookVersionId: versionId },
    create: { bookVersionId: versionId },
    update: {},
    select: { id: true },
  });
  await tx.$queryRaw`SELECT "id" FROM "SeoCore" WHERE "id" = ${core.id} FOR UPDATE`;
  return core;
}

/**
 * SEO-ядро версии (F09): чтение для вкладки «SEO», запись сборки (ход `F09-3` — затравка шаблонами,
 * модель, раскладка правилами кода), ручные правки редактора и выгрузка CSV. Провайдеров здесь нет
 * (`F09-4`). Публичных ручек нет (U3): ядро читают только админские ручки этого модуля.
 */
@Injectable()
export class SeoCoreService {
  constructor(private readonly prisma: PrismaService) {}

  async get(versionId: string): Promise<SeoCoreResponseDto> {
    await this.requireVersion(versionId);
    return this.view(versionId);
  }

  /** Данные сборки: правила, затравка шаблонами (`product.md` §3 п.1) и вход модели. */
  async buildInput(versionId: string): Promise<SeoBuildInput> {
    const data = await this.context(versionId);
    return {
      ...data,
      templates: seedSeoCandidates(
        data.ctx.lexicon,
        data.title,
        data.author,
        data.heroes,
        data.altTitles,
      ),
    };
  }

  /**
   * Запись сборки (`tech.md` §4 шаг 6, `product.md` §3): одна транзакция под замком ядра. Новые фразы
   * добавляются, все строки без `editorLocked` раскладываются заново — с ответом модели, если фраза
   * была в этой сборке; закреплённые не меняются. Пятёрку `main_meta` выбирает код, закреплённые
   * строки `main_meta` занимают её места. `builtAt`, `volumeSource = estimate`, `lastCostUsd`.
   *
   * `owns` — проверка вызывающего в той же транзакции до замка ядра (ход ещё строится этой
   * операцией): отменённый ход ядро не пишет — `null`, ничего не записано. Иначе — число записанных
   * строк: новых и незакреплённых с новым местом или группой частоты. Сущность из ответа
   * модели или правил, которую удалили или скрыли за время хода, сверяется под замком: такая
   * строка уходит в `world` с «нет страницы», а не падает на внешнем ключе (решение `F09 | F09-3` Q5).
   */
  async writeBuild(
    versionId: string,
    rows: readonly SeoBuildRow[],
    costUsd: Prisma.Decimal,
    run: SeoBuildRunHooks = {},
  ): Promise<number | null> {
    const { ctx } = await this.context(versionId);
    const built = new Map(rows.map((row) => [row.normalized, row] as const));
    return this.prisma.$transaction(async (tx) => {
      if (run.owns && !(await run.owns(tx))) return null;
      const core = await lockSeoCore(tx, versionId);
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
          noPage: true,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: SEO_CORE_MAX_KEYWORDS,
      });
      const known = new Set(existing.map((row) => row.normalized));
      const fresh = [...built.values()]
        .filter((row) => !known.has(row.normalized))
        .slice(0, Math.max(0, SEO_CORE_MAX_KEYWORDS - existing.length));
      const unlocked = existing.filter((row) => !row.editorLocked);
      const lockedMeta = existing.filter(
        (row) => row.editorLocked && row.target === 'main_meta',
      ).length;
      // Строка прошлой сборки, которой нет в этой или которую модель не размечала (пиратская),
      // держит свою группу частоты; измеренная частота (`volume`) главнее оценки модели (`product.md` §2).
      const unlockedInput = unlocked.map((row) => {
        const fromBuild = built.get(row.normalized);
        return {
          normalized: row.normalized,
          volume: row.volume,
          tier: row.volume === null ? (fromBuild?.tier ?? row.tier) : row.tier,
          model: fromBuild?.model ?? null,
        };
      });
      const placed = distributeSeoCore(
        [
          ...unlockedInput,
          ...fresh.map((row) => ({
            normalized: row.normalized,
            volume: null,
            tier: row.tier,
            model: row.model,
          })),
        ],
        ctx,
        lockedMeta,
      );
      // Сущности, на которые ссылается раскладка, сверяются под замком ядра по своим id (не по выборке
      // с пределом: у версии больше 500 сущностей живая не должна выпасть, ревью F09-3 круг 2).
      const referenced = [
        ...new Set(placed.flatMap((p) => (p.worldEntityId === null ? [] : [p.worldEntityId]))),
      ];
      const visible = new Set(
        referenced.length === 0
          ? []
          : (
              await tx.bookWorldEntity.findMany({
                where: { id: { in: referenced }, bookVersionId: versionId, isVisible: true },
                select: { id: true },
              })
            ).map((e) => e.id),
      );
      const live = placed.map((place) => withLiveEntity(place, visible));
      // Перераскладка группами по месту: одна запись на группу, а не на строку (L-020). Условие
      // `editorLocked: false` — строку, закреплённую редактором после чтения, сборка не трогает.
      const groups = new Map<
        string,
        { data: SeoPlacement & { tier: SeoVolumeTier | null }; ids: string[] }
      >();
      for (const [index, row] of unlocked.entries()) {
        const place = live[index];
        const tier = unlockedInput[index].tier;
        if (
          place.target === row.target &&
          place.intent === row.intent &&
          place.worldEntityId === row.worldEntityId &&
          place.excludeReason === row.excludeReason &&
          place.noPage === row.noPage &&
          tier === row.tier
        ) {
          continue;
        }
        const key = JSON.stringify([
          place.target,
          place.intent,
          place.worldEntityId,
          place.excludeReason,
          place.noPage,
          tier,
        ]);
        const group = groups.get(key) ?? { data: { ...place, tier }, ids: [] };
        group.ids.push(row.id);
        groups.set(key, group);
      }
      for (const { data, ids } of groups.values()) {
        await tx.seoKeyword.updateMany({ where: { id: { in: ids }, editorLocked: false }, data });
      }
      let created = 0;
      if (fresh.length > 0) {
        ({ count: created } = await tx.seoKeyword.createMany({
          data: fresh.map((row, i) => ({
            coreId: core.id,
            phrase: row.phrase,
            normalized: row.normalized,
            origin: row.origin,
            tier: row.tier,
            ...live[unlocked.length + i],
          })),
          skipDuplicates: true,
        }));
      }
      await tx.seoCore.update({
        where: { id: core.id },
        data: { builtAt: new Date(), volumeSource: 'estimate', lastCostUsd: costUsd },
      });
      // Записано: новые строки (без пропущенных дублей) и незакреплённые, чьё место или группа
      // частоты сменились. Ход отмечает свой шаг в этой же транзакции (`onWritten`).
      const written = created + [...groups.values()].reduce((sum, g) => sum + g.ids.length, 0);
      if (run.onWritten) await run.onWritten(tx, written);
      return written;
    }, SEO_CORE_TX);
  }

  /** Ручное добавление: `origin: manual`, закреплено; намерение — по разделу (`intentForTarget`). */
  async add(versionId: string, dto: AddSeoKeywordDto): Promise<SeoKeywordDto> {
    const normalized = normalizeSeoPhrase(dto.phrase);
    if (normalized === '') throw new BadRequestException('phrase is empty after normalization');
    const { ctx } = await this.context(versionId);
    const placement = await this.placement(versionId, dto);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const core = await lockSeoCore(tx, versionId);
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
      }, SEO_CORE_TX);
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
      select: { core: { select: { bookVersionId: true } } },
    });
    if (!row) throw new NotFoundException('SEO keyword not found');
    const versionId = row.core.bookVersionId;
    const { ctx } = await this.context(versionId);
    const placement = await this.placement(versionId, dto);
    return this.prisma.$transaction(async (tx) => {
      // Под замком ядра: сборка, пишущая ядро, не перекладывает строку между чтением и записью.
      await lockSeoCore(tx, versionId);
      const current = await tx.seoKeyword.findUnique({
        where: { id: keywordId },
        select: { normalized: true, target: true, excludeReason: true },
      });
      // Строку удалили между чтением и записью (каскад от версии): 404, а не 500.
      if (!current) throw new NotFoundException('SEO keyword not found');
      const keepReason = keepsExcludeReason(dto, current.target);
      const updated = await tx.seoKeyword.update({
        where: { id: keywordId },
        data: {
          ...placement,
          ...(keepReason ? { excludeReason: current.excludeReason } : {}),
          intent: intentForTarget(current.normalized, placement.target, ctx),
          editorLocked: true,
        },
        select: KEYWORD_SELECT,
      });
      return toKeywordDto(updated);
    }, SEO_CORE_TX);
  }

  /** Групповой перенос или исключение: все `ids` обязаны быть запросами этой версии. */
  async bulk(versionId: string, dto: BulkSeoKeywordsDto): Promise<SeoBulkResponseDto> {
    const { ctx } = await this.context(versionId);
    const placement = await this.placement(versionId, dto);
    // id в базе — текст в нижнем регистре: `@IsUUID` пропускает и верхний (иначе ложный 404).
    const wanted = [...new Set(dto.ids.map((id) => id.toLowerCase()))];
    const where = { id: { in: wanted }, core: { bookVersionId: versionId } };
    return this.prisma.$transaction(async (tx) => {
      await lockSeoCore(tx, versionId);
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
        firstPublishedYear: true,
        chapters: { select: { id: true }, take: 1 },
        worldEntities: {
          select: {
            id: true,
            type: true,
            key: true,
            name: true,
            aliases: true,
            aliasExclusions: true,
            isVisible: true,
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
      key: e.key,
      type: e.type,
      name: e.name,
      visible: e.isVisible,
      forms: [...new Set(readerNameForms(e).map(normalizeSeoPhrase))].filter((f) => f !== ''),
    }));
    const visible = entities.filter((e) => e.visible);
    const ctx: SeoDistributeContext = {
      lexicon: SEO_LEXICONS[version.language],
      title: normalizeSeoPhrase(version.title),
      altTitles: altTitles.map(normalizeSeoPhrase),
      author: normalizeSeoPhrase(version.author),
      hasReader: version.type === 'text' && version.chapters.length > 0,
      entities: visible.map(({ id, forms }) => ({ id, forms })),
      // Скрытая сущность — страницы нет: правило 2 к ней не привязывает (Q5).
      hiddenEntities: entities.filter((e) => !e.visible).map(({ id, forms }) => ({ id, forms })),
    };
    return {
      language: version.language,
      ctx,
      title: version.title,
      author: version.author,
      altTitles,
      year: version.firstPublishedYear,
      entities: entities.map(({ id, key, type, name, visible: shown }) => ({
        id,
        key,
        type,
        name,
        visible: shown,
      })),
      // Шаблоны `{n}` — про героя (`product.md` §3 п.1): только видимый `character` (скрытый —
      // «нет страницы», Q5), и только с именем среди форм `readerNameForms`: то, что правило 2
      // не узнает как форму, в шаблон не идёт.
      heroes: visible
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
        noPage: false,
      };
    }
    if (dto.target !== 'world_entity') {
      return { target: dto.target, worldEntityId: null, excludeReason: null, noPage: false };
    }
    if (!dto.entityKey) throw new BadRequestException('entityKey is required for world_entity');
    const entity = await this.prisma.bookWorldEntity.findUnique({
      where: { bookVersionId_key: { bookVersionId: versionId, key: dto.entityKey } },
      select: { id: true },
    });
    if (!entity) throw new NotFoundException('World entity not found in this version');
    return {
      target: 'world_entity',
      worldEntityId: entity.id,
      excludeReason: null,
      noPage: false,
    };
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

/**
 * Место с сущностью, которой под замком ядра уже нет среди видимых (удалили или скрыли за время
 * хода): `world` с «нет страницы» (Q5) — запрос не теряется и не падает на внешнем ключе.
 */
function withLiveEntity(place: SeoPlacement, visible: ReadonlySet<string>): SeoPlacement {
  if (place.worldEntityId === null || visible.has(place.worldEntityId)) return place;
  return { ...place, target: 'world', worldEntityId: null, noPage: true };
}

/** Строка `world_entity`, чья сущность удалена (SetNull), читается как `world` (п.13). */
function toKeywordDto(row: KeywordRow): SeoKeywordDto {
  const orphan = row.target === 'world_entity' && row.worldEntity === null;
  // Сирота — героя без страницы: сущность удалена (п.13), пометка «нет страницы» (Q5).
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
    noPage: row.noPage || orphan,
  };
}

/** `product.md` §5: порядок по частоте (`compareSeoVolume`, тот же, что у пятёрки meta), затем фраза. */
function compareKeywords(a: SeoKeywordDto, b: SeoKeywordDto): number {
  return compareSeoVolume(a, b) || a.phrase.localeCompare(b.phrase);
}
