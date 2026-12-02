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
