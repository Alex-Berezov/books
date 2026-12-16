import { BadRequestException } from '@nestjs/common';
import {
  assertChangedSlugFormat,
  assertChangedSlugLength,
  findFreeSlugSuggestion,
  findFreeSlugSuggestionOneByOne,
  SLUG_REGEX_README,
  SLUG_MAX_LENGTH,
  SLUG_MAX_LENGTH_MESSAGE,
  suggestedSlugCandidate,
} from './slug';

/** `LEGACY-437`: предел длины только у нового или изменённого слага. */
describe('assertChangedSlugLength', () => {
  const atLimit = 'a'.repeat(SLUG_MAX_LENGTH);
  const overLimit = 'a'.repeat(SLUG_MAX_LENGTH + 1);

  it('пропускает неизменный слаг длиннее предела и отсутствующий слаг', () => {
    expect(() => assertChangedSlugLength(overLimit, overLimit)).not.toThrow();
    expect(() => assertChangedSlugLength(undefined, overLimit)).not.toThrow();
  });

  it('отбивает изменённый и новый слаг длиннее предела, пропускает слаг на пределе', () => {
    expect(() => assertChangedSlugLength(overLimit, 'old')).toThrow(
      new BadRequestException(SLUG_MAX_LENGTH_MESSAGE),
    );
    expect(() => assertChangedSlugLength(overLimit, null)).toThrow(BadRequestException);
    expect(() => assertChangedSlugLength(atLimit, 'old')).not.toThrow();
    expect(() => assertChangedSlugLength(atLimit, null)).not.toThrow();
  });
});

/** `T220`: формат — тоже только у изменённого слага. */
describe('assertChangedSlugFormat', () => {
  it('пропускает неизменный слаг не по формату, отсутствующий слаг и `null`', () => {
    expect(() => assertChangedSlugFormat('Old_Slug', 'Old_Slug')).not.toThrow();
    expect(() => assertChangedSlugFormat(undefined, 'Old_Slug')).not.toThrow();
    expect(() => assertChangedSlugFormat(null, 'Old_Slug')).not.toThrow();
  });

  it('отбивает изменённый и новый слаг не по формату, пустую строку тоже', () => {
    for (const next of ['Harry-Potter', 'harry potter', 'harry-', 'harry_potter', 'гарри', '']) {
      expect(() => assertChangedSlugFormat(next, 'old')).toThrow(
        new BadRequestException(SLUG_REGEX_README),
      );
      expect(() => assertChangedSlugFormat(next, null)).toThrow(BadRequestException);
    }
    expect(() => assertChangedSlugFormat('harry-potter-2', 'old')).not.toThrow();
  });
});

describe('findFreeSlugSuggestion (T220)', () => {
  it('идёт пачками и возвращает первый свободный за границей пачки', async () => {
    const taken = new Set(Array.from({ length: 25 }, (_, i) => `book-${i + 2}`));
    const calls: string[][] = [];
    const free = await findFreeSlugSuggestion(
      'book',
      (candidates) => {
        calls.push(candidates);
        return Promise.resolve(new Set(candidates.filter((c) => taken.has(c))));
      },
      { batchSize: 10 },
    );
    expect(free).toBe('book-27');
    expect(calls).toHaveLength(3);
    expect(calls[0][0]).toBe('book-2');
    expect(calls[1][0]).toBe('book-12');
  });

  it('по одному кандидату: база первой только при includeBase', async () => {
    const taken = new Set(['book', 'book-2']);
    const isTaken = (c: string) => Promise.resolve(taken.has(c));
    expect(await findFreeSlugSuggestionOneByOne('book', isTaken)).toBe('book-3');
    expect(await findFreeSlugSuggestionOneByOne('book', isTaken, { includeBase: true })).toBe(
      'book-3',
    );
    expect(await findFreeSlugSuggestionOneByOne('fresh', isTaken, { includeBase: true })).toBe(
      'fresh',
    );
    expect(await findFreeSlugSuggestionOneByOne('fresh', isTaken)).toBe('fresh-2');
  });

  it('кандидат на границе длины не выходит за предел', async () => {
    const free = await findFreeSlugSuggestionOneByOne('a'.repeat(100), () =>
      Promise.resolve(false),
    );
    expect(free.length).toBeLessThanOrEqual(SLUG_MAX_LENGTH);
    expect(free.endsWith('-2')).toBe(true);
  });
});

describe('suggestedSlugCandidate', () => {
  it.each([
    [99, 2],
    [100, 2],
    [99, 10],
    [100, 10],
  ])('база из %i символов с суффиксом -%i не выходит за предел', (length, n) => {
    const candidate = suggestedSlugCandidate('a'.repeat(length), n);
    expect(candidate.length).toBeLessThanOrEqual(SLUG_MAX_LENGTH);
    expect(candidate.endsWith(`-${n}`)).toBe(true);
  });

  it('короткую базу не трогает', () => {
    expect(suggestedSlugCandidate('harry-potter', 2)).toBe('harry-potter-2');
  });

  it('снимает висячий дефис на месте обрезки', () => {
    // 97 символов, 98-й — дефис: под суффикс `-2` база режется до 98 и кончается дефисом.
    const base = `${'a'.repeat(97)}-bbbb`;
    expect(suggestedSlugCandidate(base, 2)).toBe(`${'a'.repeat(97)}-2`);
  });
});
