import { analysisPage } from '../../seo-core/seo-pages';
import type { SeoPromptKeywords } from '../../seo-core/prompt-keywords';
import { codeRemark, DraftRemark } from '../draft-quality/text-checks';
import { MEANING_STEP } from './analysis-write.constants';
import { AnalysisStepNumber, StepBlocks } from './analysis-write.data';
import {
  meaningKeys,
  quotePrimaries,
  StepPromptInput,
  writesKeyQuotes,
} from './analysis-write.prompts';

/** Что проверка знает о шаге: книга, ключи ядра, ответ шага и текст ключевых цитат. */
export interface QuoteKeyInput
  extends Pick<StepPromptInput, 'language' | 'bookTitle' | 'author' | 'alternativeTitles'> {
  step: AnalysisStepNumber;
  seo: SeoPromptKeywords | null;
  /** Блоки ответа шага - страница проверки собирается только из них. */
  blocks: StepBlocks;
  /** Текст ключевых цитат и стиля - та же переменная, что уходит в промпт шага 3. */
  keyQuoteTexts?: readonly string[];
}

/** Блоки шага 3, где ставится его главный (`KEY_FALLBACK`). */
const MEANING_PLACES = ['mainIdea', 'themes', 'symbols'] as const;

/**
 * Страница проверки - блоки ответа шага: в целом ходе каждый идёт в запись или в предложение, а
 * принятое предложение - текст страницы (`owns` не смотрится, решение арбитра 27.12.2026,
 * пересмотр круга 1). Пусто - проверять нечего.
 */
function ownPage(input: QuoteKeyInput, isQuotesStep: boolean): string | null {
  if (isQuotesStep) {
    if (!input.blocks.keyQuotes?.length) return null;
    return analysisPage({ keyQuotes: input.blocks.keyQuotes, style: input.blocks.style });
  }
  const places = MEANING_PLACES.filter((t) => input.blocks[t] !== undefined);
  if (places.length === 0) return null;
  return analysisPage(Object.fromEntries(places.map((t) => [t, input.blocks[t]])));
}

/**
 * Цитатный главный ключ стоит в ответе шага (`F09-9` п.7a, решения арбитра 27.12.2026: вариант B
 * без поля схемы и ревью круга 1). Шаг цитат - его `keyQuotes` и `style`, шаг 3 - `mainIdea`, темы
 * и символы, и только ключи, которые его промпт получил главными (`meaningKeys`). Отбор и «найден» -
 * одно правило с подачей ключей (`quotePrimaries`). Замечание зовёт одну переделку шага.
 */
export function quoteKeyRemarks(input: QuoteKeyInput): DraftRemark[] {
  const isQuotesStep = writesKeyQuotes(input.step);
  if (!input.seo || (!isQuotesStep && input.step !== MEANING_STEP)) return [];
  const page = ownPage(input, isQuotesStep);
  if (page === null) return [];
  const primary = isQuotesStep ? input.seo.primary : meaningKeys(input.seo, input).primary;
  const missing = quotePrimaries(primary, input, page).filter((k) => !k.found);
  const where = isQuotesStep ? 'keyQuotes' : 'mainIdea';
  const place = isQuotesStep
    ? 'the interpretation of the key quotation it fits best'
    : 'mainIdea or the title and the first sentence of the interpretation of the theme or symbol it fits best';
  return missing.map((k) =>
    codeRemark(
      'QUOTE_KEY_MISSING',
      where,
      `The PRIMARY keyword "${k.phrase}" is not in this answer. Write it into ${place}: ` +
        'all its words in the grammatical form the sentence needs, in one sentence.',
    ),
  );
}
