import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Language, SeoTarget } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { isRecord } from '../../shared/prisma/json-record.util';
import { closeWithin } from '../../shared/shutdown/graceful-close';
import {
  rankedKeywords,
  rankedKeywordsByEntity,
  SEO_PRIMARY_LIMIT,
  type KeywordReader,
  type SeoKeywordRank,
  type SeoPromptTarget,
} from './prompt-keywords';
import { seoCoverage, type SeoCoverage, type SeoKeywordCoverage } from './seo-coverage';
import { analysisPage, entityPage, pageText, summaryPages, SUMMARY_FOUND_PAGES } from './seo-pages';
import { lockExistingSeoCore, SEO_CORE_TX } from './seo-core.lock';
import { SeoUsageQueue, type SeoUsageAsk } from './seo-usage.queue';
import { normalizeSeoPhrase, seoBookNames, type SeoBookNames } from './seo-normalize';
import { SEO_RULE_NAMES_SELECT } from './seo-rule-context';
import { readerNameForms } from '../book-world/book-world-data';
import { SUMMARY_SECTION_LIMITS } from '../book-summary/dto/create-book-summary-section.dto';
import { BOOK_WORLD_LIMITS } from '../book-world/dto/book-world-blocks.dto';
import { FAQ_ITEM_ORDER, FAQ_ITEMS_MAX, FAQ_PUBLIC_STATUS } from '../../shared/constants/faq';

/** Отметка покрытия у строки ядра (`SeoKeyword.usage`, `F09-5`): по принятому тексту раздела. */
export type SeoKeywordUsage = {
  found: boolean;
  exact: number;
  primary: boolean;
  checkedAt: string;
};

/** `SeoKeyword.usage` при чтении: Json не той формы — отметки нет (`null`), а не сырой Json наружу. */
export function seoKeywordUsageOf(v: Prisma.JsonValue | null): SeoKeywordUsage | null {
  if (!isRecord(v)) return null;
  const { found, exact, primary, checkedAt } = v;
  if (
    typeof found !== 'boolean' ||
    typeof exact !== 'number' ||
    typeof primary !== 'boolean' ||
    typeof checkedAt !== 'string'
  ) {
    return null;
  }
  return { found, exact, primary, checkedAt };
}

/**
 * Сколько ответ на сохранение текста ждёт пересчёт отметок (`LEGACY-511`): пересчёт
 * уложился — отметка свежая уже в ответе; замок ядра занят или ядро большое — доходит в фоне.
 */
export const SEO_USAGE_WAIT_MS = 1_000;

type Tx = Prisma.TransactionClient;

/**
 * Раздел с принятым текстом, по которому считается отметка `usage`. `main_meta` — сохранённые
 * `metaTitle` и `metaDescription` в `Seo` версии (`F09-9` п.9). `main_faq` — вопросы
 * и ответы пар FAQ версии со статусом `read` (`F09-7a`, решение `F09 | F09-7a` Q10).
 */
export type SeoUsageTarget = SeoPromptTarget;

/**
 * Разделы с текстом, у строк которых есть отметка `usage`; у остальных она `null` (S8).
 * Ручная копия — `books-front/components/admin/books/SeoTab/seoCore.utils.ts` (`USAGE_TARGETS`):
 * менять вместе.
 */
const USAGE_TARGETS: readonly SeoUsageTarget[] = [
  'summary',
  'analysis',
  'world_entity',
  'main_meta',
  'main_description',
  'main_faq',
];

/**
 * У строки раздела без текста отметки нет, что бы ни лежало в колонке: пересчёт, который должен был
 * её снять, мог упасть молча (Q7) — ответ не показывает отметку прежнего раздела.
 */
export const hasUsageTarget = (target: SeoTarget): boolean =>
  (USAGE_TARGETS as readonly SeoTarget[]).includes(target);

/** Ключи раздела с отметкой «главный»: первые `SEO_PRIMARY_LIMIT` по частоте (`product.md` §6). */
function coverageInput(rows: readonly SeoKeywordRank[]) {
  return rows.map((r, i) => ({ id: r.id, phrase: r.phrase, primary: i < SEO_PRIMARY_LIMIT }));
}

/**
 * Покрытие по набору страниц (`SeoUsageService.pagesCoverage`): названия версии, по которым
 * считается «найден», и сводка на страницах; «найден» - на первых `foundPages`.
 */
