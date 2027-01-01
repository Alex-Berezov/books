import type { Language, Prisma } from '@prisma/client';
import { readerNameForms } from '../book-world/book-world-data';
import { SEO_LEXICONS } from './lexicon';
import type { SeoNameOnlyContext } from './seo-distribute';
import { normalizeSeoPhrase, seoBookNames, type SeoBookNames } from './seo-normalize';

/** Потолок сущностей мира версии в затравке и правиле 2. */
export const SEO_CORE_MAX_ENTITIES = 500;

/**
 * Названия и автор версии для правил ядра и покрытия (`seoBookNames`, `seoRuleNames`) - один выбор на
 * сборку ядра, покрытие (`SeoUsageService`) и сверку цитатного главного хода анализа (`F09-12`).
 */
export const SEO_RULE_NAMES_SELECT = {
  title: true,
  alternativeTitles: true,
  author: true,
} satisfies Prisma.BookVersionSelect;

/**
 * Что читать у версии для правила 2: названия, автор, язык и сущности мира по ключу. Один выбор на
 * сборку ядра (`SeoCoreService.context`) и запасной подбор ключей мира (`world-write.seo.ts`) —
 * `F09-9`, решение `F09 | F09-9` круг 3, F6.
 */
export const SEO_RULE_VERSION_SELECT = {
  language: true,
  ...SEO_RULE_NAMES_SELECT,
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
} satisfies Prisma.BookVersionSelect;

export type SeoRuleVersion = Prisma.BookVersionGetPayload<{
  select: typeof SEO_RULE_VERSION_SELECT;
}>;

/** Словарь языка, название, альтернативные названия и автор версии — вход правил раскладки. */
export const seoRuleNames = (
  version: Pick<SeoRuleVersion, 'language' | 'title' | 'alternativeTitles' | 'author'>,
): SeoNameOnlyContext => seoRuleContextOf(version.language, seoBookNames(version));

/** Контекст правил из уже разобранных названий (`SeoUsageService.draftCoverageWithNames`) и языка. */
export const seoRuleContextOf = (language: Language, names: SeoBookNames): SeoNameOnlyContext => ({
  lexicon: SEO_LEXICONS[language],
  ...names,
});

/**
 * Порядок сущностей правила 2 — по ключу кодами символов: при равной форме побеждает первая, и
 * сравнение базы (collation сервера) дало бы сборке ядра и подбору ключей мира разных победителей.
 */
export const compareSeoKey = (a: { key: string }, b: { key: string }): number =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

/** Формы имени сущности (`readerNameForms`) в виде правил ядра, без повторов и пустых. */
export const seoNameForms = (entity: Parameters<typeof readerNameForms>[0]): string[] =>
  [...new Set(readerNameForms(entity).map(normalizeSeoPhrase))].filter((form) => form !== '');
