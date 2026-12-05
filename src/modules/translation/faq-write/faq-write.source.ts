import type { Language, Prisma } from '@prisma/client';
import {
  BOOK_ANALYSIS_SELECT,
  readStoredAnalysis,
  type StoredBookAnalysis,
} from '../../book-analysis/book-analysis-data';
import { type KeywordReader, rankedKeywords } from '../../seo-core/prompt-keywords';
import { FAQ_ITEM_ORDER, FAQ_ITEMS_MAX } from '../../../shared/constants/faq';
import { EXTERNAL_FACTS } from '../analysis-write/analysis-write.data';
import { chapterPages } from '../chapter-pages';
import { htmlToParagraphs } from '../content-draft/content-draft.text';
import {
  FAQ_ANALYSIS_MAX,
  FAQ_KEYWORDS_MAX,
  FAQ_SECTION_MAX,
  FAQ_SUMMARY_MAX,
  FAQ_TOC_MAX,
} from './faq-write.constants';

/**
 * Опора хода «Write FAQ» (решение `F09 | F09-7a` Q7): ключи `main_faq`, главы пересказа, блоки
 * анализа с ключами и оглавление версии; текст глав книги в промпт не идёт. Проверки кода сверяют
 * цитаты с этим же текстом — с тем, что отдано модели, а не с базой целиком.
 */

/** Ключ `main_faq` в промпте: короткая ссылка `k1…` вместо id строки ядра. */
export interface FaqKeyword {
  ref: string;
  id: string;
  phrase: string;
}

/** Глава пересказа простым текстом (абзацы через пустую строку). */
export interface FaqChapter {
  number: number;
  title: string;
  text: string;
}

/**
 * Блок анализа: `id` — ключ блока (`mainIdea`, `themes.<key>`, `characters.<key>`, `timeline`…);
 * `external` — блок внешнего шага `F07-2` (записан только с проверенным источником).
 */
export interface FaqAnalysisBlock {
  id: string;
  text: string;
  external: boolean;
}

export interface FaqSource {
  language: Language;
  title: string;
  author: string;
  keywords: FaqKeyword[];
  chapters: FaqChapter[];
  analysis: FaqAnalysisBlock[];
  toc: { number: number; title: string }[];
  /**
   * Вопросы пар версии, которые ход не удаляет (`read` и ручные; решение `F09 | F09-7a` Q2): модель
   * видит их как уже отвеченные, код отбрасывает кандидата с тем же вопросом (`DUPLICATE`).
   */
  answered: string[];
}

/**
 * Ключи раздела `main_faq` в порядке частоты — общий отбор ядра (`rankedKeywords`, как у вкладки
 * «SEO» и ходов меты); в промпт идут первые `FAQ_KEYWORDS_MAX`.
 */
export async function faqKeywords(db: KeywordReader, versionId: string): Promise<FaqKeyword[]> {
  const rows = await rankedKeywords(db, versionId, 'main_faq');
  return rows
    .slice(0, FAQ_KEYWORDS_MAX)
    .map((row, i) => ({ ref: `k${i + 1}`, id: row.id, phrase: row.phrase }));
}

/** Внешние подполя `facts` (`F07-2`): записаны только с проверенным источником. */
const EXTERNAL_FACT_FIELDS: ReadonlySet<string> = new Set(EXTERNAL_FACTS);

const listOf = <T>(value: T[] | null): T[] => (Array.isArray(value) ? value : []);
const clean = (text: string | null | undefined): string => (text ?? '').trim();
const joinItems = (items: string[]): string => items.filter((t) => t !== '').join('\n\n');

/**
 * Блоки анализа для промпта, по одному на ключ (тема, герой) или на блок; пустые не идут. Элементы
 * списка — абзацами (цитата сверяется внутри одного абзаца, Р21). Порядок — как на странице.
 */
export function analysisBlocksOf(a: StoredBookAnalysis): FaqAnalysisBlock[] {
  const out: FaqAnalysisBlock[] = [];
  const push = (id: string, text: string, external = false) => {
    if (text.trim() !== '') out.push({ id, text: text.trim(), external });
  };
  for (const [field, value] of Object.entries(a.facts ?? {})) {
    if (typeof value === 'string') push(`facts.${field}`, value, EXTERNAL_FACT_FIELDS.has(field));
  }
  push('mainIdea', clean(a.mainIdea));
  for (const theme of listOf(a.themes)) {
    push(
      `themes.${theme.key}`,
      joinItems([
        clean(theme.title),
        clean(theme.interpretation),
        ...listOf(theme.quotes ?? null).map((q) => clean(q.text)),
      ]),
    );
  }
  for (const character of listOf(a.characters)) {
    push(
      `characters.${character.key}`,
      joinItems([
        clean(character.name),
        clean(character.description),
        character.arc ? `${clean(character.arc.from)} → ${clean(character.arc.to)}` : '',
        clean(character.quote?.text),
      ]),
    );
  }
  listOf(a.symbols).forEach((s, i) =>
    push(
      `symbols.${i}`,
      joinItems([clean(s.title), clean(s.interpretation), clean(s.quote?.text)]),
    ),
  );
  listOf(a.keyQuotes).forEach((q, i) =>
    push(`keyQuotes.${i}`, joinItems([clean(q.text), clean(q.interpretation)])),
  );
  push('titleMeaning', clean(a.titleMeaning));
  push('endingMeaning', clean(a.endingMeaning));
  listOf(a.style).forEach((s, i) =>
    push(`style.${i}`, joinItems([clean(s.device), clean(s.explanation), clean(s.example?.text)])),
  );
  listOf(a.misreadings).forEach((m, i) =>
    push(`misreadings.${i}`, joinItems([clean(m.myth), clean(m.explanation)])),
  );
  push('context', clean(a.context), true);
  push(
    'timeline',
    joinItems(listOf(a.timeline).map((e) => `${clean(e.year)} — ${clean(e.event)}`)),
    true,
  );
  push('reception', clean(a.reception), true);
  push(
    'adaptations',
    joinItems(
      listOf(a.adaptations).map((d) =>
        [clean(d.title), d.year ? `(${d.year})` : '', clean(d.differences)]
          .filter((t) => t !== '')
          .join(' '),
      ),
    ),
    true,
  );
  return out;
}

