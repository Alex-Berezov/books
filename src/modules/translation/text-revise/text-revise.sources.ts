import { Language, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  BOOK_ANALYSIS_SELECT,
  EMPTY_BOOK_ANALYSIS,
  readStoredAnalysis,
  StoredBookAnalysis,
} from '../../book-analysis/book-analysis-data';
import { SUMMARY_SECTION_LIMITS } from '../../book-summary/dto/create-book-summary-section.dto';
import { analysisPage, SUMMARY_FOUND_PAGES, summaryPages } from '../../seo-core/seo-pages';
import { compactBlock } from '../../../shared/prisma/compact-block.util';
import { blockPrint, targetValue } from '../analysis-write/analysis-write.data';
import { importBodyOf } from '../analysis-write/analysis-write.fields';
import { chaptersText, htmlToParagraphs } from '../content-draft/content-draft.text';
import { hasVisibleText, sectionChapters } from '../summary-write/summary-sources';
import { fieldPrint, sectionPrint } from '../summary-write/summary-write.data';
import { sectionCoverage } from '../summary-write/summary-write.fields';
import { dossierFacts } from '../summary-write/summary-write.parts';
import { isFactBlock, ReviseTarget } from './text-revise.data';

/**
 * Что правит ход «Revise» (`F10-1`): сохранённый текст цели и его отпечаток, страницы покрытия со
 * вставленным текстом и опора фактов проверяющей (решение арбитра `F10 | F10-1` В6). Отпечаток - тот
 * же, что сверяет «Accept» хода вида: у пересказа `fieldPrint` поля и `sectionPrint` раздела, у
 * анализа `blockPrint` значения блока.
 */

type Db = Prisma.TransactionClient | PrismaService;

export interface SavedTarget {
  /** HTML пересказа или значение блока; нет - `null`. */
  value: unknown;
  print: string;
  hasText: boolean;
}

/** Сохранённый текст цели, его отпечаток и есть ли в нём видимый текст. */
export async function savedTarget(
  db: Db,
  versionId: string,
  target: ReviseTarget,
): Promise<SavedTarget> {
  if (target.kind === 'analysis') {
    const stored = await storedAnalysis(db, versionId);
    const value = targetValue(stored, target.block);
    return { value, print: blockPrint(value), hasText: compactBlock(value) !== null };
  }
  if (target.part === 'section') {
    const section = await db.bookSummarySection.findUnique({
      where: { bookVersionId_number: { bookVersionId: versionId, number: target.number } },
      select: { title: true, text: true, readerChapter: true },
    });
    return section
      ? { value: section.text, print: sectionPrint(section), hasText: hasVisibleText(section.text) }
      : { value: null, print: '', hasText: false };
  }
  const summary = await db.bookSummary.findUnique({
    where: { bookVersionId: versionId },
    select: { summary: true, brief: true, hasText: true, briefHasText: true },
  });
  const value = (target.part === 'full' ? summary?.summary : summary?.brief) ?? null;
  const hasText = target.part === 'full' ? summary?.hasText : summary?.briefHasText;
  return { value, print: fieldPrint(value), hasText: hasText === true && hasVisibleText(value) };
}

/**
 * Текст цели в промпт: HTML пересказа и строка подполя `facts.*` как есть, блок анализа - JSON
 * (строка в JSON-кавычках модель вернула бы простым текстом - `REVISE_LOST_ELEMENT`).
 */
export const promptText = (target: ReviseTarget, value: unknown): string =>
  target.kind === 'summary' || isFactBlock(target)
    ? typeof value === 'string'
      ? value
      : ''
    : JSON.stringify(value ?? null, null, 2);

export async function storedAnalysis(db: Db, versionId: string): Promise<StoredBookAnalysis> {
  const row = await db.bookAnalysis.findUnique({
    where: { bookVersionId: versionId },
    select: BOOK_ANALYSIS_SELECT,
  });
  return row ? readStoredAnalysis(row) : EMPTY_BOOK_ANALYSIS;
}

/** Страницы раздела ядра со вставленным текстом цели и сколько из них «найден» (`seo-pages.ts`). */
export type PagesOf = (value: unknown) => { pages: string[]; foundPages?: number };

/**
 * Раскладка страниц раздела ядра цели с текстом цели на месте сохранённого: одно чтение версии на
 * покрытие было и стало и на сверку переспама каждого круга.
 */
