import type { Prisma, SeoTarget, SeoVolumeTier } from '@prisma/client';
import { SEO_CORE_MAX_KEYWORDS } from './seo-core.limits';
import {
  compareSeoRank,
  type SeoEntityForms,
  seoNameOnlyOwner,
  type SeoNameOnlyContext,
} from './seo-distribute';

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

/** Строки «нет страницы» без закреплённых редактором: его выбор не переносится на другую страницу (`F09 | F09-9` круг 3, F3). */
const noPageWhere = (versionId: string) =>
  ({
    core: { bookVersionId: versionId },
    target: 'world',
    noPage: true,
    editorLocked: false,
  }) as const;

/**
 * Вход `seoNameOnlyOwner`: чьи строки ищем, формы всех сущностей версии и хода (нормализованы;
 * при равной форме побеждает стоящая раньше) и названия книги.
 */
export interface SeoNameMatch {
  owner: string;
  entities: readonly SeoEntityForms[];
  names: SeoNameOnlyContext;
}

/**
 * Строки `world` «нет страницы» версии, голые относительно форм имени сущности по правилу 2
 * раскладки (`seoNameOnlyOwner`), в порядке частоты (`F09-9` п.10, решения `F09 | F09-8` Q9 и
 * `F09 | F09-9` круг 1): у свежего перевода мир пишется раньше, чем у ядра есть сущности, и запросы
 * о герое лежат в `World` без страницы. Строки со словами сверх имени («невеста курца», «марлоу и
 * курц») не берутся: страницы у них нет (Q2б). Строка — только победителю правила 2 среди всех сущностей
 * версии и хода: общая фамилия не уходит каждому брату (F1), форма скрытой сущности — никому (F2). `matchOf` читается, только если строки есть;
 * `null` — подбирать не по чему.
 */
export async function rankedNoPageKeywordsByForms(
  db: KeywordReader,
  versionId: string,
  matchOf: () => Promise<SeoNameMatch | null>,
): Promise<SeoKeywordRank[]> {
  const rows = await db.seoKeyword.findMany({
    where: noPageWhere(versionId),
    select: { ...RANK_SELECT, normalized: true },
    orderBy: RANK_ORDER,
    take: SEO_CORE_MAX_KEYWORDS,
  });
  if (rows.length === 0) return [];
  const match = await matchOf();
  if (match === null) return [];
  return rows
    .filter((row) => seoNameOnlyOwner(row.normalized, match.entities, match.names) === match.owner)
    .map((row) => ({ id: row.id, phrase: row.phrase, volume: row.volume, tier: row.tier }))
    .sort(compareSeoRank);
}

/**
 * Верх запасного блока для оценки хода мира (`worldSeoUpper`): самые длинные фразы строк `world`
 * «нет страницы» версии, не больше блока промпта. Блок любой сущности — подмножество этих строк, и
 * не длиннее этого; кандидатов к оценке ещё нет, поэтому отбор по формам здесь не делается — верх
 * выше отфильтрованного блока, но не ниже (уточнение решения `F09 | F09-9` круг 1, ревью круг 2).
 */
export async function longestNoPageKeywords(
  db: KeywordReader,
  versionId: string,
): Promise<SeoPromptKeywords | null> {
  const rows = await db.seoKeyword.findMany({
    where: noPageWhere(versionId),
    select: RANK_SELECT,
    orderBy: RANK_ORDER,
    take: SEO_CORE_MAX_KEYWORDS,
  });
  if (rows.length === 0) return null;
  const longest = [...rows]
    .sort((a, b) => b.phrase.length - a.phrase.length || a.id.localeCompare(b.id))
    .slice(0, SEO_PRIMARY_LIMIT + SEO_SECONDARY_LIMIT);
  return splitPromptKeywords(longest);
}

/** Разбор отметки покрытия строки (`seoKeywordUsageOf`): не той формы или нет - `null`. */
export type KeywordUsageReader = (usage: Prisma.JsonValue | null) => { found: boolean } | null;

/** Невзятые ключи раздела: сколько строк в разделе, есть ли строка без отметки и ключи для промпта. */
export interface UntakenKeywords {
  total: number;
  unmarked: boolean;
  keys: SeoPromptKeywords | null;
}

/**
 * Невзятые ключи раздела для правки «Revise» (`F10-1`, `features/F10-text-revision/tech.md` §3 п.1):
 * строки раздела в порядке `rankedKeywords` с отметкой покрытия `found === false`. Главные - невзятые
 * из первых `SEO_PRIMARY_LIMIT` строк раздела (ранг «главного» - по всему разделу, как у отметки
 * `usage.primary`), дополнительные - невзятые из остальных, до `SEO_SECONDARY_LIMIT`. Отметки нет
 * хотя бы у одной строки - `unmarked`: покрытие не посчитано (тихий пересчёт упал), и отбор идёт
 * после пересчёта, а строка без отметки в ключи не берётся. Ключи чужого раздела не идут по
 * построению: отбор - по своему разделу. `usageOf` - разбор `seoKeywordUsageOf` (сервис покрытия
 * сам читает этот файл).
 */
