import { estimateInputTokens } from '../../llm/openrouter.client';
import { reviewInputFits } from './input-fits';

/** Вход шага - автор и проверяющая с запасом на ответ автора (`T257`, одна формула на три хода). */
describe('reviewInputFits', () => {
  const jsonSchema = { name: 'answer', schema: { type: 'object' } };
  const author = { messages: [{ role: 'user' as const, content: 'author' }], jsonSchema };
  // Схема ответа тоже оплачивается как вход (`estimateInputTokens`).
  const review = { messages: [{ role: 'user' as const, content: 'x'.repeat(500) }], jsonSchema };
  const input = {
    authorStage: 'summary_full_write',
    reviewStage: 'summary_review',
    author,
    review,
  };
  // Ответ автора сверху: 10 токенов × 4 символа.
  const answer = 10 * 4;
  const llmOf = (fits: boolean, maxInputChars: number | null) => ({
    stageFit: jest.fn().mockResolvedValue({ fits }),
    stageInputCeiling: jest.fn().mockResolvedValue({ maxInputChars }),
    getStageSetting: jest.fn().mockResolvedValue({ maxTokens: 10 }),
  });

  it.each([
    ['exactly at the ceiling fits', 0, true],
    ['one char over the ceiling does not fit', -1, false],
  ])('%s', async (_name, slack, expected) => {
    const llm = llmOf(true, estimateInputTokens(review) + answer + slack);
    await expect(reviewInputFits(llm, input)).resolves.toBe(expected);
    expect(llm.stageFit).toHaveBeenCalledTimes(1);
    expect(llm.stageFit).toHaveBeenCalledWith('summary_full_write', author);
    expect(llm.getStageSetting).toHaveBeenCalledTimes(1);
    expect(llm.getStageSetting).toHaveBeenCalledWith('summary_full_write');
  });

  it('the review is measured by the given chain; no chain - the live setting', async () => {
    const chain = { model: 'openai/review', fallbacks: [] };
    const llm = llmOf(true, null);
    await expect(reviewInputFits(llm, input, chain)).resolves.toBe(true);
    await expect(reviewInputFits(llm, input)).resolves.toBe(true);
    expect(llm.stageInputCeiling.mock.calls).toEqual([
      ['summary_review', chain],
      ['summary_review', {}],
    ]);
  });

  it('the author input does not fit - false without measuring the review', async () => {
    const llm = llmOf(false, 1_000_000);
    await expect(reviewInputFits(llm, input)).resolves.toBe(false);
    expect(llm.stageInputCeiling).not.toHaveBeenCalled();
    expect(llm.getStageSetting).not.toHaveBeenCalled();
  });
});
