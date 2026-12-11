import type { SeoLexicon } from './lexicon';
import { cleanSeoPhrase, normalizeSeoPhrase } from './seo-normalize';

/** Герой мира для затравки: имя на странице героя идёт в шаблоны `{n}`. */
export interface SeoSeedEntity {
  name: string;
}

export interface SeoSeedCandidate {
  phrase: string;
  normalized: string;
}

/**
 * Затравка шаблонами (F09-1, `product.md` §3 п.1): шаблоны языка × название, автор и имена
 * героев мира — без модели и без провайдеров. Шаблоны `{n}` — про героя («характеристика»,
 * «образ», «who is»): места, предметы, термины, события и пары в них не подставляются (это делает
 * вызывающий, передавая только героев). Героя с именем из слов названия («Онегин» у «Евгения
 * Онегина») затравка не пропускает: «образ Онегина» — запрос про героя, правило 2 с маркером
 * отдаёт его сущности. Повторы по `normalizeSeoPhrase` сводятся в первую фразу.
 *
 * Альтернативные названия (`BookVersion.alternativeTitles`) идут в те же шаблоны, что и основное;
 * отличное только э/е — одной фразой-названием.
 * Темы анализа — целые фразы, а не ключи: этот источник из `product.md` §3 п.1 приходит
 * с расширением моделью (`F09-3`).
 */
export function seedSeoCandidates(
  lexicon: SeoLexicon,
  title: string,
  author: string,
  entities: readonly SeoSeedEntity[],
  altTitles: readonly string[] = [],
): SeoSeedCandidate[] {
  const out = new Map<string, string>();
  const add = (pattern: string, name: string, variant: string): void => {
    // Одна подстановка на все три метки и функцией, а не строкой: `$&`, `$'` в названии
    // String.replace иначе раскрывает, а `{a}` внутри названия подменился бы автором.
    const values: Record<string, string> = { t: variant, a: author, n: name };
    const clean = cleanSeoPhrase(pattern.replace(/\{([tan])\}/g, (_m, key: string) => values[key]));
    const normalized = normalizeSeoPhrase(clean);
    if (normalized !== '' && !out.has(normalized)) out.set(normalized, clean);
  };
  const titles = [title, ...altTitles];
  // Написание через э/е («Дориан Грэй») — то же название: сама фраза в ядре остаётся, шаблоны
  // по ней не размножаются (`F09-9`, калибровка). `ё` сводит `normalizeSeoPhrase`.
  const spelling = (value: string): string => normalizeSeoPhrase(value).replace(/э/g, 'е');
  const distinct = titles.filter(
    (value, i) => titles.findIndex((other) => spelling(other) === spelling(value)) === i,
  );
  for (const { pattern } of lexicon.seeds) {
    if (!pattern.includes('{n}')) {
      for (const variant of pattern === '{t}' ? titles : distinct) add(pattern, '', variant);
      continue;
    }
    for (const variant of distinct) {
      for (const entity of entities) add(pattern, entity.name, variant);
    }
  }
  return [...out].map(([normalized, phrase]) => ({ phrase, normalized }));
}
