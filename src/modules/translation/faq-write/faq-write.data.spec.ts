import { emptyFaqWriteData, faqSaveAhead, withFaqStepDone } from './faq-write.data';

/**
 * Шаг записи хода впереди — строящийся ход заменит черновики модели версии (решение арбитра
 * `F09 | F09-7b круг 4`). Признак читает данные хода тем же разбором, что и обработчик хода:
 * данные не по форме обработчик начинает с первого шага — и запись снова впереди.
 */
describe('faqSaveAhead', () => {
  const at = (step: number) => ({ ...emptyFaqWriteData(), step });

  it.each([1, 2, 3])('step %i: save is ahead', (step) => {
    expect(faqSaveAhead(at(step))).toBe(true);
  });

  it('save done (the step the save step itself writes): not ahead', () => {
    const saved = withFaqStepDone(at(3), 'save', 'done', { written: 2 });
    expect(saved.step).toBe(4);
    expect(faqSaveAhead(saved)).toBe(false);
  });

  it.each([
    ['null', null],
    ['not an object', 'x'],
    ['no steps', { step: 4, costUsd: '0' }],
    ['a step that is not a number', { ...emptyFaqWriteData(), step: '4' }],
  ])('%s: read as the start of the run, save ahead', (_name, raw) => {
    expect(faqSaveAhead(raw)).toBe(true);
  });
});
