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

/** Фраза для показа: как набрана, без повторных пробелов по краям и внутри. */
export function cleanSeoPhrase(phrase: string): string {
  return phrase.replace(/\s+/g, ' ').trim();
}

/** Слова нормализованной фразы. */
export function seoWords(normalized: string): string[] {
  return normalized === '' ? [] : normalized.split(' ');
}
