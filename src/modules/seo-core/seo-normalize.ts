import type { Prisma } from '@prisma/client';
import { parseJsonStringArray } from '../../shared/prisma/json-string-array.util';

/**
 * Ключ уникальности запроса в ядре (F09-1, `tech.md` §2 `normalized`): одна фраза, набранная
 * по-разному, — одна строка ядра.
 *
 * Что сводится: регистр, `ё` → `е`, виды апострофа (`’`, `ʼ`, `` ` ``) → `'`, пунктуация и дефис
 * → пробел, повторные пробелы. Что **сохраняется**: диакритика es/fr/pt (`é`, `ñ`, `ç`, `ã`) —
 * «résumé» и «resume» в поиске разные запросы, сводить их нельзя.
 */
export function normalizeSeoPhrase(phrase: string): string {
  return phrase
    .normalize('NFC')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[’‘ʼ`´]/g, "'")
    .replace(/[^\p{L}\p{N}'\s]/gu, ' ')
    .replace(/(^|\s)'+|'+(?=\s|$)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Предел длины фразы из внешнего источника (GSC, DataForSEO), `tech.md` §10. */
export const SEO_EXTERNAL_PHRASE_MAX = 120;

/**
 * Фраза из GSC или подсказок DataForSEO (`tech.md` §10, ревью F09-4 круг 6): управляющие и
 * невидимые символы (`\p{Cc}`, `\p{Cf}` — нулевой байт, двунаправленные, нулевой ширины) вырезаются —
 * нулевой байт в `jsonb` Postgres отвергает, и шаг падал бы на каждом «Continue»; фраза длиннее 120 знаков
 * или пустая — не запрос читателя, отбрасывается (`null`), а не обрезается.
 */
export function externalSeoPhrase(raw: string): string | null {
  const phrase = cleanSeoPhrase(raw.replace(/[\p{Cc}\p{Cf}]/gu, ' '));
  return phrase === '' || phrase.length > SEO_EXTERNAL_PHRASE_MAX ? null : phrase;
}

/** Фраза для показа: как набрана, без повторных пробелов по краям и внутри. */
export function cleanSeoPhrase(phrase: string): string {
  return phrase.replace(/\s+/g, ' ').trim();
}

/** Слова нормализованной фразы. */
export function seoWords(normalized: string): string[] {
  return normalized === '' ? [] : normalized.split(' ');
}

/**
 * Значимое слово фразы: не служебное слово языка (`functionWords` словаря) и не короче трёх букв —
 * один признак на сборку ядра (называет ли фраза книгу) и покрытие (какие слова ключа требуются).
 */
export function isSignificantSeoWord(word: string, functionWords: ReadonlySet<string>): boolean {
  return word.length >= 3 && !functionWords.has(word);
}

/** Слово короче трёх букв и только из букв (`в`, `и`, `of`): служебное, даже если словарь его не знает; число — нет. */
export const isShortSeoWord = (word: string): boolean => word.length < 3 && /^\p{L}+$/u.test(word);

/** Название, альтернативные названия и автор версии — нормализованные (`normalizeSeoPhrase`). */
export interface SeoBookNames {
  title: string;
  altTitles: readonly string[];
  author: string;
}

/**
 * Названия и автор версии в форме правил ядра — один разбор на контекст сборки
 * (`SeoCoreService.context`) и покрытие (`SeoUsageService`, решение `F09 | F09-5 круг 6`).
 */
export function seoBookNames(version: {
  title: string;
  alternativeTitles: Prisma.JsonValue;
  author: string;
}): SeoBookNames {
  return {
    title: normalizeSeoPhrase(version.title),
    altTitles: (parseJsonStringArray(version.alternativeTitles) ?? [])
      .map(normalizeSeoPhrase)
      .filter((alt) => alt !== ''),
    author: normalizeSeoPhrase(version.author),
  };
}
