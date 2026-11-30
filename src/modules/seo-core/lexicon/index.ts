import type { Language } from '@prisma/client';
import { SEO_LEXICON_EN } from './en';
import { SEO_LEXICON_ES } from './es';
import { SEO_LEXICON_FR } from './fr';
import { SEO_LEXICON_PT } from './pt';
import { SEO_LEXICON_RU } from './ru';
import type { SeoLexicon } from './seo-lexicon.types';

/** Словарь на каждый язык версии (F09-1, D5(4) — все пять языков сразу). */
export const SEO_LEXICONS: Readonly<Record<Language, SeoLexicon>> = {
  en: SEO_LEXICON_EN,
  es: SEO_LEXICON_ES,
  fr: SEO_LEXICON_FR,
  pt: SEO_LEXICON_PT,
  ru: SEO_LEXICON_RU,
};

export type { SeoLexicon, SeoSeedTemplate } from './seo-lexicon.types';
