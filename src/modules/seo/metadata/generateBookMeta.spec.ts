import type { Language } from '@prisma/client';
import type { VersionTraits } from '../../book/version-traits';
import { generateBookMeta } from './generateBookMeta';

/**
 * Шаблон меты книги без меты ядра (README `F09` D9, решение `F09 | F09-9 п.7b` 8): «бесплатно» и
 * чтение — при читалке, слушание и аудиокнига — при аудио, пересказ и анализ — когда они есть;
 * персонажи, темы, цитаты и главы шаблон не обещает.
 */
describe('generateBookMeta (F09-9 7b)', () => {
  const NOTHING: VersionTraits = {
    hasReader: false,
    hasAudio: false,
    hasSummary: false,
    hasAnalysis: false,
  };
  const READER: VersionTraits = { ...NOTHING, hasReader: true };
  const ALL: VersionTraits = {
    hasReader: true,
    hasAudio: true,
    hasSummary: true,
    hasAnalysis: true,
  };
  const meta = (language: Language, traits: VersionTraits, description: string | null = null) =>
    generateBookMeta({ title: 'T', author: 'A', description, language, traits });

  // Слова о слушании и аудио на каждом языке шаблона.
  const AUDIO: Record<Language, RegExp> = {
    en: /listen|audio/i,
    ru: /слуша|аудио/i,
    es: /escuch|audio/i,
    pt: /ouvi|ouç|audio/i,
    fr: /écout|audio/i,
  };
  const FREE: Record<Language, RegExp> = {
    en: /free/i,
    ru: /бесплатно/i,
    es: /gratis/i,
    pt: /grátis|gratuitamente/i,
    fr: /gratuit/i,
  };
  const LANGS = Object.keys(AUDIO) as Language[];

  it.each(LANGS)(
    '%s: a text version without audio promises reading for free and no audio',
    (lang) => {
      const m = meta(lang, READER);
      expect(`${m.title} ${m.description}`).not.toMatch(AUDIO[lang]);
      expect(m.title).toMatch(FREE[lang]);
      expect(m.description).toMatch(FREE[lang]);
    },
  );

  it.each(LANGS)('%s: an audio version promises listening', (lang) => {
    const m = meta(lang, { ...NOTHING, hasAudio: true });
    expect(m.title).toMatch(AUDIO[lang]);
    expect(m.description).toMatch(AUDIO[lang]);
  });

  it.each(LANGS)('%s: a version without reader and audio promises nothing free (4а)', (lang) => {
    const m = meta(lang, { ...NOTHING, hasSummary: true });
    expect(`${m.title} ${m.description}`).not.toMatch(FREE[lang]);
    expect(`${m.title} ${m.description}`).not.toMatch(AUDIO[lang]);
  });

  it('names a summary and an analysis only when the version has them', () => {
    expect(meta('en', READER).description).toBe('Read T by A online for free.');
    expect(meta('en', ALL).description).toBe(
      'Read and listen to T by A online for free. Read a short summary and an analysis of the book on Bibliaris.',
    );
    expect(meta('ru', { ...READER, hasAnalysis: true }).description).toBe(
      'Читайте «T» A онлайн бесплатно. Анализ книги на Bibliaris.',
    );
    expect(meta('en', NOTHING).description).toBe('T by A on Bibliaris.');
    expect(meta('en', { ...NOTHING, hasSummary: true }).description).toBe(
      'T by A. Read a short summary of the book on Bibliaris.',
    );
  });

  it.each(LANGS)('%s: no characters, themes, quotes or chapters are promised', (lang) => {
    const words =
      /characters|themes|quotes|chapters|персонаж|темы|цитат|глав|personaje|citas|capítulos|personage|citaç|thèmes|chapitres/i;
    expect(meta(lang, ALL).description).not.toMatch(words);
  });

  it('pt names the audiobook in Portuguese', () => {
    expect(meta('pt', { ...NOTHING, hasAudio: true }).description).toContain('audiolivro');
    expect(meta('pt', ALL).description).not.toContain('audiolibro');
  });

  it('a version description is used as is, without promises', () => {
    expect(meta('en', ALL, '<p>A novel.</p>').description).toBe('A novel.');
  });

  // Описание версии теперь до 3200 знаков (D8): в meta description уходит не больше 160.
  it('a long version description is cut to the meta limit', () => {
    const description = meta('en', ALL, `<p>${'Word '.repeat(700)}</p>`).description;
    expect(description.length).toBeLessThanOrEqual(160);
    expect(description.startsWith('Word Word')).toBe(true);
  });

  it('the title keeps the brand of en and the limits', () => {
    expect(meta('en', ALL).title).toBe('T by A | Read & Listen Free | Bibliaris');
    expect(meta('ru', NOTHING).title).toBe('T — A');
    const long = generateBookMeta({
      title: 'x'.repeat(100),
      author: 'A',
      language: 'en',
      traits: ALL,
    });
    expect(long.title.length).toBeLessThanOrEqual(65);
  });
});
