import type { ContentDraft } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { SourceFetcherService } from '../../source-fetch/source-fetcher.service';
import type { LlmService } from '../../llm/llm.service';
import type { LlmTaskService } from '../../llm-worker/llm-task.service';
import type { ContentDraftService } from '../content-draft/content-draft.service';
import type { DossierDemandService } from '../dossier/dossier-demand.service';
import { emptyAnalysisData } from './analysis-write.data';
import type { AnalysisWriteFields } from './analysis-write.fields';
import { AnalysisWriteHandler } from './analysis-write.handler';

jest.mock('../chapter-pages', () => ({ allChapters: jest.fn().mockResolvedValue([]) }));
jest.mock('./analysis-keys', () => ({ otherLanguageKeys: jest.fn().mockResolvedValue('') }));

type VersionRow = {
  title: string;
  author: string;
  originalTitle: string | null;
  alternativeTitles?: string[];
};

/**
 * Контекст шага (`contextOf`, `T182`): оригинальные названия версий книги идут в
 * `originalTitles` - их в кавычках толкования код не считает цитатой, - но не в `names.titles`,
 * которыми страница источника шага 5 подтверждает, что она про эту книгу.
 */
describe('AnalysisWriteHandler.contextOf - original titles (T182)', () => {
  function handlerWith(version: VersionRow, versions: VersionRow[]) {
    const db = {
      bookVersion: {
        findUnique: jest.fn().mockResolvedValue({ ...version, originalLanguage: 'en' }),
        findMany: jest.fn().mockResolvedValue(versions),
      },
      bookGlossary: { findUnique: jest.fn() },
      // SEO-ядро версии (`F09-5`): по умолчанию строк нет - ключей нет.
      seoKeyword: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const fields = { state: jest.fn().mockResolvedValue({ stored: {} }) };
    const handler = new AnalysisWriteHandler(
      db as unknown as PrismaService,
      {} as LlmService,
      {} as LlmTaskService,
      {} as DossierDemandService,
      {} as ContentDraftService,
      fields as unknown as AnalysisWriteFields,
      {} as SourceFetcherService,
    );
    return { handler, db };
  }

  const row = { bookVersionId: 'v1', language: 'ru', glossaryId: null } as unknown as ContentDraft;

  it('collects non-empty original titles of all versions once; titles of the source check stay without them', async () => {
    const { handler, db } = handlerWith(
      // Оригинальное название текущей версии есть только у неё: его отдаёт findUnique.
      { title: 'Шум и ярость', author: 'Фолкнер', originalTitle: 'The Sound and the Fury' },
      [
        { title: 'Шум и ярость', author: 'Фолкнер', originalTitle: null },
        {
          title: 'El ruido y la furia',
          author: 'Faulkner',
          originalTitle: 'The Sound and the Fury',
        },
        { title: 'Le Bruit et la Fureur', author: 'Faulkner', originalTitle: 'Sound and Fury' },
        { title: 'Il rumore', author: 'Faulkner', originalTitle: '' },
      ],
    );
    const context = await handler.contextOf(row, {}, emptyAnalysisData({}, {}));
    expect(context.originalTitles).toEqual(['The Sound and the Fury', 'Sound and Fury']);
    expect(context.names?.titles).toEqual([
      'Шум и ярость',
      'El ruido y la furia',
      'Le Bruit et la Fureur',
      'Il rumore',
    ]);
    expect(db.bookVersion.findUnique).toHaveBeenCalledTimes(1);
    expect(db.bookVersion.findUnique).toHaveBeenCalledWith({
      where: { id: 'v1' },
      select: {
        title: true,
        author: true,
        originalLanguage: true,
        originalTitle: true,
        alternativeTitles: true,
      },
    });
    expect(db.bookVersion.findMany).toHaveBeenCalledTimes(1);
    expect(db.bookVersion.findMany).toHaveBeenCalledWith({
      where: { book: { versions: { some: { id: 'v1' } } } },
      select: { title: true, author: true, originalTitle: true },
      take: 10,
    });
  });

  it('the original title of the current version alone still reaches originalTitles', async () => {
    const { handler } = handlerWith(
      { title: 'Шум и ярость', author: 'Фолкнер', originalTitle: 'The Sound and the Fury' },
      [],
    );
    const context = await handler.contextOf(row, {}, emptyAnalysisData({}, {}));
    expect(context.originalTitles).toEqual(['The Sound and the Fury']);
  });

  // Альтернативные названия версии - разбор ключей ядра шага 3 (`seoRuleNames`; решение арбитра
  // `F09 | F09-9 п.7a` 26.12.2026, круг 4); нет - null.
  it('carries the alternative titles of the version into the step context', async () => {
    const titled = handlerWith(
      { title: 'T', author: 'A', originalTitle: null, alternativeTitles: ['T Quotes'] },
      [],
    );
    expect(
      (await titled.handler.contextOf(row, {}, emptyAnalysisData({}, {}))).alternativeTitles,
    ).toEqual(['T Quotes']);
    const bare = handlerWith({ title: 'T', author: 'A', originalTitle: null }, []);
    expect(
      (await bare.handler.contextOf(row, {}, emptyAnalysisData({}, {}))).alternativeTitles,
    ).toBeNull();
  });

  it('SEO keywords of the analysis section: read once per step context, none - null (F09-5)', async () => {
    const none = handlerWith({ title: 'T', author: 'A', originalTitle: null }, []);
    expect((await none.handler.contextOf(row, {}, emptyAnalysisData({}, {}))).seo).toBeNull();

    const { handler, db } = handlerWith({ title: 'T', author: 'A', originalTitle: null }, []);
    db.seoKeyword.findMany.mockResolvedValue([
      { id: 'b', phrase: 'second', volume: 10, tier: null },
      { id: 'a', phrase: 'first', volume: 50, tier: null },
    ]);
    const context = await handler.contextOf(row, {}, emptyAnalysisData({}, {}));
    expect(context.seo).toEqual({ primary: ['first', 'second'], secondary: [] });
    expect(db.seoKeyword.findMany).toHaveBeenCalledTimes(1);
    expect(db.seoKeyword.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { core: { bookVersionId: 'v1' }, target: 'analysis' } }),
    );
  });
});

