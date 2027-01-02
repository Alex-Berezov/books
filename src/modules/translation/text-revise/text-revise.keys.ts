import { Language, Prisma } from '@prisma/client';
import { asSecondary, secondaryOnly, SeoPromptKeywords } from '../../seo-core/prompt-keywords';
import { analysisPage } from '../../seo-core/seo-pages';
import type { StoredBookAnalysis } from '../../book-analysis/book-analysis-data';
import {
  ANALYSIS_KEY_PLACES,
  meaningKeys,
  QUOTES_KEY_PLACES,
} from '../analysis-write/analysis-write.prompts';
import { briefKeyRule } from '../summary-write/summary-write.prompts';
import { ReviseTarget } from './text-revise.data';

/**
 * Раскладка невзятых ключей по цели (`F10-1`; `features/F10-text-revision/product.md` §3): главные -
 * туда, куда их отдаёт ход этого текста (`F09` D7). Пересказ: главные - «Очень кратко» (верхний
 * текст), полному - только дополнительные (`secondaryOnly`), раздел ключей не получает (README U14).
 * Анализ: «Главной мысли» - главные без цитатных, уже стоящих в цитатах (`meaningKeys`), ключевым
 * цитатам - главные «по месту», прочим блокам - все как дополнительные (`asSecondary`).
 */

/** Название, автор и сохранённый анализ версии - вход `meaningKeys`. */
export interface KeyLayoutContext {
  language: Language;
  title: string;
  author: string;
  alternativeTitles: Prisma.JsonValue;
  stored: StoredBookAnalysis;
}

export function layoutKeys(
  target: ReviseTarget,
  keys: SeoPromptKeywords,
  context: KeyLayoutContext,
): SeoPromptKeywords | null {
  if (target.kind === 'summary') {
    if (target.part === 'section') return null;
    return target.part === 'brief' ? keys : secondaryOnly(keys);
  }
  if (target.block === 'keyQuotes') return keys;
  if (target.block === 'mainIdea') {
    return meaningKeys(keys, {
      language: context.language,
      bookTitle: context.title,
      author: context.author,
      alternativeTitles: context.alternativeTitles,
      keyQuoteTexts: [
        analysisPage({ keyQuotes: context.stored.keyQuotes, style: context.stored.style }),
      ],
    });
  }
  return asSecondary(keys);
}

/** Подсказка хода к правилу ключей и главные «по месту» - как у хода этого текста. */
export function keyPlaces(
  target: ReviseTarget,
  keys: SeoPromptKeywords | null,
): { where?: string; placed?: boolean } {
  if (!keys) return {};
  if (target.kind === 'summary') {
    const where = target.part === 'brief' ? briefKeyRule(keys) : '';
    return where ? { where } : {};
  }
  return target.block === 'keyQuotes'
    ? { where: QUOTES_KEY_PLACES, placed: true }
    : { where: ANALYSIS_KEY_PLACES };
}
