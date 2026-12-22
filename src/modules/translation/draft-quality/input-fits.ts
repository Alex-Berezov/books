import type { LlmService } from '../../llm/llm.service';
import { ANSWER_CHARS_PER_TOKEN, estimateInputTokens } from '../../llm/openrouter.client';
import { ShapedRequest } from '../dossier/dossier.prompts';
import { StageModels } from '../run/run-models';

/** Шаг перед вызовом: этапы автора и проверяющей и их запросы (проверяющей - с пустым ответом). */
export interface StepFitInput {
  authorStage: string;
  reviewStage: string;
  author: ShapedRequest;
  /** Запрос проверяющей с пустым ответом автора. */
  review: ShapedRequest;
}

/**
 * Влезает ли вход шага (анализ, Summary, World; Р8 и решение арбитра `F07 | F07-1a`): запрос автора -
 * `stageFit` его этапа; запрос проверяющей - с пустым ответом плюс `maxTokens` автора в символах
 * (`ANSWER_CHARS_PER_TOKEN`) против границы проверяющей. Иначе проверяющая отпала бы `too_long` после
 * оплаченного шага автора.
 */
export async function reviewInputFits(
  llm: Pick<LlmService, 'stageFit' | 'stageInputCeiling' | 'getStageSetting'>,
  input: StepFitInput,
  /** Цепочка проверки, которую позовёт вызов (`stepReviewModels`, `T252`); без неё - живая настройка. */
  reviewModels: StageModels = {},
): Promise<boolean> {
  if (!(await llm.stageFit(input.authorStage, input.author)).fits) return false;
  const [{ maxInputChars }, author] = await Promise.all([
    llm.stageInputCeiling(input.reviewStage, reviewModels),
    llm.getStageSetting(input.authorStage),
  ]);
  if (maxInputChars === null) return true;
  const answer = author.maxTokens * ANSWER_CHARS_PER_TOKEN;
  return estimateInputTokens(input.review) + answer <= maxInputChars;
}