// `T258` (и), (м): возобновлённый шаг идёт по снимку героев, а не по живому анализу.
describe('AnalysisWriteHandler.contextOf - the cast snapshot of a resumed step (T258)', () => {
  const live = [{ key: 'sibyl', name: 'Sibyl edited', role: 'secondary' }];
  const handlerWith = () => {
    const prisma = {
      bookVersion: {
        findUnique: jest.fn().mockResolvedValue({ title: 'B', author: 'A', originalTitle: null }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      bookGlossary: { findUnique: jest.fn() },
      seoKeyword: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const fields = {
      state: jest.fn().mockResolvedValue({ stored: { characters: live, mainIdea: 'Idea.' } }),
    };
    return new AnalysisWriteHandler(
      prisma as unknown as PrismaService,
      {} as LlmService,
      {} as LlmTaskService,
      {} as DossierDemandService,
      {} as ContentDraftService,
      fields as unknown as AnalysisWriteFields,
      {} as SourceFetcherService,
    );
  };
  const row = { bookVersionId: 'v1', language: 'en', glossaryId: null } as unknown as ContentDraft;
  const data = emptyAnalysisData({}, {});

  it('no snapshot: the live saved characters', async () => {
    const context = await handlerWith().contextOf(row, {}, data);
    expect(context.stored.characters).toEqual(live);
  });

  it('a snapshot: its saved characters; the rest of the analysis is live', async () => {
    const cast = { stored: [{ key: 'sibyl', name: 'Sibyl', role: 'secondary' as const }] };
    const context = await handlerWith().contextOf(row, {}, data, cast);
    expect(context.stored.characters).toEqual(cast.stored);
    expect(context.stored.mainIdea).toBe('Idea.');
    const none = await handlerWith().contextOf(row, {}, data, { stored: [] });
    expect(none.stored.characters).toBeNull();
  });
});

/**
 * Снимок входа перегенерации (`RegenInput`, `T261`): сохранённый анализ и ждущие герои - из него, а не
 * из живого анализа, который редактор мог изменить, пока шаг ждал батч.
 */
describe('AnalysisWriteHandler.contextOf - the snapshot of a regeneration (T261)', () => {
  const row = { bookVersionId: 'v1', language: 'ru', glossaryId: null } as unknown as ContentDraft;
  const live = { mainIdea: 'live', characters: [{ key: 'live' }] };
  const handler = () => {
    const db = {
      bookVersion: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ title: 'T', author: 'A', originalLanguage: 'en' }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      bookGlossary: { findUnique: jest.fn() },
      seoKeyword: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const fields = { state: jest.fn().mockResolvedValue({ stored: live }) };
    return new AnalysisWriteHandler(
      db as unknown as PrismaService,
      {} as LlmService,
      {} as LlmTaskService,
      {} as DossierDemandService,
      {} as ContentDraftService,
      fields as unknown as AnalysisWriteFields,
      {} as SourceFetcherService,
    );
  };

  it('with a snapshot the saved analysis is its; without one - the live analysis', async () => {
    const stored = { mainIdea: 'snapshot' } as never;
    const data = emptyAnalysisData({}, {});
    const withInput = await handler().contextOf(row, {}, data, undefined, {
      stored,
      base: null,
    });
    expect(withInput.stored).toBe(stored);
    const both = await handler().contextOf(
      row,
      {},
      data,
      { stored: [{ key: 'old', name: 'Old', role: 'minor' as const }] },
      { stored, base: null },
    );
    expect(both.stored).toBe(stored);
    const without = await handler().contextOf(row, {}, data);
    expect(without.stored).toBe(live);
  });

  // `F09-12`, решения арбитра `F09 | F09-12 круг 1` Q1 и `круг 2` K1: страница ключей шага - из снимка
  // перегенерации; без снимка (ход или снимок до `F09-12`) - страница сверки живого хода, а не `merged`.
  it('the key page of the step: the snapshot one; without it - the page of the live run', async () => {
    const quote = { text: 'Q.', chapter: 1, interpretation: 'Why.' };
    const keyPage = { keyQuotes: [quote], style: [] };
    const data = {
      ...emptyAnalysisData({}, {}),
      merged: { keyQuotes: [quote] },
      items: [
        {
          target: 'keyQuotes' as const,
          step: 2 as const,
          verdict: 'ok' as const,
          remarks: [],
          review: null,
          outcome: 'discarded' as const,
          hash: null,
          value: [quote],
          failedReason: null,
          links: false,
          regen: null,
          regenFailedReason: null,
        },
      ],
    };
    const snap = await handler().contextOf(row, {}, data, undefined, {
      stored: live as never,
      base: null,
      keyPage,
    });
    expect(snap.keyPage).toBe(keyPage);
    const old = await handler().contextOf(row, {}, data, undefined, {
      stored: live as never,
      base: null,
    });
    expect(old.keyPage).toEqual({ keyQuotes: [], style: [] });
    const run = await handler().contextOf(row, {}, data);
    expect(run.keyPage).toEqual({ keyQuotes: [], style: [] });
  });
});
