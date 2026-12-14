import { LlmStageDefinition, LlmStageRegistry } from '../../llm/llm-stages.registry';
import { WORLD_SELECT_DEFINITION } from '../world-write/world-write.constants';

/**
 * Ход «Generate meta from core» (`F09-6`, `features/F09-seo-core/tech.md` §7; решение `F09 | F09-6`
 * Q3): этап `seo_meta_write` — мета главной и описание версии. Модель и запасные — выбора хода мира,
 * как у сборки ядра (`F09 | F09-3` Q8): ответ строгой формы, новой модели не вводим.
 */
export const SEO_META_WRITE_STAGE = 'seo_meta_write';

/** Вид задачи исполнителя хода (`ContentDraft` вида `seo_meta_write`). */
export const SEO_META_WRITE_TASK_KIND = 'seo_meta_write';

/** Пределы длины меты (`tech.md` §7): проверяет код, длиннее — замечание модели. */
export const SEO_META_TITLE_MAX = 60;
export const SEO_META_DESCRIPTION_MAX = 155;

/**
 * Предел описания версии в знаках простого текста (README `F09` D8 «около 2000–3000», решение
 * `F09 | F09-9 п.7b` 1а): четыре-пять абзацев страницы книги, запас над целью промпта.
 */
export const SEO_DESCRIPTION_MAX = 3200;

/** Знаков пересказа в опоре (решение `F09 | F09-6` Q4): краткий и начало полного. */
export const SEO_META_SUMMARY_MAX = 6000;

/** Повторов с замечанием (форма или длина) — два: длина чаще формы промахивается на первом. */
export const SEO_META_REMARKS = 2;

/** Ответ модели не по форме, не в пределах или с числом вне опоры (`F09-9` п.8) после повторов: шаг `failed` с этой пометкой; ни одного готового шага — ход падает с ней (Q12). */
export const SEO_META_INVALID_RESPONSE = 'SEO_META_INVALID_RESPONSE';
/** Данные хода не той формы: окончательный отказ, а не цикл. */
export const SEO_META_STEP_UNKNOWN = 'SEO_META_STEP_UNKNOWN';
/** Оба раздела ядра пусты: ход не стартует (`tech.md` §7, отказ по пустому разделу). */
export const SEO_META_NO_KEYWORDS = 'SEO_META_NO_KEYWORDS';
/**
 * `main_meta` пуст, а описанию не на что опереться (Q13): вызывать нечего — ход не стартует
 * (решение `F09 | F09-6` Q16, правило Q9 «нечего вызывать — отказ до операции»).
 */
export const SEO_META_NOTHING_TO_WRITE = 'SEO_META_NOTHING_TO_WRITE';

/**
 * Мета и описание до 3200 знаков: на ответ ru около 3000 знаков нужно больше 1500 токенов, а при
 * 4000/3000 потолок рассуждений упал бы до минимума (решение `F09 | F09-9 п.7b` 1а).
 */
export const SEO_META_WRITE_STAGE_DEFINITIONS: LlmStageDefinition[] = [
  {
    ...WORLD_SELECT_DEFINITION,
    stage: SEO_META_WRITE_STAGE,
    temperature: 0.4,
    maxTokens: 6_000,
    reasoningAnswerReserve: 3_000,
  },
];

/** Регистрация этапа: виден на «LLM settings» и закреплён за задачей хода (аренда). */
export function registerSeoMetaWriteStages(stages: LlmStageRegistry): void {
  for (const definition of SEO_META_WRITE_STAGE_DEFINITIONS) stages.register(definition);
  stages.registerTaskStages(
    SEO_META_WRITE_TASK_KIND,
    SEO_META_WRITE_STAGE_DEFINITIONS.map((d) => d.stage),
  );
}