export type SeoPagesCoverage = {
  names: SeoBookNames | null;
  of: (pages: readonly string[], foundPages?: number) => SeoCoverage;
};

/** Страницы принятого текста раздела: по ключу сущности (`undefined` — раздел версии целиком). */
type AcceptedPages = Array<{ key: string | undefined; pages: string[]; foundPages?: number }>;

/** Читатель ключей и названия версии внутри транзакции хода (B09). */
type CoverageReader = KeywordReader & Pick<Tx, 'bookVersion'>;

/** Читатель ключей, названия и форм имени сущностей внутри транзакции хода (B09). */
type EntityReader = CoverageReader & Pick<Tx, 'bookWorldEntity'>;

/**
 * Название и автор версии для покрытия (решение `F09 | F09-5 круг 6`): их слова «найден» требует
 * всегда, даже совпавшие с маркером словаря. Один запрос на версию; версии нет — `null`.
 */
async function bookNames(
  db: Pick<Tx, 'bookVersion'>,
  versionId: string,
): Promise<SeoBookNames | null> {
  const version = await db.bookVersion.findUnique({
    where: { id: versionId },
    select: SEO_RULE_NAMES_SELECT,
  });
  return version ? seoBookNames(version) : null;
}

/** Поля сущности для форм имени (`readerNameForms`, то же правило, что у сборки ядра). */
const NAME_FORMS_SELECT = {
  type: true,
  key: true,
  name: true,
  aliases: true,
  aliasExclusions: true,
} as const;

/**
 * Имя и формы имени сущности, нормализованные (`normalizeSeoPhrase`): ключ, равный одной из них,
 * на странице этой сущности не переспам (решение `F09 | F09-5 круг 3` D). `draftName` — имя
 * из черновика хода, если оно уже другое.
 */
function ownNamesOf(
  row: Parameters<typeof readerNameForms>[0] | undefined,
  draftName?: string,
): Set<string> {
  const forms = [...(row ? [row.name, ...readerNameForms(row)] : []), draftName ?? ''];
  return new Set(forms.map(normalizeSeoPhrase).filter((f) => f !== ''));
}

/**
 * Покрытие SEO-ядра текстами (`product.md` §7, `tech.md` §6): сводка по черновику хода для `data`
 * хода и отметка `usage` у строк ядра по принятому тексту раздела (решение `F09 | F09-5` Q7).
 * Сбой учёта не отменяет сохранённый текст: `*Quietly` пишут его в лог, отметку поставит
 * следующая запись.
 */
@Injectable()
export class SeoUsageService implements OnModuleDestroy {
  private readonly logger = new Logger(SeoUsageService.name);
  private readonly queue = new SeoUsageQueue((versionId, ask) => this.runAsk(versionId, ask));

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Покрытие черновика хода ключами раздела версии; ключей нет — `null`. `pages` — видимые тексты
   * публичных страниц черновика (`seo-pages.ts`), «найден» — на первых `foundPages`. Внутри
   * транзакции хода `db` — её `tx`: второе соединение пула не берётся (B09).
   */
  async draftCoverage(
    versionId: string,
    language: Language,
    target: SeoUsageTarget,
    pages: readonly string[],
    opts: { entityKey?: string; foundPages?: number; db?: CoverageReader } = {},
  ): Promise<SeoCoverage | null> {
    return (await this.draftCoverageWithNames(versionId, language, target, pages, opts)).coverage;
  }

  /**
   * То же и названия версии, по которым считалось «найден» (`bookNames`): сверка цитатного главного
   * хода анализа (`F09-12`) разбирает ключи по тем же названиям, без второго чтения версии (решение
   * арбитра `F09 | F09-12 круг 2`, K5). Ключей нет - ни сводки, ни названий.
   */
  async draftCoverageWithNames(
    versionId: string,
    language: Language,
    target: SeoUsageTarget,
    pages: readonly string[],
    opts: { entityKey?: string; foundPages?: number; db?: CoverageReader } = {},
  ): Promise<{ coverage: SeoCoverage | null; names: SeoBookNames | null }> {
    const cover = await this.pagesCoverage(versionId, language, target, opts);
    return cover
      ? { coverage: cover.of(pages, opts.foundPages), names: cover.names }
      : { coverage: null, names: null };
  }

