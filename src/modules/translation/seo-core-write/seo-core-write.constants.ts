import { LlmStageDefinition, LlmStageRegistry } from '../../llm/llm-stages.registry';
import { WORLD_SELECT_DEFINITION } from '../world-write/world-write.constants';

/**
 * Ход «Build SEO core» (`F09-3`; `books-app-docs/features/F09-seo-core/tech.md` §4): расширение
 * затравки моделью и разметка того, что не решили правила кода. Свои этапы, а не этапы мира: этап
 * закреплён за одним видом задачи (`registerTaskStages`), аренда считается от таймаутов своих этапов.
 * Модель и запасные — как у выбора хода мира `world_select` (решение арбитра `F09 | F09-3` Q8):
 * ответ строгой формы, новой модели не вводим.
 */
export const SEO_CORE_EXPAND_STAGE = 'seo_core_expand';
export const SEO_CORE_CLASSIFY_STAGE = 'seo_core_classify';

/** Вид задачи исполнителя хода (`ContentDraft` вида `seo_core_write`). */
export const SEO_CORE_WRITE_TASK_KIND = 'seo_core_write';

/** Потолок фраз расширения моделью (`tech.md` §4 шаг 2). */
export const SEO_EXPAND_MAX = 300;

/**
 * Строк в одном вызове разметки: вызов на всё ядро не уложился бы в ответ модели, а пакет — шаг хода,
 * обрыв теряет только его.
 */
export const SEO_CLASSIFY_BATCH = 100;

/** Ответ модели не по форме после повтора с замечанием: ход падает с этой причиной. */
export const SEO_WRITE_INVALID_RESPONSE = 'SEO_WRITE_INVALID_RESPONSE';
/** Данные хода не той формы (шаг вне хода): окончательный отказ, а не цикл. */
export const SEO_WRITE_STEP_UNKNOWN = 'SEO_WRITE_STEP_UNKNOWN';

/**
 * Ответ этапов длиннее, чем у выбора героев: до 300 фраз расширения и пакет из 100 разметок, — свой
 * предел ответа и запас под него (ревью `F09-3` круг 2: 8 000 с запасом 3 000 обрывали ответ, а после
 * обрыва повтора нет). Модель, запасные, температура и таймаут — выбора героев (Q8).
 */
const SEO_ANSWER_LIMITS = { maxTokens: 16_000, reasoningAnswerReserve: 9_000 } as const;

export const SEO_CORE_WRITE_STAGE_DEFINITIONS: LlmStageDefinition[] = [
  { ...WORLD_SELECT_DEFINITION, ...SEO_ANSWER_LIMITS, stage: SEO_CORE_EXPAND_STAGE },
  { ...WORLD_SELECT_DEFINITION, ...SEO_ANSWER_LIMITS, stage: SEO_CORE_CLASSIFY_STAGE },
];

/** Регистрация этапов хода: видны на «LLM settings» и закреплены за задачей хода (аренда). */
export function registerSeoCoreWriteStages(stages: LlmStageRegistry): void {
  for (const definition of SEO_CORE_WRITE_STAGE_DEFINITIONS) stages.register(definition);
  stages.registerTaskStages(
    SEO_CORE_WRITE_TASK_KIND,
    SEO_CORE_WRITE_STAGE_DEFINITIONS.map((d) => d.stage),
  );
}
