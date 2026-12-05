import { LlmStageDefinition, LlmStageRegistry } from '../../llm/llm-stages.registry';
import {
  ANALYSIS_REVIEW_STAGE,
  ANALYSIS_WRITE_STAGE_DEFINITIONS,
} from '../analysis-write/analysis-write.constants';
import { WORLD_SELECT_DEFINITION } from '../world-write/world-write.constants';

/**
 * Ход «Write FAQ» (`F09-7a`, `features/F09-seo-core/tech.md` §8; решение `F09 | F09-7a`): пары
 * «вопрос — ответ» по ключам раздела `main_faq` с опорой на пересказ и анализ версии. Этап
 * `faq_write` пишет пары, этап `faq_review` — проверяющая внутри того же хода (Q6), как
 * `analysis_review` у хода анализа.
 */
export const FAQ_WRITE_STAGE = 'faq_write';
export const FAQ_REVIEW_STAGE = 'faq_review';

/** Вид задачи исполнителя хода (`ContentDraft` вида `faq_write`). */
export const FAQ_WRITE_TASK_KIND = 'faq_write';

/** Цель хода (Q9): модель просят о стольких парах, пишется сколько прошло опору. */
export const FAQ_TARGET = 5;
/** Пар в ответе модели сверх этого не разбирается: запас на отсев опорой и проверяющей. */
export const FAQ_CANDIDATES_MAX = 8;

/** Пределы пары в знаках: вопрос — одна фраза, ответ — одно-четыре предложения (`product.md` §9). */
export const FAQ_QUESTION_MAX = 200;
export const FAQ_ANSWER_MAX = 700;
/** Предложений в ответе не больше (`product.md` §9): больше — пара отброшена `TOO_MANY_SENTENCES`. */
export const FAQ_ANSWER_SENTENCES_MAX = 4;
/** Цитата опоры короче — не опора: два-три слова находятся в любом тексте. */
export const FAQ_QUOTE_MIN = 12;

/** Ключей `main_faq` в промпте — в порядке частоты, остальные не идут. */
export const FAQ_KEYWORDS_MAX = 60;
/**
 * Предел опоры в знаках: глава пересказа (целыми абзацами с начала, не влезший абзац и следующие
 * не идут — `clipSection`) и пересказ целиком (не влезшая глава пропускается, следующие пробуются).
 */
export const FAQ_SECTION_MAX = 6_000;
export const FAQ_SUMMARY_MAX = 40_000;
/** Предел анализа в знаках: не влезший блок пропускается; внешние блоки отбираются первыми. */
export const FAQ_ANALYSIS_MAX = 30_000;
/** Глав в оглавлении и глав пересказа в выборке. */
export const FAQ_TOC_MAX = 300;

/** Повторов с замечанием о форме у обоих вызовов. */
export const FAQ_REMARKS = 1;

/** Раздел ядра пуст: ход не стартует (решение `F09 | F09-7a` Q9, как `SEO_META_NO_KEYWORDS`). */
export const SEO_FAQ_NO_KEYWORDS = 'SEO_FAQ_NO_KEYWORDS';
/** У версии нет ни пересказа, ни анализа: опоры нет, ход не стартует (Q7). */
export const SEO_FAQ_NO_SOURCE = 'SEO_FAQ_NO_SOURCE';
/** Ответ модели не по форме после повтора: ход падает, пары не пишутся. */
export const SEO_FAQ_INVALID_RESPONSE = 'SEO_FAQ_INVALID_RESPONSE';
/** Данные хода не той формы: окончательный отказ, а не цикл. */
export const SEO_FAQ_STEP_UNKNOWN = 'SEO_FAQ_STEP_UNKNOWN';

/** Проверяющая — та же, что у анализа (`analysis_review`): другое семейство, чем автор хода. */
function reviewDefinition(): LlmStageDefinition {
  const review = ANALYSIS_WRITE_STAGE_DEFINITIONS.find((d) => d.stage === ANALYSIS_REVIEW_STAGE);
  if (!review) throw new Error(`LLM stage "${ANALYSIS_REVIEW_STAGE}" is not defined`);
  return { ...review, fallbacks: [...review.fallbacks], stage: FAQ_REVIEW_STAGE };
}

/** Автор — модель выбора хода мира, как у меты (`F09 | F09-6`): ответ строгой формы. */
export const FAQ_WRITE_STAGE_DEFINITIONS: LlmStageDefinition[] = [
  { ...WORLD_SELECT_DEFINITION, stage: FAQ_WRITE_STAGE, temperature: 0.3 },
  reviewDefinition(),
];

/** Регистрация этапов: видны на «LLM settings» и закреплены за задачей хода (аренда). */
export function registerFaqWriteStages(stages: LlmStageRegistry): void {
  for (const definition of FAQ_WRITE_STAGE_DEFINITIONS) stages.register(definition);
  stages.registerTaskStages(
    FAQ_WRITE_TASK_KIND,
    FAQ_WRITE_STAGE_DEFINITIONS.map((d) => d.stage),
  );
}
