import { Transform } from 'class-transformer';
import { SEARCH_QUERY_MAX_LENGTH } from '../constants/validation';

/**
 * Строка поиска длиннее `SEARCH_QUERY_MAX_LENGTH` режется до потолка, а не отбивается 400
 * (`LEGACY-471`, решение арбитра `T222`): поля поиска админки длину не держат, и длинная вставка
 * показывала бы ошибку вместо выдачи. Так же устроен публичный поиск карточек (`LEGACY-462`).
 * Обрезка идёт до проверок; `@MaxLength` рядом остаётся страховкой. Не строка проходит как есть.
 */
export const CutSearchQuery = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.slice(0, SEARCH_QUERY_MAX_LENGTH) : value,
  );
