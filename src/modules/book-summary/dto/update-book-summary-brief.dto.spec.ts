import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UpdateBookSummaryBriefDto } from './update-book-summary-brief.dto';

/**
 * T266: «Очень кратко» без видимого текста после санитайзера - 400; очистка только явная
 * (`null`, `""`), ключ обязателен.
 */
const errorsOf = (body: Record<string, unknown>) =>
  validateSync(plainToInstance(UpdateBookSummaryBriefDto, body), {
    whitelist: true,
    forbidNonWhitelisted: true,
  }).map((e) => e.property);

describe('UpdateBookSummaryBriefDto', () => {
  it.each([['<p>текст</p>'], [null], ['']])('принимает %j', (brief) => {
    expect(errorsOf({ brief })).toEqual([]);
  });

  it.each([
    ['<p></p>'],
    ['<p>&nbsp;</p>'],
    ['<textarea>текст</textarea>'],
    ['<script>x</script>'],
    ['   '],
  ])('отбивает %j без видимого текста', (brief) => {
    expect(errorsOf({ brief })).toEqual(['brief']);
  });

  it('срезает опасный HTML до записи и держит предел длины', () => {
    const dto = plainToInstance(UpdateBookSummaryBriefDto, {
      brief: '<p>a</p><script>x</script>',
    });
    expect(dto.brief).toBe('<p>a</p>');
    expect(errorsOf({ brief: `<p>${'a'.repeat(100_000)}</p>` })).toEqual(['brief']);
    expect(errorsOf({ brief: 5 })).toEqual(['brief']);
  });

  it('ключ обязателен: {} - отказ', () => {
    expect(errorsOf({})).toEqual(['brief']);
  });
});
