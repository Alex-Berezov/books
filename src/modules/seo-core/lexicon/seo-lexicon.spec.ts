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

const ANALYSIS_INTENT: Record<Language, string[]> = {
  en: ['analysis', 'essay*'],
  es: ['análisis', 'analisis', 'ensayo'],
  fr: ['analyse*', 'dissertation', 'commentaire'],
  pt: ['análise*', 'analise*', 'redação', 'redacao'],
  ru: ['анализ*', 'сочинени*'],
};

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

  // Решения арбитра `F09 | F09-9 п.7a` 26.12.2026 (круги 2-4): поля словаря при своих списках -
  // цитатоподобные ⊇ цитаты, форма вопроса ⊂ начала вопроса, уступающие ⊂ пересказ; не строки в правилах.
  it('has quoteLike as a superset of quote', () => {
    expect(lexicon.quote.filter((m) => !lexicon.quoteLike.includes(m))).toEqual([]);
    expect(lexicon.quoteLike.length).toBeGreaterThan(lexicon.quote.length);
  });

  it('has questionIntent as a subset of questionStart', () => {
    expect(lexicon.questionIntent.filter((m) => !lexicon.questionStart.includes(m))).toEqual([]);
  });

  it('has summaryYielding as a subset of summary', () => {
    expect(lexicon.summaryYielding.filter((m) => !lexicon.summary.includes(m))).toEqual([]);
  });

  // Решение `F09 | F09-5 круг 6 PM`: жанр разбора — подмножество маркеров разбора, без слов темы
  // (список закреплён: слово темы в нём перестало бы требоваться для «найден»).
  it('has analysisIntent as a non-empty subset of analysis', () => {
    expect(lexicon.analysisIntent.length).toBeGreaterThan(0);
    expect(lexicon.analysisIntent.filter((m) => !lexicon.analysis.includes(m))).toEqual([]);
    expect(lexicon.analysisIntent).toEqual(ANALYSIS_INTENT[language]);
  });

  it('has a non-empty piracy list', () => {
    expect(lexicon.piracy.length).toBeGreaterThan(0);
  });

  it('writes every marker already normalized', () => {
    const markers = [
      lexicon.piracy,
      lexicon.character,
      lexicon.worldList,
      lexicon.characterStudy,
      lexicon.questionStart,
      lexicon.whereStart,
      lexicon.summary,
      lexicon.analysis,
      lexicon.analysisIntent,
      lexicon.quote,
      lexicon.question,
      lexicon.readOnline,
      lexicon.book,
      lexicon.about,
      lexicon.reviews,
      lexicon.functionWords,
    ].flat();
    expect(lexicon.questionStart).toEqual(expect.arrayContaining([...lexicon.whereStart]));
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
      characterStudy: lexicon.characterStudy,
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

// Хвост живой проверки F09-3 (ru, круг 3): «кончилось» без приставки — тоже вопрос о концовке,
// тот же раздел, что «закончилось» (main_faq, намерение question).
describe('SEO lexicon ru: ending questions without a prefix (F09-5)', () => {
  const lexicon = SEO_LEXICONS.ru;
  const ctx: SeoDistributeContext = {
    lexicon,
    title: normalizeSeoPhrase('Сердце тьмы'),
    author: normalizeSeoPhrase('Джозеф Конрад'),
    hasReader: true,
    entities: [{ id: 'kurtz', forms: [normalizeSeoPhrase('Курц')] }],
  };

  it.each([
    'сердце тьмы чем все кончилось',
    'как кончилось',
    'сердце тьмы чем кончилась',
    'как все кончилось сердце тьмы',
  ])('«%s» is an ending question: main_faq', (phrase) => {
    const placed = placeSeoPhrase(normalizeSeoPhrase(phrase), null, ctx);
    const reference = placeSeoPhrase(
      normalizeSeoPhrase('сердце тьмы чем все закончилось'),
      null,
      ctx,
    );
    expect({ target: placed.target, intent: placed.intent }).toEqual({
      target: reference.target,
      intent: reference.intent,
    });
    expect(placed).toMatchObject({ target: 'main_faq', intent: 'question' });
  });
});
