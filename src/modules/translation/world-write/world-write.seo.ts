import type { Prisma } from '@prisma/client';
import {
  keywordBlock,
  keywordsForTarget,
  longestNoPageKeywords,
  rankedKeywordsByEntity,
  rankedNoPageKeywordsByForms,
  splitPromptKeywords,
  type KeywordReader,
  type SeoNameMatch,
  type SeoPromptKeywords,
} from '../../seo-core/prompt-keywords';
import {
  compareSeoKey,
  SEO_RULE_VERSION_SELECT,
  seoNameForms,
  seoRuleNames,
} from '../../seo-core/seo-rule-context';
import { runListOf, WORLD_LIST_TYPES, type WorldWriteData } from './world-write.data';

/** Чтение ключей страницы мира: строки ядра, версия (названия) и сохранённая сущность (формы). */
export type WorldKeywordReader = KeywordReader & Pick<Prisma.TransactionClient, 'bookVersion'>;

/** Сущность шага страницы: ключ и формы имени кандидата хода. */
export interface WorldKeywordEntity {
  key: string;
  name: string;
  aliases: readonly string[];
}

/**
 * Сущности хода, у которых будет своя страница: выбранные герои и списки мест, предметов, понятий и
 * событий — соперники за строку «нет страницы» (`F09 | F09-9` круг 3, F1). Не названная ни в одной
 * главе — не соперник: её шаг страницу не напишет.
 */
export const runKeywordEntities = (
  data: Pick<WorldWriteData, 'candidates' | 'places' | 'objects' | 'terms' | 'events'>,
): WorldKeywordEntity[] =>
  [
    ...(data.candidates ?? []),
    ...WORLD_LIST_TYPES.flatMap((type) => runListOf(data, type) ?? []),
  ].filter((e) => e.mentions.chapters.length > 0);

/**
 * Вход правила 2 для запасного подбора — выборка, названия и формы — общие со сборкой ядра
 * (`seo-rule-context.ts`): формы
 * сохранённых сущностей — только их собственные (форма, снятая редактором из aliases, через ход
 * не возвращается — `F09 | F09-9` круг 3, F4), сущностей хода, которых в версии ещё нет, — из ответа
 * хода. Строку берёт один победитель по самой длинной форме (F1); скрытые сущности стоят первыми:
 * при равной форме строка — никому (F2; сборка ядра, наоборот, отдаёт её видимой). Сама сущность скрыта — `null` (Q5: страницы у неё нет).
 */
async function nameMatch(
  db: WorldKeywordReader,
  versionId: string,
  entity: WorldKeywordEntity,
  run: readonly WorldKeywordEntity[],
): Promise<SeoNameMatch | null> {
  const version = await db.bookVersion.findUnique({
    where: { id: versionId },
    select: SEO_RULE_VERSION_SELECT,
  });
  if (!version) return null;
  const stored = version.worldEntities;
  const storedKeys = new Set(stored.map((e) => e.key));
  if (stored.some((e) => e.key === entity.key && !e.isVisible)) return null;
  const fresh = new Map(
    [...run, entity].filter((e) => !storedKeys.has(e.key)).map((e) => [e.key, e] as const),
  );
  const hidden = stored.filter((e) => !e.isVisible);
  const shown = [
    ...stored.filter((e) => e.isVisible).map((e) => ({ key: e.key, forms: seoNameForms(e) })),
    ...[...fresh.values()].map((e) => ({
      key: e.key,
      forms: seoNameForms({
        type: 'character',
        key: e.key,
        name: e.name,
        aliases: [...e.aliases],
        aliasExclusions: null,
      }),
    })),
  ].sort(compareSeoKey);
  return {
    owner: entity.key,
    entities: [
      ...hidden.map((e) => ({ id: e.key, forms: seoNameForms(e) })),
      ...shown.map(({ key, forms }) => ({ id: key, forms })),
    ],
    names: seoRuleNames(version),
  };
}

/**
 * Ключи SEO страницы сущности мира (`F09-5`, решение `F09 | F09-5` Q1): раздел `world_entity` по
 * ключу сущности. Герой, место, предмет, понятие, событие - да; пара - нет (её шаг ключи не
 * спрашивает). Строк сущности нет - строки `world` «нет страницы», голые относительно форм имени
 * кандидата по правилу 2 (`F09-9` п.10, решения `F09 | F09-8` Q9 и `F09 | F09-9` круг 1): у свежего
 * перевода сущностей в ядре ещё нет. Нет и их - `null`, промпт байт в байт прежний.
 */
export async function worldEntityKeywords(
  db: WorldKeywordReader,
  versionId: string,
  entity: WorldKeywordEntity,
  run: readonly WorldKeywordEntity[],
): Promise<SeoPromptKeywords | null> {
  const own = await keywordsForTarget(db, versionId, 'world_entity', entity.key);
  if (own !== null) return own;
  const byName = await rankedNoPageKeywordsByForms(db, versionId, () =>
    nameMatch(db, versionId, entity, run),
  );
  return byName.length === 0 ? null : splitPromptKeywords(byName);
}

/**
 * Ключи шага страницы сущности: шаг хода и перегенерация блока - ключи сущности
 * (`worldEntityKeywords`); перегенерация `imageBrief` - без ключей (`null`): ТЗ картинки - служебное
 * поле, не текст страницы (`seo-pages.ts`, `SERVICE_FIELDS`), ключам в нём не место.
 */
export const worldStepKeywords = (
  db: WorldKeywordReader,
  versionId: string,
  entity: WorldKeywordEntity,
  regen: { block: string } | null,
  run: readonly WorldKeywordEntity[],
): Promise<SeoPromptKeywords | null> =>
  regen?.block === 'imageBrief'
    ? Promise.resolve(null)
    : worldEntityKeywords(db, versionId, entity, run);

/**
 * Ключи сверху для оценки хода (`worldPipelineUsd`, `WorldStepBounds.seo`): у каждой сущности версии
 * - её главные и дополнительные тем же отбором, что промпт шага (`rankedKeywordsByEntity` одним
 * запросом, `splitPromptKeywords`), и верх запасного блока «нет страницы» (`longestNoPageKeywords`,
 * `F09-9` п.10) - из них самый длинный блок промпта. Шаг любой сущности несёт блок не длиннее;
 * ключей нет - `null`.
 */
export async function worldSeoUpper(
  db: KeywordReader,
  versionId: string,
): Promise<SeoPromptKeywords | null> {
  const blocks = [...(await rankedKeywordsByEntity(db, versionId)).values()].map((ranks) =>
    splitPromptKeywords(ranks),
  );
  const noPage = await longestNoPageKeywords(db, versionId);
  if (noPage !== null) blocks.push(noPage);
  let best: SeoPromptKeywords | null = null;
  let bestLength = -1;
  for (const keywords of blocks) {
    const length = keywordBlock(keywords)[1].length;
    if (length > bestLength) {
      best = keywords;
      bestLength = length;
    }
  }
  return best;
}
