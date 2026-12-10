import type { Prisma } from '@prisma/client';
import { readerNameForms } from '../../book-world/book-world-data';
import { SEO_LEXICONS } from '../../seo-core/lexicon';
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
import { normalizeSeoPhrase, seoBookNames } from '../../seo-core/seo-normalize';

/** Чтение ключей страницы мира: строки ядра, версия (названия) и сохранённая сущность (формы). */
export type WorldKeywordReader = KeywordReader &
  Pick<Prisma.TransactionClient, 'bookWorldEntity' | 'bookVersion'>;

/** Сущность шага страницы: ключ и формы имени кандидата хода. */
export interface WorldKeywordEntity {
  key: string;
  name: string;
  aliases: readonly string[];
}

/**
 * Вход правила 2 для запасного подбора — тот же, что у сборки ядра (`SeoCoreService.context`):
 * словарь языка версии, `seoBookNames` версии и формы `readerNameForms` (ревью F09-9 круг 2).
 * Сохранённая сущность — только её имя, формы и исключения, как у сборки ядра (форма, снятая
 * редактором из aliases, через ход не возвращается — `F09 | F09-9` круг 3, F4); скрыта — `null`: по Q5 у неё
 * нет страницы, ключи «нет страницы» ей не положены. Сущности нет — герой хода без исключений.
 */
async function nameMatch(
  db: WorldKeywordReader,
  versionId: string,
  entity: WorldKeywordEntity,
): Promise<SeoNameMatch | null> {
  const [version, stored] = await Promise.all([
    db.bookVersion.findUnique({
      where: { id: versionId },
      select: { language: true, title: true, alternativeTitles: true, author: true },
    }),
    db.bookWorldEntity.findUnique({
      where: { bookVersionId_key: { bookVersionId: versionId, key: entity.key } },
      select: { type: true, name: true, aliases: true, aliasExclusions: true, isVisible: true },
    }),
  ]);
  if (!version || stored?.isVisible === false) return null;
  const forms = stored
    ? readerNameForms({ ...stored, key: entity.key })
    : readerNameForms({
        type: 'character',
        key: entity.key,
        name: entity.name,
        aliases: [...entity.aliases],
        aliasExclusions: null,
      });
  const names = seoBookNames(version);
  return {
    forms: [...new Set(forms.map(normalizeSeoPhrase))].filter((form) => form !== ''),
    names: { lexicon: SEO_LEXICONS[version.language], ...names },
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
): Promise<SeoPromptKeywords | null> {
  const own = await keywordsForTarget(db, versionId, 'world_entity', entity.key);
  if (own !== null) return own;
  const byName = await rankedNoPageKeywordsByForms(db, versionId, () =>
    nameMatch(db, versionId, entity),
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
): Promise<SeoPromptKeywords | null> =>
  regen?.block === 'imageBrief'
    ? Promise.resolve(null)
    : worldEntityKeywords(db, versionId, entity);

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
