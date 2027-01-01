import { Prisma } from '@prisma/client';
import { EMPTY_BOOK_ANALYSIS } from '../../book-analysis/book-analysis-data';
import { LlmService, StageCallEstimator } from '../../llm/llm.service';
import { stageEstimatorFor } from '../llm-model-checks';
import { analysisUpperUsd, regenEstimators } from './analysis-estimate';
import { analysisPipelineUsd } from './analysis-write.steps';

jest.mock('../llm-model-checks', () => ({ stageEstimatorFor: jest.fn() }));
jest.mock('./analysis-write.steps', () => ({ analysisPipelineUsd: jest.fn() }));

/**
 * Строки «Analysis» оценки запуска (`F07-3b`; решение арбитра `F07 | F07-3b`, В1): та же функция,
 * что у ручного старта, сверху - пустые блоки, без досье и глоссария, главы с текстом, название
 * и автор исходника, язык цели; вход общий с Summary и читается один раз на оценку.
 */
describe('analysisUpperUsd', () => {
  const llm = {} as LlmService;
  const source = (chapters: Array<{ number: number; title: string; content: string }>) => ({
    chapters,
    extra: 4000,
    title: 'Book',
    author: 'Author',
  });

  beforeEach(() => {
    jest.mocked(stageEstimatorFor).mockResolvedValue({} as never);
    jest.mocked(analysisPipelineUsd).mockReturnValue(new Prisma.Decimal('0.7'));
  });

  afterEach(() => jest.clearAllMocks());

  it('по языку - вход ручного старта сверху на исходнике; главы без текста отброшены', async () => {
    const chapters = [
      { number: 1, title: 'One', content: '<p>Text.</p>' },
      { number: 2, title: 'Empty', content: '<p> </p>' },
    ];

    const result = await analysisUpperUsd(llm, source(chapters), ['fr', 'es']);

    expect([...result.keys()]).toEqual(['fr', 'es']);
    expect(result.get('fr')?.toString()).toBe('0.7');
    // Оценщики этапов - один раз на оценку, а не на язык: шесть этапов хода.
    expect(stageEstimatorFor).toHaveBeenCalledTimes(6);
    expect(analysisPipelineUsd).toHaveBeenCalledTimes(2);
    expect(analysisPipelineUsd).toHaveBeenNthCalledWith(
      1,
      expect.any(Object),
      {
        language: 'fr',
        dossier: null,
        glossary: null,
        bookTitle: 'Book',
        author: 'Author',
        stored: EMPTY_BOOK_ANALYSIS,
        merged: {},
        keyPage: { keyQuotes: [], style: [] },
        chapters: [chapters[0]],
        otherKeys: '',
      },
      4000,
    );
  });

  it('исходник без глав с текстом - пустой вход, а не отказ: цену даёт та же функция', async () => {
    const result = await analysisUpperUsd(llm, source([]), ['fr']);

    expect(result.get('fr')?.toString()).toBe('0.7');
    expect(analysisPipelineUsd).toHaveBeenCalledTimes(1);
    expect(analysisPipelineUsd).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ chapters: [] }),
      4000,
    );
  });
});

// Оценка перегенерации - автор этапа шага и синхронная проверка, без батч-оценщика проверки хода:
// его отказ (`LLM_NO_PRICE`) не закрывает перегенерацию (решение арбитра `T247 | code-review-круг-2`).
describe('regenEstimators (T247)', () => {
  afterEach(() => jest.clearAllMocks());

  it('builds the author of the step stage and the review of the interactive chain, nothing else', async () => {
    const author = { name: 'author' } as never;
    const review: StageCallEstimator = {
      maxTokens: 100,
      enabled: true,
      contextLength: 1000,
      estimate: () => new Prisma.Decimal('0.3'),
    };
    jest
      .mocked(stageEstimatorFor)
      .mockImplementation((_llm, stage) =>
        Promise.resolve(stage === 'analysis_review' ? review : author),
      );
    const interactiveStageModels = jest
      .fn()
      .mockResolvedValue({ model: 'openai/gpt-6-luna', fallbacks: ['openai/gpt-6-luna:batch'] });
    const stageCallModels = jest.fn(
      (_stage: string, models?: { model: string; fallbacks: string[] }) =>
        Promise.resolve(models ? [models.model, ...models.fallbacks] : ['qwen/author']),
    );
    const llm = { interactiveStageModels, stageCallModels } as unknown as LlmService;

    // Проверка - с цепочкой для снимка операции (`T252`), отбор семейства - по автору шага.
    const got = await regenEstimators(llm, 2);
    expect(got.author).toBe(author);
    expect(got.review.models).toEqual(['openai/gpt-6-luna', 'openai/gpt-6-luna:batch']);
    expect(got.review.estimator.estimate({ messages: [] }).toString()).toBe('0.3');
    // Обе модели цепочки - другого семейства, чем автор: callIndependent может дойти до любой.
    expect(stageEstimatorFor).toHaveBeenCalledTimes(3);
    expect(stageEstimatorFor).toHaveBeenCalledWith(
      llm,
      'analysis_review',
      'openai/gpt-6-luna:batch',
    );
    expect(stageEstimatorFor).toHaveBeenCalledWith(llm, 'analysis_quotes_write');
    expect(stageEstimatorFor).toHaveBeenCalledWith(llm, 'analysis_review', 'openai/gpt-6-luna');
    expect(interactiveStageModels).toHaveBeenCalledTimes(1);
    expect(stageCallModels).toHaveBeenCalledTimes(2);
    expect(stageCallModels).toHaveBeenCalledWith('analysis_quotes_write');
    expect(stageCallModels).toHaveBeenCalledWith('analysis_review', {
      model: 'openai/gpt-6-luna',
      fallbacks: ['openai/gpt-6-luna:batch'],
    });
  });
});
