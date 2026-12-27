import { Prisma, type SeoTarget } from '@prisma/client';
import type { GscRow } from './providers/gsc.client';
import { externalSeoPhrase, normalizeSeoPhrase } from './seo-normalize';

/** Раздел-подсказка GSC (`tech.md` §5): страница, на которой запрос показывался чаще. */
export interface SeoGscHint {
  target: Exclude<SeoTarget, 'main_meta' | 'main_faq' | 'excluded'>;
  worldEntityId: string | null;
}

/** Запрос GSC по страницам версии: сумма за 28 дней и подсказка раздела. */
export interface SeoGscHit {
  phrase: string;
  normalized: string;
  impressions: number;
  clicks: number;
  /** Средняя позиция, взвешенная показами. */
  position: number;
  hint: SeoGscHint | null;
}

/** Путь страниц версии: `/{lang}/book/{slug}` (slug версии, иначе книги — как карта сайта фронта). */
export const seoBookPath = (language: string, slug: string): string => `/${language}/book/${slug}`;

/**
 * Раздел по странице (решение `F09 | F09-4` Q5): главная — `main_description` (не мета), `/summary`
 * и главы пересказа — `summary`, `/analysis` — `analysis`, `/wiki` — `world`, страница сущности —
 * `world_entity` (сущность версии по ключу; ключа нет — `world`). Читалка, аудио и прочее — без
 * подсказки.
 */
export function gscHintOf(
  pageUrl: string,
  bookPath: string,
  entityIdByKey: ReadonlyMap<string, string>,
): SeoGscHint | null {
  const rest = bookPageRest(pageUrl, bookPath);
  if (rest === null) return null;
  if (rest.length === 0) return { target: 'main_description', worldEntityId: null };
  const [section, sub] = rest;
  if (section === 'summary') return { target: 'summary', worldEntityId: null };
  if (section === 'analysis' && rest.length === 1)
    return { target: 'analysis', worldEntityId: null };
  if (section !== 'wiki' || rest.length > 2) return null;
  if (sub === undefined) return { target: 'world', worldEntityId: null };
  const key = decodeSegment(sub);
  const id = key === null ? undefined : entityIdByKey.get(key);
  return id
    ? { target: 'world_entity', worldEntityId: id }
    : { target: 'world', worldEntityId: null };
}

/**
 * Страница этой версии: путь равен `bookPath` или продолжает его через `/` (`/book/x-2` — не
 * страница `/book/x`); результат — сегменты после пути книги, не страница или не адрес — `null`.
 * Одно правило для фильтра GSC (`onPagePath`) и подсказки раздела (ревью F09-4 круг 3).
 */
export function bookPageRest(pageUrl: string, bookPath: string): string[] | null {
  let path: string;
  try {
    path = new URL(pageUrl).pathname;
  } catch {
    return null;
  }
  if (path !== bookPath && !path.startsWith(`${bookPath}/`)) return null;
  return path
    .slice(bookPath.length)
    .split('/')
    .filter((segment) => segment !== '');
}

/** Сегмент пути без процентной кодировки; битая (`%E0%A4`) — `null`, а не `URIError` шага. */
function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/** Запросы GSC страниц версии по убыванию показов, затем кликов (сборка и еженедельный проход). */
export function rankedGscHits(
  rows: readonly GscRow[],
  input: {
    bookPath: string;
    entities: ReadonlyArray<{ id: string; key: string; visible: boolean }>;
  },
): SeoGscHit[] {
  const entityIdByKey = new Map(
    input.entities.filter((e) => e.visible).map((e) => [e.key, e.id] as const),
  );
  return gscHits(rows, input.bookPath, entityIdByKey).sort(
    (a, b) => b.impressions - a.impressions || b.clicks - a.clicks,
  );
}

/** Порядок разделов `product.md` §1 при равных показах и кликах. */
const HINT_ORDER: readonly SeoGscHint['target'][] = [
  'main_description',
  'summary',
  'analysis',
  'world',
  'world_entity',
];

/**
 * Строки GSC в запросы версии: свод по `normalizeSeoPhrase` (сумма показов и кликов, позиция —
 * среднее по показам), подсказка — страница с наибольшими показами, затем кликами, затем порядок
 * разделов (Q5). Пустая после нормализации фраза отбрасывается. Позиция округляется до двух знаков
 * десятично (половина вверх, как `Decimal(6,2)` в базе), а не `Math.round` по двоичному числу: 1.005
 * даёт 1.01, а не 1.00 (`T244`, `LEGACY-520`).
 */
export function gscHits(
  rows: readonly GscRow[],
  bookPath: string,
  entityIdByKey: ReadonlyMap<string, string>,
): SeoGscHit[] {
  const byQuery = new Map<
    string,
    {
      phrase: string;
      impressions: number;
      clicks: number;
      weighted: Prisma.Decimal;
      pages: GscRow[];
    }
  >();
  for (const row of rows) {
    const phrase = externalSeoPhrase(row.query);
    if (phrase === null) continue;
    const normalized = normalizeSeoPhrase(phrase);
    if (normalized === '') continue;
    const acc = byQuery.get(normalized) ?? {
      phrase,
      impressions: 0,
      clicks: 0,
      weighted: new Prisma.Decimal(0),
      pages: [],
    };
    acc.impressions += row.impressions;
    acc.clicks += row.clicks;
    acc.weighted = acc.weighted.plus(new Prisma.Decimal(row.position).times(row.impressions));
    acc.pages.push(row);
    byQuery.set(normalized, acc);
  }
  return [...byQuery.entries()].map(([normalized, acc]) => {
    const hinted = acc.pages
      .map((page) => ({ page, hint: gscHintOf(page.page, bookPath, entityIdByKey) }))
      .filter((p): p is { page: GscRow; hint: SeoGscHint } => p.hint !== null)
      .sort(
        (a, b) =>
          b.page.impressions - a.page.impressions ||
          b.page.clicks - a.page.clicks ||
          HINT_ORDER.indexOf(a.hint.target) - HINT_ORDER.indexOf(b.hint.target),
      );
    // Среднее целиком в `Decimal`: двоичное `position * impressions / impressions` даёт 1.10499…
    // вместо 1.105, и округление итога уходит вниз (решение арбитра `T244 | LEGACY-520`, A).
    const position =
      acc.impressions > 0
        ? acc.weighted.dividedBy(acc.impressions)
        : acc.pages
            .reduce((sum, p) => sum.plus(new Prisma.Decimal(p.position)), new Prisma.Decimal(0))
            .dividedBy(acc.pages.length);
    return {
      phrase: acc.phrase,
      normalized,
      impressions: acc.impressions,
      clicks: acc.clicks,
      position: position.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber(),
      hint: hinted[0]?.hint ?? null,
    };
  });
}