  /**
   * Покрытие по набору страниц: ключи раздела и названия версии читаются один раз, сводка
   * считается на любом наборе страниц тем же правилом, что `draftCoverage` (ход «Revise» сверяет
   * было/стало на одних ключах, `F10-1`). Ключей нет - `null`. Внутри транзакции `db` - её `tx` (B09).
   */
  async pagesCoverage(
    versionId: string,
    language: Language,
    target: SeoUsageTarget,
    opts: { entityKey?: string; db?: CoverageReader } = {},
  ): Promise<SeoPagesCoverage | null> {
    const db = opts.db ?? this.prisma;
    const rows = await rankedKeywords(db, versionId, target, opts.entityKey);
    if (rows.length === 0) return null;
    const book = await bookNames(db, versionId);
    const inputs = coverageInput(rows);
    return {
      names: book,
      of: (pages, foundPages) => seoCoverage(pages, language, inputs, foundPages, new Set(), book),
    };
  }

  /**
   * Сводки черновика по сущностям мира одним запросом ключей (`rankedKeywordsByEntity`): ключ
   * сущности — её страница черновика и имя в черновике. Ключей у сущности нет — `null` (прежняя
   * сводка снимается, `withEntityCoverage`). Имя и формы сущности вне лимита повторов и доли
   * (решение `F09 | F09-5 круг 3` D). Внутри транзакции хода `db` — её `tx` (B09).
   */
  async draftEntityCoverage(
    versionId: string,
    language: Language,
    pages: ReadonlyMap<string, { page: string; name: string }>,
    db: EntityReader = this.prisma,
  ): Promise<Map<string, SeoCoverage | null>> {
    const keys = [...pages.keys()];
    const ranked = await rankedKeywordsByEntity(db, versionId, keys);
    const withKeys = keys.filter((key) => (ranked.get(key) ?? []).length > 0);
    const names =
      withKeys.length === 0
        ? []
        : await db.bookWorldEntity.findMany({
            where: { bookVersionId: versionId, key: { in: withKeys } },
            select: NAME_FORMS_SELECT,
            take: BOOK_WORLD_LIMITS.entities,
          });
    const book = withKeys.length === 0 ? null : await bookNames(db, versionId);
    const out = new Map<string, SeoCoverage | null>();
    for (const [key, { page, name }] of pages) {
      const rows = ranked.get(key) ?? [];
      const own = ownNamesOf(
        names.find((n) => n.key === key),
        name,
      );
      out.set(
        key,
        rows.length === 0 ? null : seoCoverage([page], language, coverageInput(rows), 1, own, book),
      );
    }
    return out;
  }

  /**
   * Пересчёт `usage` строк раздела по принятому тексту — после записи хода и после ручного
   * сохранения текста. Под замком ядра (`FOR UPDATE`, как запись сборки): пересчёт и сборка не
   * пишут строки по одному снимку. Ядра нет — выход без записи. `world_entity` — сущности
   * `entityKeys` или все сущности версии, ключи всех — одним запросом.
   */
  async refresh(
    versionId: string,
    target: SeoUsageTarget,
    entityKeys?: readonly string[],
  ): Promise<void> {
    // Название — до замка ядра (L-020): замок держит только пересчёт и запись.
    const book = await bookNames(this.prisma, versionId);
    await this.prisma.$transaction(async (tx) => {
      const language = await lockedCoreLanguage(tx, versionId);
      if (language) await refreshTarget(tx, versionId, language, target, book, entityKeys);
    }, SEO_CORE_TX);
  }

  /**
   * Пересчёт всех разделов версии — после записи сборки ядра и ручных правок строк (перенос,
   * исключение, добавление; решение `F09 | F09-5 круг 1` S8): строка, ушедшая в раздел без текста
   * (`world`, `excluded`), теряет отметку, ранг «главного» пересчитан.
   */
  async refreshAll(versionId: string): Promise<void> {
    const book = await bookNames(this.prisma, versionId);
    await this.prisma.$transaction(async (tx) => {
      const language = await lockedCoreLanguage(tx, versionId);
      if (!language) return;
      await tx.seoKeyword.updateMany({
        where: {
          core: { bookVersionId: versionId },
          target: { notIn: USAGE_TARGETS as SeoTarget[] },
          NOT: { usage: { equals: Prisma.AnyNull } },
        },
        data: { usage: Prisma.DbNull },
      });
      for (const target of USAGE_TARGETS) {
        await refreshTarget(tx, versionId, language, target, book);
      }
    }, SEO_CORE_TX);
  }

