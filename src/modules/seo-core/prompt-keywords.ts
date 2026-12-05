import type { Prisma, SeoTarget, SeoVolumeTier } from '@prisma/client';
import { SEO_CORE_MAX_KEYWORDS } from './seo-core.limits';
import { compareSeoRank } from './seo-distribute';

/** Главных ключей в промпте (`product.md` §6). */
export const SEO_PRIMARY_LIMIT = 5;
/** Дополнительных ключей в промпте — следующие за главными (`product.md` §6). */
export const SEO_SECONDARY_LIMIT = 20;

/** Метка ограды ключей в промпте; `KEYS` занята ключами героев анализа и мира. */
export const SEO_KEYWORDS_LABEL = 'SEO_KEYWORDS';

/**
 * Разделы ядра, ключи которых идут в промпты (решение `F09 | F09-5` Q1: у `world` нет текста общей
 * страницы, ключи ждут её). `main_meta` и `main_description` — ход «Generate meta from core» `F09-6`;
 * перевод описания ключей не берёт (решение `F09 | F09-5` R1). `main_faq` — ход «Write FAQ» и
 * отметка покрытия пар FAQ (`F09-7a`, решение `F09 | F09-7a` Q10); ходы других разделов его ключей
 * не читают: каждый зовёт `keywordsForTarget` со своим разделом. Исключение — `faq_write`: он читает
 * только `rankedKeywords` раздела `main_faq` без деления на главные и дополнительные, потому что
 * ключи для него — темы вопросов (блок `QUERIES` со ссылками `k1…` в промпте).
 */
export type SeoPromptTarget = Extract<
  SeoTarget,
  'summary' | 'analysis' | 'world_entity' | 'main_description' | 'main_meta' | 'main_faq'
>;

/** Ключи раздела для промпта: главные и дополнительные фразы в порядке частоты. */
export interface SeoPromptKeywords {
  primary: string[];
  secondary: string[];
}

/** Строка ядра для отбора: частота, группа и id для устойчивого порядка. */
export interface SeoKeywordRank {
  id: string;
  phrase: string;
  volume: number | null;
  tier: SeoVolumeTier | null;
}

export type KeywordReader = Pick<Prisma.TransactionClient, 'seoKeyword'>;

/**
 * Устойчивый порядок выборки под потолок строк ядра (частота, группа, id — без фразы: её порядок
 * в базе зависит от collation). Порядок раздела задаёт только код — `compareSeoRank`, тот же, что
 * у вкладки «SEO»: раздел читается целиком и сортируется в коде, «главные» — первые пять строк
 * раздела во вкладке (решение `F09 | F09-5 круг 3` E).
 */
const RANK_ORDER: Prisma.SeoKeywordOrderByWithRelationInput[] = [
  { volume: { sort: 'desc', nulls: 'last' } },
  { tier: { sort: 'asc', nulls: 'last' } },
  { id: 'asc' },
];

const RANK_SELECT = { id: true, phrase: true, volume: true, tier: true } as const;

/**
 * Строки раздела ядра версии в порядке частоты: число по убыванию, затем группа high/mid/low, при
 * равенстве — фраза, затем id (решения `F09 | F09-5` Q10, `круг 2` C); порядок задаёт код
 * (`compareSeoRank`, `круг 3` E), не collation базы. Раздел `excluded` сюда
 * не попадает по построению: отбор идёт по своему разделу. `world_entity` — строки одной сущности по ключу `entityKey`.
 */
export async function rankedKeywords(
  db: KeywordReader,
  versionId: string,
  target: SeoPromptTarget,
  entityKey?: string,
): Promise<SeoKeywordRank[]> {
  if (target === 'world_entity' && !entityKey) return [];
  const rows = await db.seoKeyword.findMany({
    where: {
      core: { bookVersionId: versionId },
      target,
      ...(target === 'world_entity'
        ? { worldEntity: { bookVersionId: versionId, key: entityKey } }
        : {}),
    },
    select: RANK_SELECT,
    orderBy: RANK_ORDER,
    take: SEO_CORE_MAX_KEYWORDS,
  });
  return rows.sort(compareSeoRank);
}

/**
 * Строки `world_entity` версии по ключу сущности — одним запросом на все сущности (или на
 * `entityKeys`), в порядке частоты внутри сущности.
 */
