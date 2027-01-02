import { GLUED_TAGS, HTML_TAG, richHtmlInlineText } from '../../shared/sanitize/rich-html-text';

/**
 * Раскладка публичных страниц раздела для покрытия (`F09-5`): одна на принятый текст
 * (`SeoUsageService.refresh`) и на черновик хода (сводка в `data` хода) — иначе отметка `usage`
 * и сводка хода расходились бы на одном тексте (ревью `F09-5` круг 1, architecture).
 */

/*
 * Граница абзаца — перевод строки или любой тег (`HTML_TAG`, та же форма, что у
 * `richHtmlInlineText`), кроме строчного (`GLUED_TAGS`): блочный, `<br>`, `<img>`, незнакомый
 * (решение `F09 | F09-5 круг 3` E — правило, а не свой список блочных тегов). Принятый текст
 * хранится rich HTML (`<p>…</p><p>…</p>` без пробела между абзацами), черновик модели — простым
 * текстом.
 */

/**
 * Видимый текст страницы по абзацам — строками: теги сняты, сущности расшифрованы
 * (`richHtmlInlineText`, `LEGACY-500`), атрибуты (`href`) в текст не попадают. Абзац — отдельная
 * строка: слова ключа из разных абзацев не стоят в одном предложении.
 */
export function pageText(text: string): string {
  return text
    .replace(HTML_TAG, (whole, name?: string) =>
      GLUED_TAGS.has((name ?? '').toLowerCase()) ? whole : '\n',
    )
    .split(/\n+/u)
    .map(richHtmlInlineText)
    .filter((line) => line !== '')
    .join('\n');
}

/**
 * Имена служебных полей JSON раздела: ключи, идентификаторы, адреса, бриф картинки, источники и коды
 * (роль героя `main`/`secondary`/`minor` — фронт показывает вместо кода подпись) — не текст
 * страницы. Поле с окончанием `Key`/`Keys`/`Id`/`Ids`/`Url` — тоже.
 */
const SERVICE_FIELDS: ReadonlySet<string> = new Set([
  'key',
  'keys',
  'id',
  'slug',
  'slugs',
  'type',
  'kind',
  'url',
  'href',
  'path',
  'imageBrief',
  'imageBriefFor',
  'sources',
  'source',
  'countryCode',
  'language',
  'lang',
  'role',
]);
const SERVICE_SUFFIX = /(?:Key|Keys|Id|Ids|Url)$/u;

/** Служебное поле JSON раздела - не текст страницы; одно правило на `jsonTexts` и скелет правки `F10-1`. */
export const isServiceField = (name: string): boolean =>
  SERVICE_FIELDS.has(name) || SERVICE_SUFFIX.test(name);

/**
 * Тексты раздела из JSON-поля: строковые листья всех полей, кроме служебных (`SERVICE_FIELDS`).
 * Значение строки не разбирается — «Санкт-Петербург» и «D'Artagnan» остаются текстом.
 */
export function jsonTexts(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() === '' ? [] : [value];
  if (Array.isArray(value)) return value.flatMap(jsonTexts);
  if (value && typeof value === 'object') {
    return Object.entries(value)
      .filter(([name]) => !isServiceField(name))
      .flatMap(([, v]) => jsonTexts(v));
  }
  return [];
}

/** Тексты пересказа версии: «Очень кратко», полный и разделы `/summary/[n]` по порядку. */
export interface SummaryTexts {
  brief: string | null;
  full: string | null;
  sections: ReadonlyArray<{ title: string; text: string }>;
}

/**
 * Страницы пересказа: первая — главная (краткий и полный), за ней страница каждого раздела.
 * Ключи `summary` продвигают только главную (решение `F09 | F09-5 круг 1` S5): «найден» ищется
 * на ней одной (`SUMMARY_FOUND_PAGES`), разделы входят только в счёт переспама.
 */
export function summaryPages(t: SummaryTexts): string[] {
  const main = [t.brief ?? '', t.full ?? ''].map(pageText).filter((p) => p !== '');
  return [main.join('\n'), ...t.sections.map((s) => pageText(`${s.title}\n${s.text}`))];
}

/** Страниц пересказа, на которых ищется «найден»: только главная (S5). */
export const SUMMARY_FOUND_PAGES = 1;

/** Страница анализа: тексты всех полей анализа (`jsonTexts`) одной страницей. */
export function analysisPage(fields: unknown): string {
  return jsonTexts(fields).map(pageText).join('\n');
}

/** Страница сущности мира: имя, краткое и тексты блоков; роль — код, не текст (`SERVICE_FIELDS`). */
export function entityPage(e: { name: string; short?: string | null; blocks: unknown }): string {
  return [e.name, e.short ?? '', ...jsonTexts(e.blocks)]
    .map(pageText)
    .filter((t) => t !== '')
    .join('\n');
}
