import { Language, SeoIntent } from '@prisma/client';
import { placeSeoPhrase, type SeoDistributeContext } from '../seo-distribute';
import { normalizeSeoPhrase } from '../seo-normalize';
import { seedSeoCandidates } from '../seo-seed';
import { SEO_LEXICONS } from '.';

/** Нейтральные название, автор и герой на каждом языке: ни одно слово не совпадает с маркером. */
const SAMPLE: Record<Language, { title: string; author: string; hero: string }> = {
  en: { title: 'Silent Harbor', author: 'Mary Stone', hero: 'Tom Reed' },
  es: { title: 'Puerto Callado', author: 'María Piedra', hero: 'Tomás Caña' },
  fr: { title: 'Le Port Muet', author: 'Marie Pierre', hero: 'Tom Roseau' },
  pt: { title: 'Porto Calado', author: 'Maria Pedra', hero: 'Tomé Junco' },
  ru: { title: 'Тихая гавань', author: 'Мария Каменева', hero: 'Фома Тростников' },
};

/**
 * Написание без диакритики латиницы: «análisis» → «analisis», «reseña» → «resena». Кириллица
 * не трогается: «й» — своя буква, а не «и» с ударением.
 */
const unaccented = (marker: string): string =>
  marker.replace(/[À-ɏ]/g, (c) => c.normalize('NFD').replace(/\p{M}/gu, ''));

/** Маркер `other` ловит написание `spelling`: то же слово или начало слова со `*`. */
const covers = (other: string, spelling: string): boolean =>
  other === spelling || (other.endsWith('*') && spelling.startsWith(other.slice(0, -1)));

const TARGETED_INTENTS = Object.values(SeoIntent).filter((intent) => intent !== 'offtopic');

describe.each(Object.values(Language))('SEO lexicon %s (F09-1)', (language) => {
  const lexicon = SEO_LEXICONS[language];
  const sample = SAMPLE[language];
  const ctx: SeoDistributeContext = {
    lexicon,
    title: normalizeSeoPhrase(sample.title),
    author: normalizeSeoPhrase(sample.author),
    hasReader: true,
    entities: [{ id: 'hero', forms: [normalizeSeoPhrase(sample.hero)] }],
  };

  it('has a seed template for every targeted intent', () => {
    const intents = new Set(lexicon.seeds.map((seed) => seed.intent));
    expect([...intents].sort()).toEqual([...TARGETED_INTENTS].sort());
  });

  it('has a non-empty piracy list', () => {
    expect(lexicon.piracy.length).toBeGreaterThan(0);
  });

  it('writes every marker already normalized', () => {
    const markers = [
      lexicon.piracy,
      lexicon.character,
      lexicon.worldList,
      lexicon.summary,
      lexicon.analysis,
      lexicon.quote,
      lexicon.question,
      lexicon.readOnline,
      lexicon.book,
      lexicon.about,
      lexicon.reviews,
      lexicon.functionWords,
    ].flat();
    for (const marker of markers) {
      expect(normalizeSeoPhrase(marker.replace(/\*/g, ''))).toBe(marker.replace(/\*/g, ''));
    }
  });

  // Хвост F09-3 (Q10): читатели набирают es/fr/pt без ударений — у каждого маркера с диакритикой
  // есть написание без неё (своим маркером или общим началом слова со `*`).
  it('has an unaccented spelling for every accented marker', () => {
    const lists = {
      character: lexicon.character,
      worldList: lexicon.worldList,
      summary: lexicon.summary,
      analysis: lexicon.analysis,
      quote: lexicon.quote,
      question: lexicon.question,
      readOnline: lexicon.readOnline,
      book: lexicon.book,
      about: lexicon.about,
      reviews: lexicon.reviews,
    };
    const missing = Object.entries(lists).flatMap(([name, list]) =>
      list
        .filter((marker) => unaccented(marker) !== marker)
        .filter((marker) => !list.some((other) => covers(other, unaccented(marker))))
        .map((marker) => `${name}: ${marker}`),
    );
    expect(missing).toEqual([]);
  });

  // Служебные слова (`F09-3` шаг 3): в виде `normalizeSeoPhrase`, по одному слову, от трёх букв
  // (короче служебными считаются и без списка), без повторов и не маркеры правил.
  it('lists function words as single normalized words of three letters or more', () => {
    expect(lexicon.functionWords.length).toBeGreaterThan(0);
    expect(new Set(lexicon.functionWords).size).toBe(lexicon.functionWords.length);
    for (const word of lexicon.functionWords) {
      expect(word).toMatch(/^\p{L}{3,}$/u);
      expect(normalizeSeoPhrase(word)).toBe(word);
    }
  });

  it('places every expanded template with its own intent and never excludes it', () => {
    const phrases = seedSeoCandidates(lexicon, sample.title, sample.author, [
      { name: sample.hero },
    ]);
    expect(phrases).toHaveLength(lexicon.seeds.length);
    for (const [i, seed] of lexicon.seeds.entries()) {
      const placed = placeSeoPhrase(phrases[i].normalized, null, ctx);
      expect({ pattern: seed.pattern, intent: placed.intent }).toEqual({
        pattern: seed.pattern,
        intent: seed.intent,
      });
      expect(placed.target).not.toBe('excluded');
    }
  });
});