  /** Остановка модуля ждёт очередь, но не дольше `CLOSE_GRACE_MS`; по SIGTERM на проде не зовётся. */
  async onModuleDestroy(): Promise<void> {
    await closeWithin(this.logger, 'SEO usage queue', () => this.queue.drain());
  }

  /**
   * `refresh` после уже сохранённого текста: сбой — в лог, а не в ответ (Q7). Пересчёт идёт
   * очередью процесса (`SeoUsageQueue`), вызывающий ждёт его не дольше `SEO_USAGE_WAIT_MS`.
   */
  async refreshQuietly(
    versionId: string,
    target: SeoUsageTarget,
    entityKeys?: readonly string[],
  ): Promise<void> {
    const keys = entityKeys ? new Set(entityKeys) : null;
    await settledWithin(this.queue.push(versionId, new Map([[target, keys]])), SEO_USAGE_WAIT_MS);
  }

  /** `refreshAll` после смены названия или автора версии: ожидание — как у `refreshQuietly`. */
  async refreshAllSoon(versionId: string): Promise<void> {
    await settledWithin(this.queue.push(versionId, 'all'), SEO_USAGE_WAIT_MS);
  }

  /**
   * Пересчёт раздела `main_faq` после правки пар FAQ версии (ручки `book-faq`; ход `faq_write` ждёт пересчёт до конца сам):
   * принятый текст — вопросы и ответы пар `read`, сбой — в лог, а не в ответ (`F09-7a` Q10).
   */
  async markFaqUsageQuietly(versionId: string): Promise<void> {
    await this.refreshQuietly(versionId, 'main_faq');
  }

  /**
   * `refreshAll` после записи ядра: сбой — в лог (S8). Ждёт до конца и мимо очереди: писатели ядра
   * читают отметку сразу после пересчёта (решение `T199 | LEGACY-511`).
   */
  async refreshAllQuietly(versionId: string): Promise<void> {
    await this.quietly(`all sections of version ${versionId}`, () => this.refreshAll(versionId));
  }

  /**
   * Учёт покрытия после уже сохранённого текста — одна обёртка сбоя на все ходы и сервисы: сбой
   * пишется в лог, а не в ответ (Q7). Сводку черновика ход считает внутри своей транзакции
   * (`db: tx`) и оборачивает всю транзакцию: упавший запрос обрывает её целиком, глушить его
   * внутри нельзя.
   */
  async quietly(what: string, run: () => Promise<unknown>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logger.warn(`SEO usage of ${what} not updated: ${String(error)}`);
    }
  }

  /**
   * Проход очереди: названные разделы — каждый своей транзакцией, сбой одного не отменяет
   * остальные; `all` — одной транзакцией `refreshAll`.
   */
  private async runAsk(versionId: string, ask: SeoUsageAsk): Promise<void> {
    if (ask === 'all') return this.refreshAllQuietly(versionId);
    for (const [target, keys] of ask) {
      await this.quietly(`${target} of version ${versionId}`, () =>
        this.refresh(versionId, target, keys ? [...keys] : undefined),
      );
    }
  }
}

