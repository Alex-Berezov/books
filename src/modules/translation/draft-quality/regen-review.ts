import { Prisma } from '@prisma/client';
import { LlmService, StageCallEstimator } from '../../llm/llm.service';
import { independentModels } from '../check/semantic-check';
import { stageEstimatorFor } from '../llm-model-checks';
import { runStageModels, StageModels } from '../run/run-models';

/** Модели проверки шага: что позовёт вызов и чем меряется размер входа до него. */
export interface StepReviewModels {
  call: StageModels;
  /** Перегенерация - та же цепочка, что `call`; ход - живая настройка (`{}`), как до `T252`. */
  measure: StageModels;
}

/**
 * Модели проверки шага (анализ, Summary, World; `T247`, `T252`) - одно правило на три хода: ход -
 * модели снимка операции; перегенерацию одного блока ждёт редактор, поэтому перед `X:batch` встаёт
 * синхронная `X` (`LlmService.interactiveStageModels`), и вход перегенерации меряется той же
 * цепочкой, что её позовёт. Цепочка - снимка операции (`snapshot`), без снимка или без этапа в нём -
 * живая настройка.
 */
export async function stepReviewModels(
  llm: Pick<LlmService, 'interactiveStageModels'>,
  stage: string,
  snapshot: Prisma.JsonValue | null,
  regen: boolean,
): Promise<StepReviewModels> {
  const own = runStageModels(snapshot, null, stage);
  if (!regen) return { call: own, measure: {} };
  const call = await llm.interactiveStageModels(stage, own);
  return { call, measure: call };
}

/** Оценщик проверки перегенерации и модели для снимка её операции - из одного списка. */
export interface RegenReview {
  estimator: StageCallEstimator;
  /** Вся цепочка проверки: в `CreateOperationInput.models`, чтобы цена синхронной `X` попала в снимок. */
  models: string[];
}

/**
 * Проверка перегенерации на старте (решение арбитра `T252`): один вызов `interactiveStageModels` даёт
 * и оценщик, и модели снимка операции - оценка и снимок не расходятся. `callIndependent` зовёт все
 * модели цепочки другого семейства, чем фактически ответившая модель автора (переход к следующей -
 * по 429, 5xx, обрыву, отказу провайдера), а та до вызова неизвестна: кандидаты - все модели другого
 * семейства для каждой модели цепочек авторов `authorStages` (нет таких - вызова проверки не будет,
 * кандидат - первая модель цепочки), оценка - наибольшая из них. Так оценка - верхняя граница, и
 * лимит операции не отказывает проверке после оплаченного автора.
 */
export async function regenReview(
  llm: LlmService,
  stage: string,
  authorStages: readonly string[],
): Promise<RegenReview> {
  const [{ model, fallbacks }, ...authorChains] = await Promise.all([
    llm.interactiveStageModels(stage),
    ...authorStages.map((s) => llm.stageCallModels(s)),
  ]);
  const models = [model, ...fallbacks];
  // Цепочка, которую позовёт `callIndependent`: запасная без цены пропускается (`callModels`) -
  // `X:batch` без цены в оценку не идёт, иначе 409 `LLM_NO_PRICE` закрыл бы перегенерацию.
  const called = await llm.stageCallModels(stage, { model, fallbacks });
  const candidates = new Set(
    authorChains.flat().flatMap((author) => {
      const independent = independentModels(called, author);
      return independent.length > 0 ? independent : [model];
    }),
  );
  const estimators = await Promise.all(
    (candidates.size > 0 ? [...candidates] : [model]).map((m) => stageEstimatorFor(llm, stage, m)),
  );
  return { estimator: upperEstimator(estimators), models };
}

/** Верхняя граница оценщиков одного этапа: наибольшая оценка, наименьший известный контекст. */
function upperEstimator(estimators: readonly StageCallEstimator[]): StageCallEstimator {
  if (estimators.length === 1) return estimators[0];
  const contexts = estimators.map((e) => e.contextLength).filter((c): c is number => c !== null);
  return {
    maxTokens: Math.max(...estimators.map((e) => e.maxTokens)),
    enabled: estimators.every((e) => e.enabled),
    contextLength: contexts.length > 0 ? Math.min(...contexts) : null,
    estimate: (request, extraInputTokens) =>
      Prisma.Decimal.max(...estimators.map((e) => e.estimate(request, extraInputTokens))),
  };
}
