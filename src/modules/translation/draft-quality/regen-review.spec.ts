import { Prisma } from '@prisma/client';
import { LlmService, StageCallEstimator } from '../../llm/llm.service';
import { stageEstimatorFor } from '../llm-model-checks';
import { regenReview, stepReviewModels } from './regen-review';

jest.mock('../llm-model-checks', () => ({ stageEstimatorFor: jest.fn() }));

/** Оценщик с ценой `usd` за любой запрос - по нему видно, какой модели отдана оценка. */
const priced = (usd: string, contextLength: number | null = null): StageCallEstimator => ({
  maxTokens: 100,
  enabled: true,
  contextLength,
  estimate: () => new Prisma.Decimal(usd),
});

// Проверка перегенерации (решение арбитра `T252`): оценщик и модели снимка операции - из одного
// вызова `interactiveStageModels`; проверяющую `callIndependent` выбирает по семейству фактически
// ответившей модели автора, поэтому оценка - верхняя граница по всем моделям цепочек авторов.
describe('regenReview (T252)', () => {
  const PRICES: Record<string, string> = {
    'google/review': '0.1',
    'openai/luna': '0.5',
    'openai/luna:batch': '0.25',
    'd/pricey': '0.9',
  };
  // Цепочка проверки с моделями - как `stageCallModels`: запасная без цены (`unpriced`) пропускается.
  const llmOf = (
    chain: { model: string; fallbacks: string[] },
    authors: Record<string, string[]>,
    unpriced: readonly string[] = [],
  ) => ({
    interactiveStageModels: jest.fn().mockResolvedValue(chain),
    stageCallModels: jest.fn((stage: string, models?: { model: string; fallbacks: string[] }) =>
      Promise.resolve(
        models
          ? [models.model, ...models.fallbacks.filter((m) => !unpriced.includes(m))]
          : authors[stage],
      ),
    ),
  });
  beforeEach(() =>
    jest
      .mocked(stageEstimatorFor)
      .mockImplementation((_llm, _stage, model) => Promise.resolve(priced(PRICES[model ?? '']))),
  );
  afterEach(() => jest.clearAllMocks());

  it('prices the review by the dearest model callIndependent may reach for any model of the author chain', async () => {
    const llm = llmOf(
      { model: 'google/review', fallbacks: ['openai/luna', 'd/pricey'] },
      { analysis_cast_write: ['google/author', 'openai/author-fallback'] },
    );

    const got = await regenReview(llm as unknown as LlmService, 'analysis_review', [
      'analysis_cast_write',
    ]);

    // Ответил основной автор (google) - проверяет openai/luna, при её 429/5xx/обрыве - d/pricey;
    // ответила запасная (openai) - google/review, затем d/pricey. Граница - самая дорогая из них.
    expect(got.estimator.estimate({ messages: [] }).toString()).toBe('0.9');
    expect(got.models).toEqual(['google/review', 'openai/luna', 'd/pricey']);
    expect(llm.interactiveStageModels).toHaveBeenCalledTimes(1);
    expect(llm.interactiveStageModels).toHaveBeenCalledWith('analysis_review');
    expect(llm.stageCallModels).toHaveBeenCalledTimes(2);
    expect(llm.stageCallModels).toHaveBeenCalledWith('analysis_cast_write');
    // Цепочка проверки - через тот же `stageCallModels`, что у `callIndependent`, с моделями снимка.
    expect(llm.stageCallModels).toHaveBeenCalledWith('analysis_review', {
      model: 'google/review',
      fallbacks: ['openai/luna', 'd/pricey'],
    });
    expect(stageEstimatorFor).toHaveBeenCalledTimes(3);
    expect(stageEstimatorFor).toHaveBeenCalledWith(llm, 'analysis_review', 'openai/luna');
    expect(stageEstimatorFor).toHaveBeenCalledWith(llm, 'analysis_review', 'd/pricey');
    expect(stageEstimatorFor).toHaveBeenCalledWith(llm, 'analysis_review', 'google/review');
  });

  it('counts the authors of every named stage (a section with its tail in Summary)', async () => {
    const llm = llmOf(
      { model: 'google/review', fallbacks: ['openai/luna'] },
      { section: ['openai/a'], full: ['google/b'] },
    );

    const got = await regenReview(llm as unknown as LlmService, 'summary_review', [
      'section',
      'full',
    ]);

    expect(got.estimator.estimate({ messages: [] }).toString()).toBe('0.5');
    expect(llm.stageCallModels).toHaveBeenCalledTimes(3);
  });

  it('a :batch fallback without a price is skipped as callIndependent skips it: no 409, priced by X', async () => {
    jest
      .mocked(stageEstimatorFor)
      .mockImplementation((_llm, _stage, model) =>
        model === 'openai/luna:batch'
          ? Promise.reject(new Error('LLM_NO_PRICE'))
          : Promise.resolve(priced(PRICES[model ?? ''])),
      );
    const llm = llmOf(
      { model: 'openai/luna', fallbacks: ['openai/luna:batch'] },
      { summary_full_write: ['google/author'] },
      ['openai/luna:batch'],
    );

    const got = await regenReview(llm as unknown as LlmService, 'summary_review', [
      'summary_full_write',
    ]);

    expect(got.estimator.estimate({ messages: [] }).toString()).toBe('0.5');
    // Снимок операции - вся синхронная цепочка, как прежде.
    expect(got.models).toEqual(['openai/luna', 'openai/luna:batch']);
    expect(stageEstimatorFor).toHaveBeenCalledTimes(1);
    expect(stageEstimatorFor).toHaveBeenCalledWith(llm, 'summary_review', 'openai/luna');
  });

  it('no model of another family: priced by the first model of the chain', async () => {
    const llm = llmOf(
      { model: 'openai/luna', fallbacks: ['openai/luna:batch'] },
      { summary_full_write: ['openai/author'] },
    );

    const got = await regenReview(llm as unknown as LlmService, 'summary_review', [
      'summary_full_write',
    ]);

    expect(got.estimator.estimate({ messages: [] }).toString()).toBe('0.5');
    expect(stageEstimatorFor).toHaveBeenCalledTimes(1);
    expect(stageEstimatorFor).toHaveBeenCalledWith(llm, 'summary_review', 'openai/luna');
  });

  it('the upper estimator keeps the smallest known context and is off when any candidate is off', async () => {
    jest
      .mocked(stageEstimatorFor)
      .mockResolvedValueOnce(priced('0.1', 8000))
      .mockResolvedValueOnce({ ...priced('0.2', null), enabled: false });
    const llm = llmOf(
      { model: 'google/review', fallbacks: ['openai/luna'] },
      { s: ['google/a', 'openai/b'] },
    );

    const { estimator } = await regenReview(llm as unknown as LlmService, 'r', ['s']);

    expect(estimator.contextLength).toBe(8000);
    expect(estimator.enabled).toBe(false);
  });
});

