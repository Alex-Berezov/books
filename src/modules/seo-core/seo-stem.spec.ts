import type { Language } from '@prisma/client';

jest.mock('snowball-stemmers', () => {
  const actual = jest.requireActual<typeof import('snowball-stemmers')>('snowball-stemmers');
  return { ...actual, newStemmer: jest.fn(actual.newStemmer) };
});

import { newStemmer } from 'snowball-stemmers';
import { seoStem } from './seo-stem';

/**
 * Основа слова на языке версии (F09-5, решение `F09 | F09-5` Q6): Snowball своего языка, словоформы
 * одного слова сводятся к одной основе; стеммер создаётся один раз на язык.
 */
describe('seoStem (F09-5)', () => {
  const cases: Array<[Language, string, string, string]> = [
    ['en', 'summaries', 'summary', 'summari'],
    ['es', 'libros', 'libro', 'libr'],
    ['fr', 'résumés', 'résumé', 'résum'],
    ['pt', 'resumos', 'resumo', 'resum'],
    ['ru', 'кончили', 'кончил', 'конч'],
  ];

  it.each(cases)('%s: «%s» and «%s» share the stem «%s»', (lang, a, b, stem) => {
    expect(seoStem(a, lang)).toBe(stem);
    expect(seoStem(b, lang)).toBe(stem);
  });

  it('the stemmer is of the language of the version, not English for all', () => {
    // английский Snowball не снимает русское окончание, а французский — английское
    expect(seoStem('кончили', 'en')).toBe('кончили');
    expect(seoStem('running', 'en')).toBe('run');
    expect(seoStem('running', 'fr')).not.toBe('run');
  });

  it('one stemmer per language: a repeat gives the same stem without a new stemmer', () => {
    jest.isolateModules(() => {
      // свежий модуль: кэш стеммеров пуст; фабрика мока общая — счётчик обнуляется
      const make = newStemmer as jest.MockedFunction<typeof newStemmer>;
      make.mockClear();
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.isolateModules отдаёт модуль только через require
      const fresh = require('./seo-stem') as typeof import('./seo-stem');
      for (const [lang, word, , stem] of cases) {
        expect(fresh.seoStem(word, lang)).toBe(stem);
        expect(fresh.seoStem(word, lang)).toBe(stem);
      }
      expect(make.mock.calls.map(([algorithm]) => algorithm)).toEqual([
        'english',
        'spanish',
        'french',
        'portuguese',
        'russian',
      ]);
    });
  });
});