export async function rankedKeywordsByEntity(
  db: KeywordReader,
  versionId: string,
  entityKeys?: readonly string[],
): Promise<Map<string, SeoKeywordRank[]>> {
  const rows = await db.seoKeyword.findMany({
    where: {
      core: { bookVersionId: versionId },
      target: 'world_entity',
      worldEntity: {
        bookVersionId: versionId,
        ...(entityKeys ? { key: { in: [...entityKeys] } } : {}),
      },
    },
    select: { ...RANK_SELECT, worldEntity: { select: { key: true } } },
    orderBy: RANK_ORDER,
    take: SEO_CORE_MAX_KEYWORDS,
  });
  const byKey = new Map<string, SeoKeywordRank[]>();
  for (const { worldEntity, ...row } of rows) {
    if (!worldEntity) continue;
    const list = byKey.get(worldEntity.key) ?? [];
    list.push(row);
    byKey.set(worldEntity.key, list);
  }
  for (const list of byKey.values()) list.sort(compareSeoRank);
  return byKey;
}

/** Главные и дополнительные по порядку `rankedKeywords`. */
export function splitPromptKeywords(rows: readonly SeoKeywordRank[]): SeoPromptKeywords {
  return {
    primary: rows.slice(0, SEO_PRIMARY_LIMIT).map((r) => r.phrase),
    secondary: rows
      .slice(SEO_PRIMARY_LIMIT, SEO_PRIMARY_LIMIT + SEO_SECONDARY_LIMIT)
      .map((r) => r.phrase),
  };
}

/**
 * Ключи раздела версии для промпта хода (`tech.md` §6). Строк нет — `null`: блок не ставится,
 * промпт байт в байт прежний.
 */
export async function keywordsForTarget(
  db: KeywordReader,
  versionId: string,
  target: SeoPromptTarget,
  entityKey?: string,
): Promise<SeoPromptKeywords | null> {
  const rows = await rankedKeywords(db, versionId, target, entityKey);
  return rows.length === 0 ? null : splitPromptKeywords(rows);
}

/**
 * Текст блока ключей для `fenceAll`: пара [метка, текст]. Ограду ставит сам промпт вместе с
 * соседними блоками — имя ограды свободно и в их текстах.
 */
export function keywordBlock(k: SeoPromptKeywords): readonly [label: string, text: string] {
  const lines: string[] = [];
  if (k.primary.length > 0) lines.push('PRIMARY:', ...k.primary.map((p) => `- ${p}`));
  if (k.secondary.length > 0) lines.push('SECONDARY:', ...k.secondary.map((p) => `- ${p}`));
  return [SEO_KEYWORDS_LABEL, lines.join('\n')];
}

/**
 * Правила ключей для системного сообщения (`product.md` §6), одни на все ходы. Ставятся после
 * правил качества и перед правилом ограды; `name` — фактическое имя ограды блока ключей.
 */
export function seoKeywordRule(name: string, hasPrimary = true, ownName = false): string {
  const primary = hasPrimary
    ? 'Use at least one PRIMARY keyword in the title or the first paragraph and the other ' +
      'PRIMARY keywords somewhere in the text; use a SECONDARY keyword only where it fits the ' +
      'meaning, otherwise skip it.'
    : 'Use a SECONDARY keyword only where it fits the meaning, otherwise skip it.';
  return (
    `Search keywords: the ${name} block lists queries readers search for this page` +
    (hasPrimary ? ', PRIMARY and SECONDARY. ' : '. ') +
    'They are hints, never requirements: every rule above comes first. The facts of the book ' +
    'come before any keyword: a keyword never changes the plot, names, assessments or ' +
    'quotations, and a quotation is never edited to fit a keyword. ' +
    primary +
    ' Word forms and word order are free, in the grammar of the language you write in, as a ' +
    'living writer would put them; never insert a keyword verbatim when it reads as an ' +
    'ungrammatical fragment. Never use the same query verbatim more than twice' +
    (ownName ? " (the entity's own name is not limited)" : '') +
    '. Never list keywords and never highlight them.'
  );
}

/**
 * Те же ключи без главных — все как дополнительные: вызовам страницы, кроме первого (шаги 2-4
 * анализа, краткий пересказ), правило «главный в заголовке или первом абзаце» не даётся, иначе
 * вызовы вслепую повторяют одни и те же запросы на одной странице (решение `F09 | F09-5 круг 1`
 * S6).
 */
export function asSecondary(k: SeoPromptKeywords): SeoPromptKeywords {
  return { primary: [], secondary: [...k.primary, ...k.secondary] };
}

/**
 * Системное сообщение хода с правилом ключей — одна склейка на все ходы: правила качества,
 * пустая строка, правило ключей. `name` — фактическое имя ограды блока; `null` — ключей нет,
 * сообщение байт в байт прежнее.
 */
export function withSeoRule(
  system: string,
  seo: { name: string; keys: SeoPromptKeywords; ownName?: boolean } | null,
): string {
  return seo === null
    ? system
    : `${system}

${seoKeywordRule(seo.name, seo.keys.primary.length > 0, seo.ownName)}`;
}
