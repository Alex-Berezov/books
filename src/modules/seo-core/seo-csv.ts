/**
 * Выгрузка ядра в CSV (F09-1, `tech.md` §3; загрузки нет — решение арбитра `F09 | F09-1` п.11).
 * UTF-8 с BOM — Excel иначе читает кириллицу и диакритику как latin-1; разделитель `,`, перевод
 * строки `\r\n` (RFC 4180). Колонки: `phrase,target,entity,volume,tier,intent,exclude_reason`,
 * `entity` — ключ сущности мира (`BookWorldEntity.key`, п.2).
 *
 * Значение, начинающееся с `=`, `+`, `-`, `@`, табуляции или возврата каретки, Excel исполняет как
 * формулу: такое значение получает ведущий `'` (фразы приходят от модели и провайдеров).
 */

export const SEO_CSV_COLUMNS = [
  'phrase',
  'target',
  'entity',
  'volume',
  'tier',
  'intent',
  'exclude_reason',
] as const;

export type SeoCsvRow = Record<(typeof SEO_CSV_COLUMNS)[number], string | number | null>;

/** BOM: Excel без него читает UTF-8 как однобайтовую кодировку. */
const CSV_BOM = String.fromCharCode(0xfeff);

const FORMULA_START = /^[=+\-@\t\r]/;

function cell(value: string | number | null): string {
  if (value === null) return '';
  let text = String(value);
  if (typeof value === 'string' && FORMULA_START.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toSeoCsv(rows: readonly SeoCsvRow[]): string {
  const lines = [SEO_CSV_COLUMNS.join(',')];
  for (const row of rows) lines.push(SEO_CSV_COLUMNS.map((column) => cell(row[column])).join(','));
  return `${CSV_BOM}${lines.join('\r\n')}\r\n`;
}
