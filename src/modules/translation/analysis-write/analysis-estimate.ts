import { Language, Prisma } from '@prisma/client';
import { EMPTY_BOOK_ANALYSIS } from '../../book-analysis/book-analysis-data';
import { LlmService, StageCallEstimator } from '../../llm/llm.service';
import { withChapterText } from '../content-draft/content-draft.text';
import { stageEstimatorFor } from '../llm-model-checks';
import { SectionUpperSource } from '../run/section-upper-source';
import {
  ANALYSIS_CAST_WRITE_STAGE,
  ANALYSIS_EXTERNAL_WRITE_STAGE,
  ANALYSIS_MEANING_WRITE_STAGE,
  ANALYSIS_QUOTES_WRITE_STAGE,
  ANALYSIS_READER_WRITE_STAGE,
  ANALYSIS_REVIEW_STAGE,
} from './analysis-write.constants';
import { STEP_STAGES } from './analysis-write.prompts';
import type { AnalysisStepNumber } from './analysis-write.data';
import { AnalysisEstimators, analysisPipelineUsd } from './analysis-write.steps';

/** Оценщики этапов хода анализа - общие у оценки ручного старта и оценки запуска (`F07-3b`). */
export async function analysisEstimators(llm: LlmService): Promise<AnalysisEstimators> {
  const [cast, quotes, meaning, reader, external, review] = await Promise.all([
    stageEstimatorFor(llm, ANALYSIS_CAST_WRITE_STAGE),
    stageEstimatorFor(llm, ANALYSIS_QUOTES_WRITE_STAGE),
    stageEstimatorFor(llm, ANALYSIS_MEANING_WRITE_STAGE),
    stageEstimatorFor(llm, ANALYSIS_READER_WRITE_STAGE),
    stageEstimatorFor(llm, ANALYSIS_EXTERNAL_WRITE_STAGE),
    stageEstimatorFor(llm, ANALYSIS_REVIEW_STAGE),
  ]);
  return { cast, quotes, meaning, reader, external, review };
}

/**
 * Оценщик проверки перегенерации блока: она идёт синхронной моделью (`interactiveStageModels`,
 * `T247`), а не батчем основной модели этапа - лимит операции считается по той цене, по которой
 * она будет резервировать, иначе синхронный резерв не влезает в лимит.
 */
export async function regenReviewEstimator(llm: LlmService): Promise<StageCallEstimator> {
  const { model } = await llm.interactiveStageModels(ANALYSIS_REVIEW_STAGE);
  return stageEstimatorFor(llm, ANALYSIS_REVIEW_STAGE, model);
}

/**
 * Оценщики перегенерации блока шага `step`: автор этапа шага - как у хода, проверка - синхронной
 * моделью (`regenReviewEstimator`). Батч-оценщик проверки хода здесь не строится: его отказ
 * (409 `LLM_NO_PRICE` у батч-модели без цены) не должен закрывать перегенерацию, которая идёт
 * синхронной моделью с ценой (решение арбитра `T247 | code-review-круг-2`).
 */
export async function regenEstimators(
  llm: LlmService,
  step: AnalysisStepNumber,
): Promise<{ author: StageCallEstimator; review: StageCallEstimator }> {
  const [author, review] = await Promise.all([
    stageEstimatorFor(llm, STEP_STAGES[step]),
    regenReviewEstimator(llm),
  ]);
  return { author, review };
}

/**
 * Строки «Analysis» оценки запуска перевода по языкам (`F07-3b`; `tech.md` §6; решение арбитра
 * `F07 | F07-3b`, В1): версии языка ещё нет - сверху, по главам, названию и автору исходника, на
 * языке перевода, все блоки пусты (каждый шаг пишет всё), досье и глоссария нет - вход плюс их
 * потолок. Та же функция, что у оценки ручного старта (`analysisPipelineUsd`); главы с текстом -
 * тем же фильтром, что `estimateOf`. Вход общий с Summary (`SectionUpperSource`, один раз на оценку).
 */
export async function analysisUpperUsd(
  llm: LlmService,
  source: SectionUpperSource,
  languages: readonly Language[],
): Promise<Map<Language, Prisma.Decimal>> {
  const calls = await analysisEstimators(llm);
  const withText = withChapterText(source.chapters);
  return new Map(
    languages.map((language) => [
      language,
      analysisPipelineUsd(
        calls,
        {
          language,
          dossier: null,
          glossary: null,
          bookTitle: source.title,
          author: source.author,
          stored: EMPTY_BOOK_ANALYSIS,
          merged: {},
          chapters: withText,
          otherKeys: '',
        },
        source.extra,
      ),
    ]),
  );
}
