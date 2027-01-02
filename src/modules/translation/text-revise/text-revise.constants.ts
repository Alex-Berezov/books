import { LlmStageDefinition, LlmStageRegistry } from '../../llm/llm-stages.registry';
import {
  SUMMARY_REVIEW_STAGE,
  SUMMARY_SECTION_WRITE_STAGE,
  SUMMARY_WRITE_STAGE_DEFINITIONS,
} from '../summary-write/summary-write.constants';

/**
 * Ход «Revise» (`F10-1`; `books-app-docs/features/F10-text-revision/tech.md` §3): правка сохранённого
 * текста пересказа и блоков анализа под невзятые ключи ядра и замечание редактора. Этапы - свои, с
 * умолчаниями автора раздела и проверяющей пересказа (решение арбитра `F10 | F10-1` В10): строка
 * `LlmStageSetting` этапа важнее умолчания, экран «LLM settings» показывает этапы из реестра.
 */
export const TEXT_REVISE_WRITE_STAGE = 'text_revise_write';
export const TEXT_REVISE_REVIEW_STAGE = 'text_revise_review';

/** Вид задачи исполнителя одной цели хода (`ContentDraft` вида `text_revise`). */
export const TEXT_REVISE_TASK_KIND = 'text_revise';

/** Умолчание этапа - копия умолчания этапа-образца под своим именем. */
function copyOf(stage: string, as: string): LlmStageDefinition {
  const found = SUMMARY_WRITE_STAGE_DEFINITIONS.find((d) => d.stage === stage);
  if (!found) throw new Error(`LLM stage "${stage}" has no definition`);
  return { ...found, fallbacks: [...found.fallbacks], stage: as };
}

export const TEXT_REVISE_STAGE_DEFINITIONS: LlmStageDefinition[] = [
  copyOf(SUMMARY_SECTION_WRITE_STAGE, TEXT_REVISE_WRITE_STAGE),
  copyOf(SUMMARY_REVIEW_STAGE, TEXT_REVISE_REVIEW_STAGE),
];

/** Регистрация этапов хода и их закрепление за задачей цели (аренда - от их таймаутов). */
export function registerTextReviseStages(stages: LlmStageRegistry): void {
  for (const definition of TEXT_REVISE_STAGE_DEFINITIONS) stages.register(definition);
  stages.registerTaskStages(
    TEXT_REVISE_TASK_KIND,
    TEXT_REVISE_STAGE_DEFINITIONS.map((d) => d.stage),
  );
}

/** Целей в одном запросе старта (`tech.md` §3, задание `F10-1` п.4). */
export const REVISE_TARGETS_MAX = 20;

/** Целей в одной строке хода (решение арбитра `F10 | F10-1` В1, В5): сверх - 409 `TEXT_REVISE_ROW_FULL`. */
export const REVISE_ROW_TARGETS_MAX = 200;

/**
 * Отказы хода (`F10-1`), коды 400 и 409. `TEXT_REVISE_NOTHING_TO_DO` - править нечего, `reason` -
 * первая причина по порядку `REVISE_NOTHING_REASONS` (решение арбитра `F10 | F10-1` В3);
 * `TEXT_REVISE_TARGET_UNKNOWN` - цель не из списка хода или повтор цели в запросе;
 * `TEXT_REVISE_TARGET_BUSY` - цель уже правится или ждёт решения (`building`/`proposed`) в открытой
 * строке версии (решение арбитра `F10 | F10-1 круг 1 Q4`); `TEXT_REVISE_NO_TEXT` - у цели нет
 * сохранённого текста; `TEXT_REVISE_ROW_FULL` - у открытой строки версии уже 200 целей;
 * `TEXT_REVISE_ONE_BY_ONE` - «Accept all» хода не принимает правки (решение `F10 | F10-1` В2);
 * `TEXT_REVISE_ITEM_UNKNOWN` - у строки нет цели с таким номером; `TEXT_REVISE_ITEM_NOT_PROPOSED` -
 * цель не предложение.
 */
export const TEXT_REVISE_NOTHING_TO_DO = 'TEXT_REVISE_NOTHING_TO_DO';
export const TEXT_REVISE_TARGET_UNKNOWN = 'TEXT_REVISE_TARGET_UNKNOWN';
export const TEXT_REVISE_TARGET_BUSY = 'TEXT_REVISE_TARGET_BUSY';
export const TEXT_REVISE_NO_TEXT = 'TEXT_REVISE_NO_TEXT';
export const TEXT_REVISE_ROW_FULL = 'TEXT_REVISE_ROW_FULL';
export const TEXT_REVISE_ONE_BY_ONE = 'TEXT_REVISE_ONE_BY_ONE';
export const TEXT_REVISE_ITEM_UNKNOWN = 'TEXT_REVISE_ITEM_UNKNOWN';
export const TEXT_REVISE_ITEM_NOT_PROPOSED = 'TEXT_REVISE_ITEM_NOT_PROPOSED';

/**
 * Причины `TEXT_REVISE_NOTHING_TO_DO` в порядке проверки (В3): раздел пересказа без замечания (ключей
 * у него нет, README U14; и у цели, чей раздел ядра пуст или чьи невзятые ключи раскладка отдала
 * другой цели - главные полного уходят в «Очень кратко», `F09` D7, решение `F10 | F10-1 круг 1 Q6`),
 * версия без ядра без замечания, все ключи раздела уже взяты текстом.
 */
export const REVISE_NOTHING_REASONS = [
  'no_keys_for_target',
  'no_seo_core',
  'all_keys_taken',
] as const;
export type ReviseNothingReason = (typeof REVISE_NOTHING_REASONS)[number];
