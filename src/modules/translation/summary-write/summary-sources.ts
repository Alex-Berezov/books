import { ContentDraft, Language } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { keywordsForTarget } from '../../seo-core/prompt-keywords';
import { PartContext } from '../draft-quality/draft-context';
import { richHtmlText } from '../../../shared/sanitize/rich-html-text';
import { htmlToParagraphs } from '../content-draft/content-draft.text';
import { DossierSummarySectionDto } from '../dto/dossier-data.dto';

/**
 * Источники хода пересказа (`F06-2`): план разделов досье, главы раздела и сохранённый полный.
 * До `F06-3` жили в `ContentDraftService` рядом с пошаговыми заготовками Summary `F05-10`; с их
 * снятием - здесь, у единственного потребителя. С `F09-9` п.7a здесь же контекст части пересказа
 * (`SummaryContext`): одна сборка на шаг хода, оценку запуска и оценку перегенерации.
 */

/** Раздел плана досье (`DossierV1.summaryPlan`): тип - DTO досье, форма меняется вместе с ним. */
export type PlanSection = Pick<DossierSummarySectionDto, 'number' | 'title' | 'chapters'>;

/** План разделов из данных досье: элемент не той формы пропускается (данные пишет код по форме). */
export function summaryPlanOf(dossierData: unknown): PlanSection[] {
  const plan = (dossierData as { summaryPlan?: unknown } | null)?.summaryPlan;
  if (!Array.isArray(plan)) return [];
  return plan.flatMap((p) => {
    const e = p as Partial<PlanSection> | null;
    return e &&
      Number.isInteger(e.number) &&
      typeof e.title === 'string' &&
      Array.isArray(e.chapters)
      ? [
          {
            number: e.number as number,
            title: e.title,
            chapters: e.chapters.filter(Number.isInteger),
          },
        ]
      : [];
  });
}

/** В HTML есть видимый текст - той же нормализацией, что `@RichHtmlHasText` у сохранения. */
export const hasVisibleText = (html: string | null | undefined): boolean =>
  !!html && richHtmlText(html) !== '';

/** Сохранённый полный пересказ с видимым текстом абзацами; нет - `null`. */
export async function savedFull(prisma: PrismaService, versionId: string): Promise<string | null> {
  const row = await prisma.bookSummary.findUnique({
    where: { bookVersionId: versionId },
    select: { summary: true },
  });
  const text = row ? htmlToParagraphs(row.summary) : '';
  return text === '' ? null : text;
}

/**
 * Главы раздела плана по номерам - одна выборка на шаг раздела и его оценку (Р5 `F05-Rb`).
 * Пустые не отбрасываются: шаг по ним решает номер главы читалки.
 */
export function sectionChapters(
  prisma: PrismaService,
  versionId: string,
  section: Pick<PlanSection, 'chapters'>,
): Promise<Array<{ number: number; title: string; content: string }>> {
  return prisma.chapter.findMany({
    where: { bookVersionId: versionId, number: { in: section.chapters } },
    select: { number: true, title: true, content: true },
    orderBy: { number: 'asc' },
    take: section.chapters.length,
  });
}

/**
 * Название и автор версии - данные версии для промпта пересказа, а не внешний факт (`F09-9` п.7a,
 * решение `F09 | F09-9 п.7a` A). Анализ несёт их своими полями (`StepContext.bookTitle`/`author`).
 */
export interface BookNames {
  title: string;
  author: string;
}

/**
 * Название и автор версии - вход полного, «Очень кратко» и их проверяющей. Версии нет или пусто
 * название либо автор (DTO версии пустую строку пропускает) - `null`, блока нет: пустой «Author:»
 * с правилом «назови автора» толкал бы модель выдумать имя, а проверяющая его бы пропустила.
 */
export async function versionBookNames(
  db: PrismaService,
  versionId: string,
): Promise<BookNames | null> {
  const names = await db.bookVersion.findUnique({
    where: { id: versionId },
    select: { title: true, author: true },
  });
  if (!names) return null;
  const title = names.title.trim();
  const author = names.author.trim();
  return title && author ? { title, author } : null;
}

/**
 * Контекст части пересказа: досье и глоссарий хода плюс название и автор версии (`F09-9` п.7a,
 * решение A). Только у пересказа - анализ несёт их своими полями (`StepContext.bookTitle`/`author`).
 */
export interface SummaryContext extends PartContext {
  /** Название и автор версии; нет поля или `null` - блока нет, промпт прежний. */
  book?: BookNames | null;
}

/**
 * Контекст части пересказа - **одна** сборка: оценка запуска зовёт её с глоссарием хода из
 * `draftContext`, шаг хода и оценка перегенерации - через `summaryContextOf`. Ключи SEO раздела
 * «summary» читаются один раз на шаг (`F09-5`), название с автором - один раз на шаг (`F09-9` п.7a):
 * оценка считает ровно те запросы, что уйдут модели.
 */
export async function summaryContext(
  db: PrismaService,
  versionId: string,
  language: Language,
  dossier: unknown,
  glossary: unknown,
): Promise<SummaryContext> {
  const [seo, book] = await Promise.all([
    keywordsForTarget(db, versionId, 'summary'),
    versionBookNames(db, versionId),
  ]);
  return { language, dossier, glossary, seo, book };
}

/** Контекст шага пересказа по строке хода: глоссарий хода по `glossaryId`, дальше `summaryContext`. */
export async function summaryContextOf(
  db: PrismaService,
  row: Pick<ContentDraft, 'bookVersionId' | 'language' | 'glossaryId'>,
  dossier: unknown,
): Promise<SummaryContext> {
  const glossary = row.glossaryId
    ? await db.bookGlossary.findUnique({ where: { id: row.glossaryId }, select: { data: true } })
    : null;
  return summaryContext(db, row.bookVersionId, row.language, dossier, glossary?.data ?? null);
}