/**
 * Элементы списка в пределе суммы длин, в исходном порядке: не влезший пропускается, следующие
 * ещё пробуются. Элементы `first` отбираются раньше остальных — им место не отъест длинный блок
 * перед ними.
 */
function fitting<T>(
  items: readonly T[],
  size: (item: T) => number,
  max: number,
  first: (item: T) => boolean = () => false,
): T[] {
  const chosen = new Set<T>();
  let total = 0;
  for (const item of [...items.filter(first), ...items.filter((i) => !first(i))]) {
    if (total + size(item) > max) continue;
    total += size(item);
    chosen.add(item);
  }
  return items.filter((i) => chosen.has(i));
}

/** Первые элементы списка, пока сумма длин не выходит за предел; не влезший и следующие не идут. */
function withinLimit<T>(items: T[], size: (item: T) => number, max: number): T[] {
  const out: T[] = [];
  let total = 0;
  for (const item of items) {
    total += size(item);
    if (total > max) break;
    out.push(item);
  }
  return out;
}

/**
 * Глава пересказа в пределе `FAQ_SECTION_MAX`: целыми абзацами с начала, не влезший абзац и следующие
 * не идут (обрыв посреди фразы модели не отдаётся); первый абзац длиннее предела — глава не идёт.
 * Цитаты сверяются с этим же текстом — с тем, что отдано модели.
 */
export function clipSection(text: string): string {
  const paragraphs = text.split(/\n{2,}/).filter((p) => p.trim() !== '');
  return withinLimit(paragraphs, (p) => p.length + 2, FAQ_SECTION_MAX).join('\n\n');
}

/** Оглавление версии — номер и название, не больше `FAQ_TOC_MAX` первых глав (страницами по номеру). */
async function tocOf(
  db: Prisma.TransactionClient,
  versionId: string,
): Promise<{ number: number; title: string }[]> {
  const toc: { number: number; title: string }[] = [];
  for await (const page of chapterPages(db, versionId, { number: true, title: true })) {
    toc.push(...page);
    if (toc.length >= FAQ_TOC_MAX) break;
  }
  return toc.slice(0, FAQ_TOC_MAX);
}

/**
 * Опора версии; версии нет — `null`. Главы пересказа — по номеру, каждая в пределе `clipSection`.
 * `answered` — пары версии, которые ход не удаляет: всё, кроме `llm` + `draft`.
 */
export async function readFaqSource(
  db: Prisma.TransactionClient,
  versionId: string,
): Promise<FaqSource | null> {
  const version = await db.bookVersion.findUnique({
    where: { id: versionId },
    select: { language: true, title: true, author: true },
  });
  if (!version) return null;
  const [keywords, sections, analysis, toc, answered] = await Promise.all([
    faqKeywords(db, versionId),
    db.bookSummarySection.findMany({
      where: { bookVersionId: versionId },
      select: { number: true, title: true, text: true },
      orderBy: { number: 'asc' },
      take: FAQ_TOC_MAX,
    }),
    db.bookAnalysis.findUnique({
      where: { bookVersionId: versionId },
      select: BOOK_ANALYSIS_SELECT,
    }),
    tocOf(db, versionId),
    db.faqItem.findMany({
      where: { bookVersionId: versionId, NOT: { origin: 'llm', status: 'draft' } },
      select: { question: true },
      orderBy: FAQ_ITEM_ORDER,
      take: FAQ_ITEMS_MAX,
    }),
  ]);
  const chapters = sections
    .map((s) => ({
      number: s.number,
      title: s.title,
      text: clipSection(htmlToParagraphs(s.text).trim()),
    }))
    .filter((c) => c.text !== '');
  const blocks = analysis ? analysisBlocksOf(readStoredAnalysis(analysis)) : [];
  return {
    language: version.language,
    title: version.title,
    author: version.author,
    keywords,
    chapters: fitting(chapters, (c) => c.text.length, FAQ_SUMMARY_MAX),
    // Внешние блоки (F07-2) отбираются первыми: из них же берутся числа, разрешённые в ответе.
    analysis: fitting(
      blocks,
      (b) => b.text.length,
      FAQ_ANALYSIS_MAX,
      (b) => b.external,
    ),
    toc,
    answered: answered.map((a) => a.question),
  };
}

/** У хода есть опора — хоть одна глава пересказа или блок анализа (Q7). */
export const hasFaqSource = (source: Pick<FaqSource, 'chapters' | 'analysis'>): boolean =>
  source.chapters.length > 0 || source.analysis.length > 0;
