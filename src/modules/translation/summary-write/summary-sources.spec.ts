import { PrismaService } from '../../../prisma/prisma.service';
import {
  hasVisibleText,
  savedFull,
  sectionChapters,
  summaryContext,
  summaryContextOf,
  summaryPlanOf,
  versionBookNames,
} from './summary-sources';

describe('summary run sources (F06-2, moved in F06-3)', () => {
  it('summaryPlanOf: plan entries of the right form only', () => {
    expect(
      summaryPlanOf({
        summaryPlan: [
          { number: 1, title: 'Chapter 1', chapters: [1, 'x', 2], why: '' },
          { number: 'two', title: 'Bad', chapters: [] },
          { number: 3, title: 7, chapters: [3] },
          { number: 4, title: 'No chapters', chapters: 'all' },
          null,
        ],
      }),
    ).toEqual([{ number: 1, title: 'Chapter 1', chapters: [1, 2] }]);
    expect(summaryPlanOf(null)).toEqual([]);
    expect(summaryPlanOf({ summaryPlan: 'none' })).toEqual([]);
  });

  it('hasVisibleText: an image or empty tags are not text', () => {
    expect(hasVisibleText('<p>Text.</p>')).toBe(true);
    expect(hasVisibleText('<p>&nbsp;</p><figure><img src="a.jpg"></figure>')).toBe(false);
    expect(hasVisibleText(null)).toBe(false);
  });

  it('savedFull: the summary of the version as paragraphs; empty or none - null', async () => {
    const findUnique = jest.fn().mockResolvedValue({ summary: '<h2>Part</h2><p>Anna.</p>' });
    const prisma = { bookSummary: { findUnique } } as unknown as PrismaService;
    await expect(savedFull(prisma, 'v1')).resolves.toBe('## Part\n\nAnna.');
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(findUnique).toHaveBeenCalledWith({
      where: { bookVersionId: 'v1' },
      select: { summary: true },
    });
    findUnique.mockResolvedValueOnce({ summary: '<p></p>' });
    await expect(savedFull(prisma, 'v1')).resolves.toBeNull();
    findUnique.mockResolvedValueOnce(null);
    await expect(savedFull(prisma, 'v1')).resolves.toBeNull();
  });

  it('sectionChapters: chapters of the plan section of this version, in order, bounded', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = { chapter: { findMany } } as unknown as PrismaService;
    await sectionChapters(prisma, 'v1', { chapters: [2, 3] });
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { bookVersionId: 'v1', number: { in: [2, 3] } },
      select: { number: true, title: true, content: true },
      orderBy: { number: 'asc' },
      take: 2,
    });
  });
});

describe('summary part context (F09-9 7a)', () => {
  const db = (names: { title: string; author: string } | null) => {
    const bookVersion = { findUnique: jest.fn().mockResolvedValue(names) };
    const bookGlossary = { findUnique: jest.fn().mockResolvedValue({ data: { names: [] } }) };
    const seoKeyword = { findMany: jest.fn().mockResolvedValue([]) };
    return {
      prisma: { bookVersion, bookGlossary, seoKeyword } as unknown as PrismaService,
      bookVersion,
      bookGlossary,
    };
  };

  it('versionBookNames: the title and the author of the version by its id; no version - null', async () => {
    const { prisma, bookVersion } = db({ title: 'Dorian', author: 'Wilde' });
    await expect(versionBookNames(prisma, 'v1')).resolves.toEqual({
      title: 'Dorian',
      author: 'Wilde',
    });
    expect(bookVersion.findUnique).toHaveBeenCalledTimes(1);
    expect(bookVersion.findUnique).toHaveBeenCalledWith({
      where: { id: 'v1' },
      select: { title: true, author: true },
    });
    await expect(versionBookNames(db(null).prisma, 'v1')).resolves.toBeNull();
  });

  it('versionBookNames: a blank title or author gives no names - the prompt has no BOOK block to guess from', async () => {
    for (const names of [
      { title: 'Dorian', author: '' },
      { title: 'Dorian', author: '   ' },
      { title: ' ', author: 'Wilde' },
    ]) {
      await expect(versionBookNames(db(names).prisma, 'v1')).resolves.toBeNull();
    }
    await expect(
      versionBookNames(db({ title: ' Dorian ', author: 'Wilde ' }).prisma, 'v1'),
    ).resolves.toEqual({ title: 'Dorian', author: 'Wilde' });
  });

  it('summaryContext: the given language, dossier and glossary, the keywords and the names of the version', async () => {
    const { prisma, bookGlossary } = db({ title: 'Dorian', author: 'Wilde' });
    await expect(summaryContext(prisma, 'v1', 'en', { d: 1 }, 'G')).resolves.toEqual({
      language: 'en',
      dossier: { d: 1 },
      glossary: 'G',
      seo: null,
      book: { title: 'Dorian', author: 'Wilde' },
    });
    expect(bookGlossary.findUnique).not.toHaveBeenCalled();
  });

  it('summaryContextOf: the glossary of the run by its id, then the same build', async () => {
    const { prisma, bookGlossary } = db(null);
    const row = { bookVersionId: 'v1', language: 'ru' as const, glossaryId: 'g1' };
    await expect(summaryContextOf(prisma, row, null)).resolves.toEqual({
      language: 'ru',
      dossier: null,
      glossary: { names: [] },
      seo: null,
      book: null,
    });
    expect(bookGlossary.findUnique).toHaveBeenCalledWith({
      where: { id: 'g1' },
      select: { data: true },
    });
    const none = db(null);
    await expect(
      summaryContextOf(none.prisma, { ...row, glossaryId: null }, null),
    ).resolves.toMatchObject({ glossary: null });
    expect(none.bookGlossary.findUnique).not.toHaveBeenCalled();
  });
});
