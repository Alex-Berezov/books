import {
  keywordBlock,
  keywordsForTarget,
  rankedKeywordsByEntity,
  splitPromptKeywords,
  type KeywordReader,
  type SeoPromptKeywords,
} from '../../seo-core/prompt-keywords';

/**
 * Ключи SEO страницы сущности мира (`F09-5`, решение `F09 | F09-5` Q1): раздел `world_entity` по
 * ключу сущности. Герой, место, предмет, понятие, событие - да; пара - нет (её шаг ключи не
 * спрашивает). Строк нет - `null`, промпт байт в байт прежний.
 */
export const worldEntityKeywords = (
  db: KeywordReader,
  versionId: string,
  key: string,
): Promise<SeoPromptKeywords | null> => keywordsForTarget(db, versionId, 'world_entity', key);

/**
 * Ключи шага страницы сущности: шаг хода и перегенерация блока - ключи сущности
 * (`worldEntityKeywords`); перегенерация `imageBrief` - без ключей (`null`): ТЗ картинки - служебное
 * поле, не текст страницы (`seo-pages.ts`, `SERVICE_FIELDS`), ключам в нём не место.
 */
export const worldStepKeywords = (
  db: KeywordReader,
  versionId: string,
  key: string,
  regen: { block: string } | null,
): Promise<SeoPromptKeywords | null> =>
  regen?.block === 'imageBrief' ? Promise.resolve(null) : worldEntityKeywords(db, versionId, key);

/**
 * Ключи сверху для оценки хода (`worldPipelineUsd`, `WorldStepBounds.seo`): у каждой сущности версии
 * - её главные и дополнительные тем же отбором, что промпт шага (`rankedKeywordsByEntity` одним
 * запросом, `splitPromptKeywords`), из них самый длинный блок промпта. Шаг любой сущности несёт
 * блок не длиннее; ключей нет - `null`.
 */
export async function worldSeoUpper(
  db: KeywordReader,
  versionId: string,
): Promise<SeoPromptKeywords | null> {
  let best: SeoPromptKeywords | null = null;
  let bestLength = -1;
  for (const ranks of (await rankedKeywordsByEntity(db, versionId)).values()) {
    const keywords = splitPromptKeywords(ranks);
    const length = keywordBlock(keywords)[1].length;
    if (length > bestLength) {
      best = keywords;
      bestLength = length;
    }
  }
  return best;
}
