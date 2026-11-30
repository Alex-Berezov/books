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
    ].flat();
    for (const marker of markers) {
      expect(normalizeSeoPhrase(marker.replace(/\*/g, ''))).toBe(marker.replace(/\*/g, ''));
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
