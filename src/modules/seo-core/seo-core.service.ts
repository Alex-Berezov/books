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
import { utcTimestamp } from '../../shared/prisma/utc-timestamp';
import { bookCardSlug } from '../book/book-card';
import { hasReaderOf } from '../book/version-traits';
import type { AddSeoKeywordDto } from './dto/add-seo-keyword.dto';
import type { BulkSeoKeywordsDto } from './dto/bulk-seo-keywords.dto';
import type { UpdateSeoKeywordDto } from './dto/update-seo-keyword.dto';
import type { SeoPlacementDto } from './dto/seo-placement.dto';
import type {
  SeoBulkResponseDto,
  SeoCoreResponseDto,
  SeoCoreSectionResponseDto,
  SeoKeywordResponseDto,
} from './dto/seo-core-response.dto';
import { hasUsageTarget, seoKeywordUsageOf, SeoUsageService } from './seo-usage.service';
import { SeoProvidersConfig, type SeoVolumeSource } from './providers/seo-providers.config';
import { SEO_CORE_LIMITS, SEO_CORE_MAX_KEYWORDS, SEO_VOLUME_RECHECK_MS } from './seo-core.limits';
import { lockSeoCore, SEO_CORE_TX } from './seo-core.lock';
import { gscColumns, isGscNewer, withLiveEntities, writeGscColumns } from './seo-core.rows';
import { toSeoCsv, type SeoCsvRow } from './seo-csv';
import {
  distributeSeoCore,
  intentForTarget,
  SEO_EXCLUDE_EDITOR,
  type SeoDistributeContext,
  type SeoModelVerdict,
  type SeoPlace,
  type SeoPlacement,
  compareSeoRank,
} from './seo-distribute';
import { seoBookPath, type SeoGscHit } from './seo-gsc';
import { cleanSeoPhrase, normalizeSeoPhrase } from './seo-normalize';
import {
  compareSeoKey,
  SEO_RULE_VERSION_SELECT,
  seoNameForms,
  seoRuleNames,
} from './seo-rule-context';
import { seedSeoCandidates, type SeoSeedCandidate } from './seo-seed';
import { measuredTiers } from './seo-volume';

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
  usage: true,
  worldEntity: { select: { id: true, key: true, name: true } },
} satisfies Prisma.SeoKeywordSelect;

type KeywordRow = Prisma.SeoKeywordGetPayload<{ select: typeof KEYWORD_SELECT }>;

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
  /** Путь страниц версии на сайте (`/{lang}/book/{slug}`) — фильтр GSC (`F09-4`). */
  bookPath: string;
  entities: SeoBuildEntity[];
  /** Кандидаты затравки шаблонами (шаг 1). */
  templates: SeoSeedCandidate[];
}

/**
 * Ход, который пишет ядро (`F09-3`): `owns` — ход ещё строится этой операцией (до замка ядра);
 * `onWritten` — отметка шага хода в той же транзакции, что запись ядра (обрыв между ними иначе давал
 * повтор с «записано 0», ревью F09-3 круг 2); `providerCostUsd` — траты DataForSEO хода (Q7), читаются
 * под замком строки хода (`F09-8`), без хода — 0.
 */
