import type { Language } from '@prisma/client';
import { newStemmer, type SnowballStemmer } from 'snowball-stemmers';

/** Алгоритм Snowball на язык версии (`tech.md` §6, решение `F09 | F09-5` Q6). */
const SNOWBALL_ALGORITHM: Readonly<Record<Language, string>> = {
  en: 'english',
  es: 'spanish',
  fr: 'french',
  pt: 'portuguese',
  ru: 'russian',
};

const stemmers = new Map<Language, SnowballStemmer>();

/**
 * Основа слова на языке версии: словоформы одного слова сводятся к одной основе («кончили» и
 * «кончил» → «конч»). Вход - слово после `normalizeSeoPhrase` (нижний регистр, `ё` → `е`).
 */
export function seoStem(word: string, language: Language): string {
  let stemmer = stemmers.get(language);
  if (!stemmer) {
    stemmer = newStemmer(SNOWBALL_ALGORITHM[language]);
    stemmers.set(language, stemmer);
  }
  return stemmer.stem(word);
}