export async function pageBuilder(
  db: Db,
  versionId: string,
  language: Language,
  target: ReviseTarget,
): Promise<PagesOf> {
  if (target.kind === 'analysis') {
    const stored = await storedAnalysis(db, versionId);
    // Страница - та, что запишет «Accept»: сохранённое, слитое с телом импорта блока
    // (`importBodyOf`); `language` тела - служебное поле, в страницу не идёт (`SERVICE_FIELDS`).
    return (value) => ({
      pages: [analysisPage({ ...stored, ...importBodyOf(target.block, value, stored, language) })],
    });
  }
  const [summary, sections] = await Promise.all([
    db.bookSummary.findUnique({
      where: { bookVersionId: versionId },
      select: { summary: true, brief: true },
    }),
    db.bookSummarySection.findMany({
      where: { bookVersionId: versionId },
      select: { number: true, title: true, text: true },
      orderBy: { number: 'asc' },
      take: SUMMARY_SECTION_LIMITS.sectionsPerVersion,
    }),
  ]);
  return (value) => {
    const text = typeof value === 'string' ? value : '';
    const pages = summaryPages({
      brief: target.part === 'brief' ? text : (summary?.brief ?? null),
      full: target.part === 'full' ? text : (summary?.summary ?? null),
      sections: sections.map((s) =>
        target.part === 'section' && s.number === target.number ? { ...s, text } : s,
      ),
    });
    return { pages, foundPages: SUMMARY_FOUND_PAGES };
  };
}

/** Данные досье, по которому писался текст вида: последний ход вида с досье; нет - `null`. */
async function dossierOf(db: Db, versionId: string, target: ReviseTarget): Promise<unknown> {
  const run = await db.contentDraft.findFirst({
    where: {
      bookVersionId: versionId,
      kind: target.kind === 'summary' ? 'summary_write' : 'analysis_write',
      dossierId: { not: null },
    },
    orderBy: { createdAt: 'desc' },
    select: { dossierId: true },
  });
  if (!run?.dossierId) return null;
  const dossier = await db.bookDossier.findUnique({
    where: { id: run.dossierId },
    select: { data: true },
  });
  return dossier?.data ?? null;
}

/**
 * Опора фактов проверяющей (В6): раздел - текст его глав (охват по главе читалки, как у «Accept»
 * хода); полный и «Очень кратко» - сохранённые разделы и факты досье; анализ - было и досье, без
 * книги. Было проверяющая видит своим блоком.
 */
export async function reviseSupport(
  db: PrismaService,
  versionId: string,
  target: ReviseTarget,
): Promise<string> {
  if (target.kind === 'summary' && target.part === 'section') {
    const [sections, last] = await Promise.all([
      db.bookSummarySection.findMany({
        where: { bookVersionId: versionId },
        orderBy: { number: 'asc' },
        select: { number: true, title: true, text: true, readerChapter: true },
        take: SUMMARY_SECTION_LIMITS.sectionsPerVersion,
      }),
      db.chapter.findFirst({
        where: { bookVersionId: versionId },
        orderBy: { number: 'desc' },
        select: { number: true },
      }),
    ]);
    const covers = sectionCoverage({ sections, lastChapter: last?.number ?? null }, target.number);
    if (!covers) return 'none';
    // Главы охвата - той же выборкой, что шаг раздела хода пересказа (Р5 `F05-Rb`).
    const numbers = Array.from({ length: covers.to - covers.from + 1 }, (_, i) => covers.from + i);
    const chapters = await sectionChapters(db, versionId, { chapters: numbers });
    return chapters.length > 0 ? chaptersText(chapters) : 'none';
  }
  const dossier = await dossierOf(db, versionId, target);
  const facts = dossier === null ? '' : `DOSSIER FACTS:\n${dossierFacts(dossier)}`;
  if (target.kind === 'analysis') return facts || 'none';
  const sections = await db.bookSummarySection.findMany({
    where: { bookVersionId: versionId },
    orderBy: { number: 'asc' },
    select: { number: true, title: true, text: true },
    take: SUMMARY_SECTION_LIMITS.sectionsPerVersion,
  });
  const saved = sections
    .map((s) => `[SECTION ${s.number}] ${s.title}\n${htmlToParagraphs(s.text)}`)
    .join('\n\n');
  return [saved, facts].filter((part) => part !== '').join('\n\n') || 'none';
}

/** Имена героев анализа версии - сохранность имён в правке (`REVISE_LOST_ELEMENT`). */
export const characterNames = (stored: StoredBookAnalysis): string[] =>
  (stored.characters ?? []).map((c) => c.name).filter((name) => name.trim() !== '');