export interface SeoBuildRunHooks {
  owns?: (tx: Prisma.TransactionClient) => Promise<boolean>;
  onWritten?: (tx: Prisma.TransactionClient, written: number) => Promise<void>;
  providerCostUsd?: (tx: Prisma.TransactionClient) => Promise<Prisma.Decimal>;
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
 * Замеры сборки (`F09-4`): `volumes` — частота DataForSEO по `normalized` только у фраз, которые
 * в этой сборке спрашивали (`null` — не спрашивали никого, частоту не трогаем); строка вне набора
 * держит прежние число, дату и группу (решение `F09 | F09-4 круг 2` V1). `volumeSource` — что
 * записать в ядро: `dataforseo` (пришло хоть одно число), `estimate` (провайдер выключен), `null` —
 * оставить прежнее. `gsc` — запросы GSC по страницам версии (`null` — GSC выключен), `gscAt` — когда
 * их запросили (нет — сейчас): запрос старше `gscSyncedAt` ядра колонки GSC и дату не пишет
 * (решения `F09 | F09-8` R3, R10). `hasFailedRegion` — сумма без одной из стран: число пишется, дата замера — нет,
 * запрет 90 дней повтор не держит (R5).
 */
export interface SeoBuildMeasure {
  volumes: ReadonlyMap<string, number | null> | null;
  volumeSource: SeoVolumeSource | null;
  gsc: readonly SeoGscHit[] | null;
  gscAt?: Date;
  hasFailedRegion?: boolean;
}

/** Группы измеренных строк по их месту во входе: только строки с числом (`measuredTiers`). */
function rankedTiers(volumes: readonly (number | null)[]): Map<number, SeoVolumeTier> {
  const measured = volumes.flatMap((v, i) => (v === null ? [] : [{ v, i }]));
  const tiers = measuredTiers(measured.map((m) => m.v));
  return new Map(measured.map((m, k) => [m.i, tiers[k]] as const));
}

/**
 * Частота строк ядра — прежних и только что записанных сборкой (`T238`) — одной записью на колонку
 * (L-020), а не записью на строку: значения у строк разные — `UPDATE … FROM unnest(...)`.
 * Закреплённые строки входят (`product.md` §3). Число и дату проверки получают только спрошенные
 * строки (`asked`, V1); группа — у каждой строки с числом, прежним или новым (ранг по всему ядру,
 * R1). `volumes` и `tierOf` — по месту строки в `rows`. GSC здесь не пишется (решение арбитра `T238`).
 */
async function writeMeasures(
  tx: Prisma.TransactionClient,
  rows: ReadonlyArray<{
    id: string;
    normalized: string;
    volume: number | null;
    editorLocked: boolean;
  }>,
  volumes: ReadonlyArray<number | null>,
  asked: ReadonlyMap<string, number | null> | null,
  checkedAt: Date | null,
  tierOf: (index: number) => SeoVolumeTier | null,
): Promise<void> {
  if (rows.length === 0 || asked === null) return;
  const checked = checkedAt === null ? Prisma.sql`NULL::timestamp` : utcTimestamp(checkedAt);
  const ids = rows.map((row) => row.id);
  const values = rows.map((_, i) => volumes[i]);
  const isAsked = rows.map((row) => asked.has(row.normalized));
  // Группа измеренной строки — производная её числа, и закреплённой тоже (решение
  // `F09 | F09-4 круг 1` R1); строка без числа держит свою группу. Закреплённая строка, которую
  // спросили и числа больше нет, теряет группу прежнего числа: число и группа не расходятся
  // (ревью круг 4; незакреплённой группу ставит раскладка — оценка модели).
  const tiers = rows.map((_, i) => tierOf(i));
  const clearTier = rows.map(
    (row, i) => row.editorLocked && isAsked[i] && volumes[i] === null && row.volume !== null,
  );
  await tx.$executeRaw`
    UPDATE "SeoKeyword" AS k
    SET "volume" = CASE WHEN v.asked THEN v.volume ELSE k."volume" END,
      "volumeCheckedAt" = CASE WHEN v.asked THEN ${checked} ELSE k."volumeCheckedAt" END,
      "tier" = CASE WHEN v.clear THEN NULL ELSE COALESCE(v.tier::"SeoVolumeTier", k."tier") END
    FROM unnest(
      ${ids}::text[], ${values}::int[], ${tiers}::text[], ${isAsked}::boolean[], ${clearTier}::boolean[]
    ) AS v(id, volume, tier, asked, clear)
    WHERE k."id" = v.id`;
}

/**
 * SEO-ядро версии (F09): чтение для вкладки «SEO», запись сборки (ход `F09-3` — затравка шаблонами,
 * модель, раскладка правилами кода), ручные правки редактора и выгрузка CSV. Провайдеров здесь нет
 * (`F09-4`). Публичных ручек нет (U3): ядро читают только админские ручки этого модуля.
 */
@Injectable()
export class SeoCoreService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly providers: SeoProvidersConfig,
    private readonly seoUsage: SeoUsageService,
  ) {}

  async get(versionId: string): Promise<SeoCoreResponseDto> {
    const version = await this.requireVersion(versionId);
    return this.view(versionId, version.language);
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
   * Частоту версии мерили меньше 90 дней назад (решение `F09 | F09-8` Q4): платный DataForSEO не
   * спрашивается ни автосборкой, ни ручной кнопкой. Замеров не было — мерить можно. Шаги хода считают
   * от его создания (`at`): срок, вышедший за время паузы, не включает оплату, которой нет в оценке.
   */
  async isVolumeRecent(versionId: string, at: Date = new Date()): Promise<boolean> {
    const { _max } = await this.prisma.seoKeyword.aggregate({
      where: { core: { bookVersionId: versionId } },
      _max: { volumeCheckedAt: true },
    });
    const last = _max.volumeCheckedAt;
    return last !== null && at.getTime() - last.getTime() < SEO_VOLUME_RECHECK_MS;
  }

  /**
   * Запись сборки (`tech.md` §4 шаг 6, `product.md` §3): одна транзакция под замком ядра. Новые фразы
   * добавляются, все строки без `editorLocked` раскладываются заново — с ответом модели, если фраза
   * была в этой сборке; закреплённые не меняются. Исключение — запрос, который еженедельный проход GSC
   * добавил за время паузы хода: он держит своё место (решение `F09 | F09-8` R8). Пятёрку `main_meta` выбирает код, закреплённые
   * строки `main_meta` занимают её места. `builtAt`, `volumeSource`, `lastCostUsd`.
   *
   * `owns` — проверка вызывающего в той же транзакции до замка ядра (ход ещё строится этой
   * операцией): отменённый ход ядро не пишет — `null`, ничего не записано. Иначе — число записанных
   * строк: новых и незакреплённых с новым местом или группой частоты. Сущность из ответа
   * модели или правил, которую удалили или скрыли за время хода, сверяется под замком: такая
   * строка уходит в `world` с «нет страницы», а не падает на внешнем ключе (решение `F09 | F09-3` Q5).
   *
   * Замеры (`F09-4`, `measure`): частота провайдера пишется спрошенным строкам ядра, включая
   * закреплённые (`product.md` §3: у них меняются частота, её группа и GSC); не спрошенная строка
   * держит прежние число и дату (V1). Группа измеренных строк — по рангу во всём ядре
   * (`measuredTiers`), закреплённым тоже (R1). GSC — показы, клики, позиция и раздел-подсказка
   * строке правила 8 (Q5); `gscSyncedAt` — только после шага GSC (Q9). `lastCostUsd` — LLM
   * и DataForSEO вместе (Q7).
   */
  async writeBuild(
    versionId: string,
    rows: readonly SeoBuildRow[],
    costUsd: Prisma.Decimal,
    run: SeoBuildRunHooks,
    measure: SeoBuildMeasure,
  ): Promise<number | null> {
    const { ctx } = await this.context(versionId);
    const built = new Map(rows.map((row) => [row.normalized, row] as const));
    const gscBy = new Map((measure.gsc ?? []).map((hit) => [hit.normalized, hit] as const));
    const written = await this.prisma.$transaction(async (tx) => {
      if (run.owns && !(await run.owns(tx))) return null;
      const core = await lockSeoCore(tx, versionId);
      const now = new Date();
      // Еженедельный проход мог записать GSC, пока ход стоял на паузе (решение `F09 | F09-8` R3).
      const gscAt = measure.gscAt ?? now;
      const isGscFresh = measure.gsc !== null && (await isGscNewer(tx, core.id, gscAt));
      const existing = await tx.seoKeyword.findMany({
        where: { coreId: core.id },
        select: {
          id: true,
          normalized: true,
          origin: true,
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
      // Запрос, который еженедельный проход добавил за время паузы: подсказки раздела у хода нет —
      // строка остаётся на своём месте (решение `F09 | F09-8` R8).
      const isPlaced = (row: (typeof existing)[number]): boolean =>
        row.editorLocked ||
        (measure.gsc !== null &&
          !isGscFresh &&
          row.origin === 'gsc' &&
          !built.has(row.normalized) &&
          !gscBy.has(row.normalized));
      const unlocked = existing.filter((row) => !isPlaced(row));
      const lockedMeta = existing.filter(
        (row) => isPlaced(row) && row.target === 'main_meta',
      ).length;
      // Частота после замера: спрошенная фраза — число провайдера или `null` (не измерена, Q4);
      // не спрошенная — прежняя у строки ядра, у новой нет (V1). Группы — по рангу во всём ядре.
      const asked = measure.volumes;
      const volumeOf = (normalized: string, current: number | null): number | null =>
        asked !== null && asked.has(normalized) ? (asked.get(normalized) ?? null) : current;
      const volumes = [
        ...existing.map((row) => volumeOf(row.normalized, row.volume)),
        ...fresh.map((row) => volumeOf(row.normalized, null)),
      ];
      const ranked = asked === null ? null : rankedTiers(volumes);
      const existingIndex = new Map(existing.map((row, i) => [row.id, i] as const));
      // Строка прошлой сборки, которой нет в этой или которую модель не размечала (пиратская),
      // держит свою группу частоты; измеренная частота (`volume`) главнее оценки модели (`product.md` §2).
      const unlockedInput = unlocked.map((row) => {
        const fromBuild = built.get(row.normalized);
        const index = existingIndex.get(row.id) as number;
        const volume = volumes[index];
        const estimate = fromBuild?.tier ?? (row.volume === null ? row.tier : null);
        return {
          normalized: row.normalized,
          volume,
          tier: volume === null ? estimate : (ranked?.get(index) ?? row.tier),
          model: fromBuild?.model ?? null,
          gscHint: gscBy.get(row.normalized)?.hint ?? null,
        };
      });
      const freshInput = fresh.map((row, i) => {
        const index = existing.length + i;
        const volume = volumes[index];
        return {
          normalized: row.normalized,
          volume,
          tier: volume === null ? row.tier : (ranked?.get(index) ?? null),
          model: row.model,
          gscHint: gscBy.get(row.normalized)?.hint ?? null,
        };
      });
      const placed = distributeSeoCore([...unlockedInput, ...freshInput], ctx, lockedMeta);
      const live = await withLiveEntities(tx, versionId, placed);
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
      const checkedAt = measure.hasFailedRegion ? null : now;
      // Новые строки — без частоты: она идёт тем же путём, что у прежних (`writeMeasures`), по id
      // записанных строк (`T238`). Пропущенный дубль (`skipDuplicates`) в ответ не попадает и частоты
      // не получает. GSC новой строки — во вставке (решение арбитра `T238`, A); позицию и там, и
      // в `writeGscColumns` округляет база по `Decimal` (`T244`).
      let created = 0;
      let createdRows: Array<{
        id: string;
        normalized: string;
        volume: number | null;
        editorLocked: boolean;
      }> = [];
      if (fresh.length > 0) {
        createdRows = await tx.seoKeyword.createManyAndReturn({
          data: fresh.map((row, i) => {
            const gsc = gscBy.get(row.normalized);
            return {
              coreId: core.id,
              phrase: row.phrase,
              normalized: row.normalized,
              origin: row.origin,
              tier: row.tier,
              ...(gsc && isGscFresh ? gscColumns(gsc) : {}),
              ...live[unlocked.length + i],
            };
          }),
          skipDuplicates: true,
          select: { id: true, normalized: true, volume: true, editorLocked: true },
        });
        created = createdRows.length;
      }
      const freshIndex = new Map(
        fresh.map((row, i) => [row.normalized, existing.length + i] as const),
      );
      const measured = [
        ...existing.map((row, index) => ({ row, index })),
        ...createdRows.flatMap((row) => {
          const index = freshIndex.get(row.normalized);
          return index === undefined ? [] : [{ row, index }];
        }),
      ];
      await writeMeasures(
        tx,
        measured.map((entry) => entry.row),
        measured.map((entry) => volumes[entry.index]),
        asked,
        checkedAt,
        (i) =>
          volumes[measured[i].index] === null ? null : (ranked?.get(measured[i].index) ?? null),
      );
      if (isGscFresh) await writeGscColumns(tx, existing, gscBy);
      const providerCostUsd = (await run.providerCostUsd?.(tx)) ?? new Prisma.Decimal(0);
      await tx.seoCore.update({
        where: { id: core.id },
        data: {
          builtAt: now,
          ...(measure.volumeSource === null ? {} : { volumeSource: measure.volumeSource }),
          lastCostUsd: costUsd.add(providerCostUsd),
          ...(isGscFresh ? { gscSyncedAt: gscAt } : {}),
        },
      });
      // Записано: новые строки (без пропущенных дублей) и незакреплённые, чьё место или группа
      // частоты сменились. Ход отмечает свой шаг в этой же транзакции (`onWritten`).
      const written = created + [...groups.values()].reduce((sum, g) => sum + g.ids.length, 0);
      if (run.onWritten) await run.onWritten(tx, written);
      return written;
    }, SEO_CORE_TX);
    // После коммита, своей транзакцией: строки сменили разделы и ранг (решение `F09 | F09-5 круг 1` S8).
    if (written !== null) await this.seoUsage.refreshAllQuietly(versionId);
    return written;
  }

  /** Ручное добавление: `origin: manual`, закреплено; намерение — по разделу (`intentForTarget`). */
  async add(versionId: string, dto: AddSeoKeywordDto): Promise<SeoKeywordResponseDto> {
    const normalized = normalizeSeoPhrase(dto.phrase);
    if (normalized === '') throw new BadRequestException('phrase is empty after normalization');
    const { ctx } = await this.context(versionId);
    const placement = await this.placement(versionId, dto);
    let added: SeoKeywordResponseDto;
    try {
      added = await this.prisma.$transaction(async (tx) => {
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
      throw entityGoneOr(e);
    }
    await this.seoUsage.refreshAllQuietly(versionId);
    return this.withFreshUsage(added);
  }

  /**
   * Отметка `usage` строки после пересчёта: прочитанная внутри транзакции — ещё от прежнего
   * раздела (перенос в `excluded` отдавал бы `found: true`, ревью F09-6 круг 6).
   */
  private async withFreshUsage(dto: SeoKeywordResponseDto): Promise<SeoKeywordResponseDto> {
    const fresh = await this.prisma.seoKeyword.findUnique({
      where: { id: dto.id },
      select: { usage: true },
    });
    const usage = hasUsageTarget(dto.target) ? seoKeywordUsageOf(fresh?.usage ?? null) : null;
    return { ...dto, usage };
  }

  /** Перенос, исключение, возврат из исключённых: строка закрепляется, намерение — по разделу. */
  async update(keywordId: string, dto: UpdateSeoKeywordDto): Promise<SeoKeywordResponseDto> {
    const row = await this.prisma.seoKeyword.findUnique({
      where: { id: keywordId },
      select: { core: { select: { bookVersionId: true } } },
    });
    if (!row) throw new NotFoundException('SEO keyword not found');
    const versionId = row.core.bookVersionId;
    const { ctx } = await this.context(versionId);
    const placement = await this.placement(versionId, dto);
    const saved = await this.prisma
      .$transaction(async (tx) => {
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
      }, SEO_CORE_TX)
      .catch((e: unknown) => {
        throw entityGoneOr(e);
      });
    await this.seoUsage.refreshAllQuietly(versionId);
    return this.withFreshUsage(saved);
  }

  /** Групповой перенос или исключение: все `ids` обязаны быть запросами этой версии. */
  async bulk(versionId: string, dto: BulkSeoKeywordsDto): Promise<SeoBulkResponseDto> {
    const { ctx } = await this.context(versionId);
    const placement = await this.placement(versionId, dto);
    // id в базе — текст в нижнем регистре: `@IsUUID` пропускает и верхний (иначе ложный 404).
    const wanted = [...new Set(dto.ids.map((id) => id.toLowerCase()))];
    const where = { id: { in: wanted }, core: { bookVersionId: versionId } };
    // P2003 — сущность удалили между `placement` и записью: 404, как у add/update (ревью F09-4 круг 2).
    const result = await this.prisma
      .$transaction(async (tx) => {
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
      }, SEO_CORE_TX)
      .catch((e: unknown) => {
        throw entityGoneOr(e);
      });
    await this.seoUsage.refreshAllQuietly(versionId);
    return result;
  }

  async exportCsv(versionId: string): Promise<{ fileName: string; csv: string }> {
    const version = await this.requireVersion(versionId);
    const core = await this.view(versionId, version.language);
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
        ...SEO_RULE_VERSION_SELECT,
        type: true,
        firstPublishedYear: true,
        slug: true,
        book: { select: { slug: true } },
        chapters: { select: { id: true }, take: 1 },
      },
    });
    if (!version) throw new NotFoundException('Book version not found');
    const altTitles = (parseJsonStringArray(version.alternativeTitles) ?? [])
      .map((alt) => alt.trim())
      .filter((alt) => normalizeSeoPhrase(alt) !== '');
    const entities = [...version.worldEntities].sort(compareSeoKey).map((e) => ({
      id: e.id,
      key: e.key,
      type: e.type,
      name: e.name,
      visible: e.isVisible,
      forms: seoNameForms(e),
    }));
    const visible = entities.filter((e) => e.visible);
    const ctx: SeoDistributeContext = {
      // Один разбор названий с покрытием (`seoRuleNames`, решение `F09 | F09-5 круг 6`).
      ...seoRuleNames(version),
      hasReader: hasReaderOf(version.type, version.chapters.length),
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
      bookPath: seoBookPath(version.language, bookCardSlug(version)),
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
  private async placement(versionId: string, dto: SeoPlacementDto): Promise<SeoPlace> {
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
      select: { id: true, isVisible: true },
    });
    if (!entity) throw new NotFoundException(ENTITY_NOT_FOUND);
    // Скрытая сущность — страницы на сайте нет: `world` с «нет страницы», как у сборки
    // (`withLiveEntity`, решение `F09 | F09-4 круг 1` R2); ответ несёт фактическое место строки.
    if (!entity.isVisible) {
      return { target: 'world', worldEntityId: null, excludeReason: null, noPage: true };
    }
    return {
      target: 'world_entity',
      worldEntityId: entity.id,
      excludeReason: null,
      noPage: false,
    };
  }

  private async view(versionId: string, language: Language): Promise<SeoCoreResponseDto> {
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
    const keywords = (core?.keywords ?? []).map(toKeywordDto).sort(compareSeoRank);
    const sections: SeoCoreSectionResponseDto[] = SEO_TARGET_ORDER.map((target) => ({
      target,
      keywords: keywords.filter((k) => k.target === target),
    }));
    return {
      versionId,
      builtAt: core?.builtAt ?? null,
      volumeSource: core?.volumeSource ?? null,
      lastCostUsd: core?.lastCostUsd == null ? null : Number(core.lastCostUsd),
      providers: this.providers.state(language),
      gscSyncedAt: core?.gscSyncedAt ?? null,
      total: keywords.length,
      sections,
    };
  }
}

const ENTITY_NOT_FOUND = 'World entity not found in this version';

/**
 * Сущность удалили между проверкой (`placement`) и записью: внешний ключ строки — `P2003`. Это
 * тот же 404, что у проверки, а не 500 (хвост F09-1, решение `F09 | F09-4 круг 1` R2).
 */
function entityGoneOr(e: unknown): unknown {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2003'
    ? new NotFoundException(ENTITY_NOT_FOUND)
    : e;
}

/**
 * Исключение без явной причины строки, которая уже исключена: своя причина (`piracy`,
 * `no_reader`) остаётся, а не затирается на `editor`.
 */
function keepsExcludeReason(dto: UpdateSeoKeywordDto, current: SeoTarget): boolean {
  return dto.target === 'excluded' && !dto.excludeReason?.trim() && current === 'excluded';
}

/** Строка `world_entity`, чья сущность удалена (SetNull), читается как `world` (п.13). */
function toKeywordDto(row: KeywordRow): SeoKeywordResponseDto {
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
    usage: hasUsageTarget(row.target) && !orphan ? seoKeywordUsageOf(row.usage) : null,
  };
}