export async function untakenKeywords(
  db: KeywordReader,
  versionId: string,
  target: Exclude<SeoPromptTarget, 'world_entity'>,
  usageOf: KeywordUsageReader,
): Promise<UntakenKeywords> {
  const rows = await db.seoKeyword.findMany({
    where: { core: { bookVersionId: versionId }, target },
    select: { ...RANK_SELECT, usage: true },
    orderBy: RANK_ORDER,
    take: SEO_CORE_MAX_KEYWORDS,
  });
  rows.sort(compareSeoRank);
  const marks = rows.map((row) => usageOf(row.usage));
  const untaken = (from: number, to: number) =>
    rows
      .slice(from, to)
      .flatMap((row, i) => (marks[from + i]?.found === false ? [row.phrase] : []));
  const primary = untaken(0, SEO_PRIMARY_LIMIT);
  const secondary = untaken(SEO_PRIMARY_LIMIT, rows.length).slice(0, SEO_SECONDARY_LIMIT);
  return {
    total: rows.length,
    unmarked: marks.some((mark) => mark === null),
    keys: primary.length + secondary.length === 0 ? null : { primary, secondary },
  };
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
export function seoKeywordRule(
  name: string,
  hasPrimary = true,
  ownName = false,
  placed = false,
): string {
  const primary = !hasPrimary
    ? 'Use a SECONDARY keyword only where it fits the meaning, otherwise skip it.'
    : placed
      ? 'Use a PRIMARY keyword where the rule on keyword places below puts it into this answer, ' +
        'otherwise treat it like a SECONDARY keyword; use a SECONDARY keyword only where it fits ' +
        'the meaning, otherwise skip it.'
      : 'Use at least one PRIMARY keyword in the title or the first paragraph and the other ' +
        'PRIMARY keywords somewhere in the text; use a SECONDARY keyword only where it fits the ' +
        'meaning, otherwise skip it.';
  return (
    `Search keywords: the ${name} block lists queries readers search for this page` +
    (hasPrimary ? ', PRIMARY and SECONDARY. ' : '. ') +
    'They are hints, never requirements: every rule above comes first. The facts of the book ' +
    'come before any keyword: a keyword never changes the plot, names, assessments or ' +
    'quotations, and a quotation is never edited to fit a keyword. ' +
    primary +
    ' When a keyword has the title of the book, write the title in the same sentence as the ' +
    'other words of that keyword, and only there: do not repeat the title in other sentences for ' +
    'the sake of keywords. When a keyword has the name of the author, name the author at least ' +
    'once.' +
    ' Word forms and word order are free, in the grammar of the language you write in, as a ' +
    'living writer would put them; never insert a keyword verbatim when it reads as an ' +
    'ungrammatical fragment. Never use the same query verbatim more than twice' +
    (ownName ? " (the entity's own name is not limited)" : '') +
    '. Never list keywords and never highlight them.'
  );
}

/**
 * Те же ключи без главных — все как дополнительные: вызовам страницы, кроме верхнего текста (шаги
 * 1 и 4 анализа и regen не-верхних блоков; верхний — шаг 3, «Главная мысль»; шаг цитат с 26.12.2026
 * получает главные «по месту», решение `F09 | F09-9 п.7a`), правило «главный в заголовке или первом
 * абзаце» не даётся, иначе вызовы вслепую повторяют одни и те же запросы на одной странице (слово
 * владельца D7, решение `F09 | F09-9 п.7a` K; было S6б).
 */
export function asSecondary(k: SeoPromptKeywords): SeoPromptKeywords {
  return { primary: [], secondary: [...k.primary, ...k.secondary] };
}

/**
 * Только дополнительные, без главных фраз: полному пересказу, который стоит на одной странице
 * с «Очень кратко», — главные несёт верхний текст, второй их повтор на странице ведёт к переспаму
 * (слово владельца D7, решение `F09 | F09-9 п.7a` K).
 */
export function secondaryOnly(k: SeoPromptKeywords): SeoPromptKeywords | null {
  return k.secondary.length === 0 ? null : { primary: [], secondary: [...k.secondary] };
}

/**
 * Системное сообщение хода с правилом ключей — одна склейка на все ходы: правила качества,
 * пустая строка, правило ключей. `name` — фактическое имя ограды блока; `where` — подсказка хода,
 * куда класть ключ (анализ, «Очень кратко», `F09-9` п.7a), встаёт сразу за правилом; `placed` —
 * главные идут не в заголовок и первый абзац, а туда, куда их ставит `where` (шаг цитат анализа,
 * решение арбитра 26.12.2026, круг 2); `null` — ключей нет, сообщение байт в байт прежнее.
 */
export function withSeoRule(
  system: string,
  seo: {
    name: string;
    keys: SeoPromptKeywords;
    ownName?: boolean;
    where?: string;
    placed?: boolean;
  } | null,
): string {
  return seo === null
    ? system
    : `${system}

${seoKeywordRule(seo.name, seo.keys.primary.length > 0, seo.ownName, seo.placed)}${seo.where ? ` ${seo.where}` : ''}`;
}