describe('stepReviewModels (T252)', () => {
  const snapshot = {
    stages: [{ stage: 'world_review', model: 'openai/luna:batch', fallbacks: ['d/seek'] }],
  };

  it('a regeneration: the interactive chain built from the models of the operation snapshot', async () => {
    const interactiveStageModels = jest
      .fn()
      .mockResolvedValue({ model: 'openai/luna', fallbacks: ['openai/luna:batch'] });

    await expect(
      stepReviewModels({ interactiveStageModels }, 'world_review', snapshot, true),
    ).resolves.toEqual({
      call: { model: 'openai/luna', fallbacks: ['openai/luna:batch'] },
      measure: { model: 'openai/luna', fallbacks: ['openai/luna:batch'] },
    });
    expect(interactiveStageModels).toHaveBeenCalledTimes(1);
    expect(interactiveStageModels).toHaveBeenCalledWith('world_review', {
      model: 'openai/luna:batch',
      fallbacks: ['d/seek'],
    });
  });

  it('a step of the run: the call - the snapshot as it is, the measure - the live setting', async () => {
    const interactiveStageModels = jest.fn();

    await expect(
      stepReviewModels({ interactiveStageModels }, 'world_review', snapshot, false),
    ).resolves.toEqual({
      call: { model: 'openai/luna:batch', fallbacks: ['d/seek'] },
      measure: {},
    });
    expect(interactiveStageModels).not.toHaveBeenCalled();
  });

  it('a regeneration without a snapshot reads the live stage setting', async () => {
    const interactiveStageModels = jest.fn().mockResolvedValue({ model: 'm', fallbacks: [] });

    await stepReviewModels({ interactiveStageModels }, 'summary_review', null, true);
    expect(interactiveStageModels).toHaveBeenCalledTimes(1);
    expect(interactiveStageModels).toHaveBeenCalledWith('summary_review', {});
  });
});
