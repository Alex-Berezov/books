/**
 * Типы пакета `snowball-stemmers` (своих у него нет): Snowball-стеммеры на JS, покрытие ключей
 * SEO-ядра (`F09-5`, решение `F09 | F09-5` Q6).
 */
declare module 'snowball-stemmers' {
  export interface SnowballStemmer {
    stem(word: string): string;
  }
  export function newStemmer(algorithm: string): SnowballStemmer;
}
