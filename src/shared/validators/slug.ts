import { BadRequestException } from '@nestjs/common';

export const SLUG_PATTERN = '^[a-z0-9]+(?:-[a-z0-9]+)*$';
export const SLUG_REGEX = new RegExp(SLUG_PATTERN);
/**
 * Предел длины слага на записи (`LEGACY-437`): Create-DTO и `check-slug` держат его `@MaxLength`, правка —
 * `assertChangedSlugLength` в сервисе (только у изменённого слага).
 * Копия на фронте — `SLUG_MAX_LENGTH` и `isSlugLengthAllowed` в `books-front/lib/utils/slug.ts`: менять вместе.
 */
export const SLUG_MAX_LENGTH = 100;
export const SLUG_MAX_LENGTH_MESSAGE = `Slug must be at most ${SLUG_MAX_LENGTH} characters long`;
export const SLUG_REGEX_README =
  'Lowercase: Latin letters and digits, separator is a hyphen. No spaces, no double or edge hyphens. Examples: "harry-potter", "book-123"';

/**
 * Предел длины у **изменённого** слага при правке (`LEGACY-437`). В Update-DTO его не поставить: DTO не знает
 * текущий слаг, а неизменный слаг старой записи длиннее предела не должен давать 400. Зовётся сервисом с текущим
 * слагом из запертой строки; `current: null` — записи ещё нет (создание мимо Create-DTO, импорт), предел всегда.
 * Новый слаг на создании через ручку держит `@MaxLength(SLUG_MAX_LENGTH)` в Create-DTO.
 */
export function assertChangedSlugLength(
  next: string | null | undefined,
  current: string | null,
): void {
  if (next && next !== current && next.length > SLUG_MAX_LENGTH) {
    throw new BadRequestException(SLUG_MAX_LENGTH_MESSAGE);
  }
}

/**
 * Кандидат подсказки свободного слага `<base>-<n>`, не длиннее `SLUG_MAX_LENGTH` (`LEGACY-437`): база обрезается
 * под суффикс, висячие дефисы снимаются — иначе к занятому слагу из 99-100 символов подсказка выходила за предел,
 * и Create-DTO отбивал её же.
 */
export function suggestedSlugCandidate(base: string, n: number): string {
  const suffix = `-${n}`;
  return `${base.slice(0, SLUG_MAX_LENGTH - suffix.length).replace(/-+$/, '')}${suffix}`;
}

/**
 * Формат у **изменённого** слага при правке (`LEGACY-437`, `T220`). Как и длина, в Update-DTO он стоять не может:
 * неизменный слаг старой записи, не подходящий под `SLUG_PATTERN`, при отправке формой «как есть» не должен
 * давать 400. `null` и отсутствующее поле — не смена; пустая строка — смена и отказ.
 */
export function assertChangedSlugFormat(
  next: string | null | undefined,
  current: string | null,
): void {
  if (next !== undefined && next !== null && next !== current && !SLUG_REGEX.test(next)) {
    throw new BadRequestException(SLUG_REGEX_README);
  }
}

/** Сколько кандидатов `<slug>-N` проверяет один запрос подсказки (`LEGACY-370`). */
export const SLUG_SUGGESTION_BATCH = 20;

/**
 * Первый свободный слаг подсказки: `<base>-2`, `<base>-3`, … — одна функция на пять писателей (`T220`).
 * `takenAmong` получает пачку кандидатов и возвращает занятые из неё; писатель, проверяющий по одному
 * кандидату, передаёт `batchSize: 1`. `includeBase` — сначала сам `baseSlug` (категории и теги отдают его,
 * если он свободен).
 */
export async function findFreeSlugSuggestion(
  baseSlug: string,
  takenAmong: (candidates: string[]) => Promise<ReadonlySet<string>>,
  options: { batchSize?: number; includeBase?: boolean } = {},
): Promise<string> {
  const batchSize = options.batchSize ?? SLUG_SUGGESTION_BATCH;
  let next = options.includeBase ? 1 : 2;
  for (;;) {
    const candidates = Array.from({ length: batchSize }, (_, i) =>
      next + i === 1 ? baseSlug : suggestedSlugCandidate(baseSlug, next + i),
    );
    const taken = await takenAmong(candidates);
    const free = candidates.find((candidate) => !taken.has(candidate));
    if (free !== undefined) return free;
    next += batchSize;
  }
}

/** `findFreeSlugSuggestion` для проверки «занят ли слаг» по одному кандидату. */
export function findFreeSlugSuggestionOneByOne(
  baseSlug: string,
  isTaken: (candidate: string) => Promise<boolean>,
  options: { includeBase?: boolean } = {},
): Promise<string> {
  return findFreeSlugSuggestion(
    baseSlug,
    async ([candidate]) => ((await isTaken(candidate)) ? new Set([candidate]) : new Set<string>()),
    { batchSize: 1, includeBase: options.includeBase },
  );
}