/** Ждёт `work` не дольше `ms`; сама работа при этом не прерывается. */
async function settledWithin(work: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Замок ядра версии и язык версии; ядра или версии нет — `null`, писать нечего. */
async function lockedCoreLanguage(tx: Tx, versionId: string): Promise<Language | null> {
  if (!(await lockExistingSeoCore(tx, versionId))) return null;
  const version = await tx.bookVersion.findUnique({
    where: { id: versionId },
    select: { language: true },
  });
  return version?.language ?? null;
}

/**
 * Пересчёт одного раздела под уже взятым замком ядра. `world_entity` целиком (без `entityKeys`):
 * строки удалённых сущностей (`worldEntityId` снят `SetNull`, раздел прежний) теряют отметку —
 * страницы у них нет (решение `F09 | F09-5 круг 1` S8).
 */
async function refreshTarget(
  tx: Tx,
  versionId: string,
  language: Language,
  target: SeoUsageTarget,
  book: SeoBookNames | null,
  entityKeys?: readonly string[],
): Promise<void> {
  const accepted = await acceptedPages(tx, versionId, target, entityKeys);
  const ranked: Map<string | undefined, SeoKeywordRank[]> =
    target === 'world_entity'
      ? await rankedKeywordsByEntity(tx, versionId, entityKeys)
      : new Map([[undefined, await rankedKeywords(tx, versionId, target)]]);
  const keywords = accepted.flatMap(({ key, pages, foundPages }) => {
    const rows = ranked.get(key) ?? [];
    return rows.length === 0
      ? []
      : seoCoverage(pages, language, coverageInput(rows), foundPages, new Set(), book).keywords;
  });
  await writeUsage(tx, keywords, new Date().toISOString());
  if (target === 'world_entity' && !entityKeys) {
    await tx.seoKeyword.updateMany({
      where: {
        core: { bookVersionId: versionId },
        target: 'world_entity',
        worldEntityId: null,
        NOT: { usage: { equals: Prisma.AnyNull } },
      },
      data: { usage: Prisma.DbNull },
    });
  }
}

/** Видимые тексты принятых страниц раздела (`seo-pages.ts`). */
async function acceptedPages(
  tx: Tx,
  versionId: string,
  target: SeoUsageTarget,
  entityKeys?: readonly string[],
): Promise<AcceptedPages> {
  switch (target) {
    case 'summary': {
      const summary = await tx.bookSummary.findUnique({
        where: { bookVersionId: versionId },
        select: { summary: true, brief: true },
      });
      const sections = await tx.bookSummarySection.findMany({
        where: { bookVersionId: versionId },
        select: { title: true, text: true },
        orderBy: { number: 'asc' },
        take: SUMMARY_SECTION_LIMITS.sectionsPerVersion,
      });
      const pages = summaryPages({
        brief: summary?.brief ?? null,
        full: summary?.summary ?? null,
        sections,
      });
      return [{ key: undefined, pages, foundPages: SUMMARY_FOUND_PAGES }];
    }
    case 'analysis': {
      const analysis = await tx.bookAnalysis.findUnique({
        where: { bookVersionId: versionId },
        omit: { id: true, bookVersionId: true, createdAt: true, updatedAt: true, hasCore: true },
      });
      return [{ key: undefined, pages: [analysisPage(analysis ?? {})] }];
    }
    case 'world_entity': {
      const entities = await tx.bookWorldEntity.findMany({
        where: {
          bookVersionId: versionId,
          ...(entityKeys ? { key: { in: [...entityKeys] } } : {}),
        },
        select: { key: true, name: true, short: true, blocks: true },
        orderBy: { key: 'asc' },
        take: BOOK_WORLD_LIMITS.entities,
      });
      return entities.map((e) => ({ key: e.key, pages: [entityPage(e)] }));
    }
    case 'main_meta': {
      const version = await tx.bookVersion.findUnique({
        where: { id: versionId },
        select: { seo: { select: { metaTitle: true, metaDescription: true } } },
      });
      // Заголовок и описание — отдельными строками: слова ключа из разных полей не одно предложение.
      const text = [version?.seo?.metaTitle ?? '', version?.seo?.metaDescription ?? ''].join('\n');
      return [{ key: undefined, pages: [pageText(text)] }];
    }
    case 'main_description': {
      const version = await tx.bookVersion.findUnique({
        where: { id: versionId },
        select: { description: true },
      });
      return [{ key: undefined, pages: [pageText(version?.description ?? '')] }];
    }
    case 'main_faq': {
      // Черновые пары на сайт не выходят — покрытие считается только по прочитанным.
      const items = await tx.faqItem.findMany({
        where: { bookVersionId: versionId, status: FAQ_PUBLIC_STATUS },
        select: { question: true, answer: true },
        orderBy: FAQ_ITEM_ORDER,
        take: FAQ_ITEMS_MAX,
      });
      const text = items.map((i) => `${i.question}\n${i.answer}`).join('\n');
      return [{ key: undefined, pages: [pageText(text)] }];
    }
  }
}

/** Запись `usage` строк раздела одним `updateMany` на каждое различное значение отметки. */
async function writeUsage(
  tx: Tx,
  keywords: readonly SeoKeywordCoverage[],
  checkedAt: string,
): Promise<void> {
  const groups = new Map<string, { usage: SeoKeywordUsage; ids: string[] }>();
  for (const k of keywords) {
    const usage: SeoKeywordUsage = {
      found: k.found,
      exact: k.exact,
      primary: k.primary,
      checkedAt,
    };
    const key = JSON.stringify(usage);
    const group = groups.get(key) ?? { usage, ids: [] };
    group.ids.push(k.id);
    groups.set(key, group);
  }
  for (const { usage, ids } of groups.values()) {
    await tx.seoKeyword.updateMany({
      where: { id: { in: ids } },
      data: { usage },
    });
  }
}
