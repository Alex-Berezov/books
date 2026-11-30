import { normalizeSeoPhrase } from './seo-normalize';

describe('normalizeSeoPhrase (F09-1)', () => {
  it.each([
    ['ru: регистр и ё', 'Обломов  ЧЁМ закончился', 'обломов чем закончился'],
    [
      'ru: пунктуация и дефис',
      '«Обломов» — краткое содержание, по-главам!',
      'обломов краткое содержание по главам',
    ],
    ['en: curly apostrophe', 'Gatsby’s Character', "gatsby's character"],
    ['en: backtick apostrophe', 'Gatsby`s character', "gatsby's character"],
    ['fr: apostrophe and accents kept', 'L’Étranger résumé', "l'étranger résumé"],
    ['fr: cedilla kept', 'De quoi ÇA parle ?', 'de quoi ça parle'],
    [
      'es: tilde and accents kept',
      '¿Cómo termina Cien años de soledad?',
      'cómo termina cien años de soledad',
    ],
    ['pt: tilde and cedilla kept', 'Dom Casmurro — citações', 'dom casmurro citações'],
    ['spaces collapsed and trimmed', '  the   great\tgatsby \n', 'the great gatsby'],
    ['stray apostrophes dropped', "' gatsby '", 'gatsby'],
  ])('%s', (_case, input, expected) => {
    expect(normalizeSeoPhrase(input)).toBe(expected);
  });

  it('keeps diacritics apart: résumé and resume are two phrases', () => {
    expect(normalizeSeoPhrase('Résumé')).not.toBe(normalizeSeoPhrase('resume'));
  });

  it('NFC: a decomposed accent equals the composed one', () => {
    expect(normalizeSeoPhrase('résumé')).toBe(normalizeSeoPhrase('résumé'));
  });

  it('punctuation only is empty', () => {
    expect(normalizeSeoPhrase(' — !? ')).toBe('');
  });
});
