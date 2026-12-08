import { Logger } from '@nestjs/common';
import { BookSummaryService } from '../../book-summary/book-summary.service';
import {
  BookSummarySectionsService,
  SectionWriteGuard,
} from '../../book-summary/book-summary-sections.service';
import { SeoUsageService } from '../../seo-core/seo-usage.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { proposalPrint, readWriteData } from './summary-write.data';
import { draftTexts, readyGate, runGate, SummaryWriteFields } from './summary-write.fields';

/**
 * Покрытие ключей SEO после записи хода (`F09-5`, `tech.md` §6): сводка `draftCoverage` по текстам
 * хода - в `data` хода, только когда ключи есть, под замком пересказа по данным под ним и тем же
 * `tx`; текст лёг в поле версии (запись хода или «Accept») - `refreshQuietly` ядра после коммита,
 * не внутри транзакции пересказа.
 */

const COVERAGE = {
  primaryUsed: 1,
  primaryTotal: 2,
  keywords: [
    { id: 'k1', phrase: 'anna summary', primary: true, found: true, exact: 1 },
    { id: 'k2', phrase: 'anna plot', primary: true, found: false, exact: 0 },
  ],
  warnings: [{ kind: 'primary_missing', phrase: 'anna plot' }],
};

const sectionItem = (outcome: string, extra: Record<string, unknown> = {}) => ({
  target: 'section',
  number: 1,
  title: 'Chapter 1',
  readerChapter: 1,
  text: 'Anna.',
  attempt: 1,
  verdict: 'ok',
  remarks: [],
  review: null,
  outcome,
  failedReason: null,
  authorModel: 'm',
  chapters: [1],
  fieldHash: null,
  fieldMode: null,
  fieldBase: null,
  regenFailedReason: null,
  regen: null,
  ...extra,
});

function setup(opts: {
  status: 'building' | 'ready';
  item: ReturnType<typeof sectionItem>;
  published?: boolean;
  coverage: typeof COVERAGE | null;
  /** Сводка, уже лежащая в данных хода от прошлой записи. */
  stale?: typeof COVERAGE;
}) {
  const events: string[] = [];
  let stored: unknown = {
    items: [opts.item],
    owns: { sections: true, full: true, brief: true },
    written: { full: null, brief: null, sections: {} },
    plannedSections: 1,
    pending: null,
    ...(opts.stale ? { seoCoverage: opts.stale } : {}),
  };
  const draftRow = () => ({
    id: 'd1',
    bookVersionId: 'v1',
    kind: 'summary_write',
    status: opts.status,
    operationId: 'op1',
    language: 'fr',
    data: stored,
  });
  const tx = {
    $queryRaw: jest.fn(() => Promise.resolve([])),
    contentDraft: {
      findUnique: jest.fn(() => Promise.resolve(draftRow())),
      update: jest.fn((args: { data: { data: unknown } }) => {
        stored = args.data.data;
        return Promise.resolve({});
      }),
    },
    bookVersion: {
      findUnique: jest.fn(() =>
        Promise.resolve({ status: opts.published ? 'published' : 'draft' }),
      ),
      update: jest.fn(() => Promise.resolve({})),
    },
    bookSummary: { findUnique: jest.fn(() => Promise.resolve(null)) },
    bookSummarySection: { findMany: jest.fn(() => Promise.resolve([])) },
    chapter: { findFirst: jest.fn(() => Promise.resolve({ number: 1 })) },
  };
  const prisma = {
    contentDraft: { findUnique: jest.fn(() => Promise.resolve(draftRow())) },
    $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => {
      events.push('tx-open');
      const result = await fn(tx);
      events.push('tx-commit');
      return result;
    }),
  };
  const sections = {
    // Запись раздела - своей транзакцией под замком, как `writeGuarded` сервиса разделов.
    writeGuarded: jest.fn((_v: string, _dto: unknown, guard: SectionWriteGuard) =>
      prisma.$transaction(async (t) => {
        const mode = await guard.decide(t as never);
        if (mode === null) return false;
        events.push('section-written');
        await guard.done(t as never, 1);
        return true;
      }),
    ),
  };
  // Обёртка сбоя - настоящая (`SeoUsageService.quietly`): ловит, пишет в лог, не бросает.
  const real = new SeoUsageService({} as PrismaService);
  const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const seo = {
    quietly: jest.fn((what: string, run: () => Promise<unknown>) => real.quietly(what, run)),
    draftCoverage: jest.fn<Promise<typeof COVERAGE | null>, unknown[]>(() => {
      events.push('coverage');
      return Promise.resolve(opts.coverage);
    }),
    refreshQuietly: jest.fn<Promise<void>, unknown[]>(() => {
      events.push('refresh');
      return Promise.resolve();
    }),
  };
  const fields = new SummaryWriteFields(
    prisma as unknown as PrismaService,
    {} as BookSummaryService,
    sections as unknown as BookSummarySectionsService,
    seo as unknown as SeoUsageService,
  );
  return { fields, seo, events, tx, warn, data: () => readWriteData(stored) };
}

describe('SummaryWriteFields: SEO coverage of the run (F09-5)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('a written text: the coverage summary lands in the run data, refresh runs after the commit', async () => {
    const s = setup({ status: 'building', item: sectionItem('waiting'), coverage: COVERAGE });
    await expect(
      s.fields.settle({ id: 'd1', bookVersionId: 'v1' }, runGate('op1'), 0),
    ).resolves.toBe('written');
    // Раскладка `summaryPages`: главная (пустая - ни краткого, ни полного), затем раздел;
    // «найден» - только на главной (S5); чтение ключей - тем же `tx`, что запись сводки (B09).
    expect(s.seo.draftCoverage).toHaveBeenCalledWith(
      'v1',
      'fr',
      'summary',
      ['', 'Chapter 1\nAnna.'],
      { foundPages: 1, db: s.tx },
    );
    expect(s.seo.draftCoverage).toHaveBeenCalledTimes(1);
    expect(s.data().seoCoverage).toEqual(COVERAGE);
    expect(s.seo.refreshQuietly).toHaveBeenCalledWith('v1', 'summary');
    expect(s.seo.refreshQuietly).toHaveBeenCalledTimes(1);
    // Сводка считается внутри транзакции пересказа: между её открытием и коммитом.
    const coverageAt = s.events.indexOf('coverage');
    expect(s.events.lastIndexOf('tx-open', coverageAt)).toBeGreaterThan(
      s.events.lastIndexOf('tx-commit', coverageAt),
    );
    // Пересчёт ядра - вне транзакции пересказа: последняя транзакция закрыта до него.
    expect(s.events.indexOf('section-written')).toBeLessThan(s.events.indexOf('refresh'));
    expect(s.events[s.events.length - 1]).toBe('refresh');
    expect(s.events[s.events.length - 2]).toBe('tx-commit');
  });

  it('no keywords: no seoCoverage in the run data', async () => {
    const s = setup({ status: 'building', item: sectionItem('waiting'), coverage: null });
    await s.fields.settle({ id: 'd1', bookVersionId: 'v1' }, runGate('op1'), 0);
    expect(s.seo.draftCoverage).toHaveBeenCalledTimes(1);
    expect('seoCoverage' in s.data()).toBe(false);
  });

  it('keywords are gone: the stale summary is dropped from the run data and written (F09-5 round 2, B)', async () => {
    const s = setup({
      status: 'ready',
      item: sectionItem('written'),
      coverage: null,
      stale: COVERAGE,
    });
    expect(s.data().seoCoverage).toEqual(COVERAGE);
    await s.fields.noteSeo({ id: 'd1', bookVersionId: 'v1' }, readyGate, false);
    expect(s.seo.draftCoverage).toHaveBeenCalledTimes(1);
    expect(s.tx.contentDraft.update).toHaveBeenCalledTimes(1);
    expect('seoCoverage' in s.data()).toBe(false);
    expect(s.data().items[0].outcome).toBe('written');
  });

  it('no keywords and no summary in the run data: nothing to write', async () => {
    const s = setup({ status: 'ready', item: sectionItem('written'), coverage: null });
    await s.fields.noteSeo({ id: 'd1', bookVersionId: 'v1' }, readyGate, false);
    expect(s.seo.draftCoverage).toHaveBeenCalledTimes(1);
    expect(s.tx.contentDraft.update).not.toHaveBeenCalled();
  });

  it('a proposal (published version): the summary is noted, the core usage is not refreshed', async () => {
    const s = setup({
      status: 'building',
      item: sectionItem('waiting'),
      published: true,
      coverage: COVERAGE,
    });
    await expect(
      s.fields.settle({ id: 'd1', bookVersionId: 'v1' }, runGate('op1'), 0),
    ).resolves.toBe('proposed');
    expect(s.data().seoCoverage).toEqual(COVERAGE);
    expect(s.seo.refreshQuietly).not.toHaveBeenCalled();
  });

  it('Accept: refresh once after the commit of the accepted text, the summary in the run data', async () => {
    const s = setup({
      status: 'ready',
      item: sectionItem('proposed', { fieldMode: 'append', fieldHash: 'h', fieldBase: [] }),
      coverage: COVERAGE,
    });
    await s.fields.accept({ id: 'd1', bookVersionId: 'v1' }, 0, false);
    expect(s.data().items[0].outcome).toBe('accepted');
    expect(s.data().seoCoverage).toEqual(COVERAGE);
    expect(s.seo.refreshQuietly).toHaveBeenCalledWith('v1', 'summary');
    expect(s.seo.refreshQuietly).toHaveBeenCalledTimes(1);
    expect(s.events.indexOf('section-written')).toBeLessThan(s.events.indexOf('refresh'));
    expect(s.events[s.events.length - 2]).toBe('tx-commit');
  });

  it('Accept without the SEO note (Accept all): neither the summary nor the refresh', async () => {
    const s = setup({
      status: 'ready',
      item: sectionItem('proposed', { fieldMode: 'append', fieldHash: 'h', fieldBase: [] }),
      coverage: COVERAGE,
    });
    await s.fields.accept({ id: 'd1', bookVersionId: 'v1' }, 0, false, {}, { noteSeo: false });
    expect(s.data().items[0].outcome).toBe('accepted');
    expect(s.seo.draftCoverage).not.toHaveBeenCalled();
    expect(s.seo.refreshQuietly).not.toHaveBeenCalled();
  });

  it('the summary is counted from the run data read under the lock, not from an older snapshot', async () => {
    const s = setup({ status: 'ready', item: sectionItem('written'), coverage: COVERAGE });
    // Пока считается сводка, данные хода под замком уже другие (ход дописал пункт): запись сводки
    // идёт поверх прочитанного под тем же замком, а не поверх снимка до него.
    const fresh = {
      items: [sectionItem('written'), sectionItem('proposed', { number: 2 })],
      owns: { sections: true, full: true, brief: true },
      written: { full: null, brief: null, sections: {} },
      plannedSections: 2,
      pending: null,
    };
    s.tx.contentDraft.findUnique.mockImplementation(() =>
      Promise.resolve({
        id: 'd1',
        bookVersionId: 'v1',
        kind: 'summary_write',
        status: 'ready',
        operationId: 'op1',
        language: 'fr',
        data: fresh,
      }),
    );
    await s.fields.noteSeo({ id: 'd1', bookVersionId: 'v1' }, readyGate, false);
    // Сводка - по свежим данным (два раздела), а не по снимку вне замка (один).
    expect(s.seo.draftCoverage).toHaveBeenCalledWith(
      'v1',
      'fr',
      'summary',
      ['', 'Chapter 1\nAnna.', 'Chapter 1\nAnna.'],
      { foundPages: 1, db: s.tx },
    );
    expect(s.seo.draftCoverage).toHaveBeenCalledTimes(1);
    expect(s.data().items).toHaveLength(2);
    expect(s.data().seoCoverage).toEqual(COVERAGE);
  });

  it('a failed coverage summary does not undo the written text: no summary, the refresh still runs', async () => {
    const s = setup({ status: 'building', item: sectionItem('waiting'), coverage: COVERAGE });
    s.seo.draftCoverage.mockRejectedValueOnce(new Error('db down'));
    await expect(
      s.fields.settle({ id: 'd1', bookVersionId: 'v1' }, runGate('op1'), 0),
    ).resolves.toBe('written');
    expect(s.data().items[0].outcome).toBe('written');
    expect('seoCoverage' in s.data()).toBe(false);
    expect(s.seo.draftCoverage).toHaveBeenCalledTimes(1);
    expect(s.seo.refreshQuietly).toHaveBeenCalledWith('v1', 'summary');
    expect(s.seo.refreshQuietly).toHaveBeenCalledTimes(1);
    // Сбой ловит общая обёртка вокруг всей транзакции сводки, а не свой `catch`.
    expect(s.seo.quietly).toHaveBeenCalledWith('summary run d1', expect.any(Function));
    expect(s.seo.quietly).toHaveBeenCalledTimes(1);
    expect(s.warn).toHaveBeenCalledWith('SEO usage of summary run d1 not updated: Error: db down');
    expect(s.warn).toHaveBeenCalledTimes(1);
  });

  it('the coverage summary survives the next read and write of the run data', () => {
    const data = readWriteData({ items: [], seoCoverage: COVERAGE });
    expect(data.seoCoverage).toEqual(COVERAGE);
    expect('seoCoverage' in readWriteData({ items: [], seoCoverage: { keywords: 1 } })).toBe(false);
  });
});

/** `LEGACY-511`: досылка ждущих текстов - один учёт SEO после всех, а не на каждый. */
describe('SummaryWriteFields.settleEach: one SEO note for the pass', () => {
  afterEach(() => jest.restoreAllMocks());

  type One = { outcome: string; data: unknown };
  function pass(...steps: Array<string | One | Error>) {
    const s = setup({ status: 'ready', item: sectionItem('waiting'), coverage: COVERAGE });
    const one = jest.spyOn(s.fields as unknown as { settleOne: () => Promise<One> }, 'settleOne');
    for (const step of steps) {
      if (step instanceof Error) one.mockRejectedValueOnce(step);
      else
        one.mockResolvedValueOnce(typeof step === 'string' ? { outcome: step, data: null } : step);
    }
    const note = jest.spyOn(s.fields, 'noteSeo');
    const row = { id: 'd1', bookVersionId: 'v1' };
    return {
      ...s,
      one,
      note,
      run: (n: number) => s.fields.settleEach(row, readyGate, [...Array(n).keys()]),
    };
  }

  it('several written texts: one summary and one refresh after the last', async () => {
    const s = pass('written', 'proposed', 'written');
    await s.run(3);
    expect(s.one).toHaveBeenCalledTimes(3);
    expect(s.note).toHaveBeenCalledTimes(1);
    expect(s.note.mock.invocationCallOrder[0]).toBeGreaterThan(s.one.mock.invocationCallOrder[2]);
    expect(s.seo.draftCoverage).toHaveBeenCalledTimes(1);
    expect(s.seo.refreshQuietly).toHaveBeenCalledTimes(1);
  });

  it('nothing written: the summary only; everything gone or nothing to settle: no note', async () => {
    const proposed = pass('proposed', 'gone');
    await proposed.run(2);
    expect(proposed.seo.draftCoverage).toHaveBeenCalledTimes(1);
    expect(proposed.seo.refreshQuietly).not.toHaveBeenCalled();
    const gone = pass('gone', 'gone');
    await gone.run(2);
    await gone.run(0);
    expect(gone.note).not.toHaveBeenCalled();
  });

  it('a failure in the middle: the texts written before it are noted, the error goes out', async () => {
    const s = pass('written', new Error('db down'));
    await expect(s.run(3)).rejects.toThrow('db down');
    expect(s.seo.refreshQuietly).toHaveBeenCalledTimes(1);
  });

  it('a failure while waking the next section: the written one is noted', async () => {
    const data = { items: [sectionItem('written'), sectionItem('waiting', { number: 2 })] };
    const s = pass({ outcome: 'written', data }, new Error('db down'));
    await expect(s.run(1)).rejects.toThrow('db down');
    expect(s.seo.refreshQuietly).toHaveBeenCalledTimes(1);
  });
});

/** `T196`: до замка версия и текст прежние, решает только то, что прочитано под замком. */
describe('SummaryWriteFields.accept: a published version (T196)', () => {
  const ROW = { id: 'd1', bookVersionId: 'v1' };
  const setupPublished = () => {
    const s = setup({
      status: 'ready',
      item: sectionItem('proposed', { fieldMode: 'append', fieldHash: 'h', fieldBase: [] }),
      published: true,
      coverage: null,
    });
    const confirm = { expectedPrint: proposalPrint(s.data().items[0]), readerId: 'u1' };
    const refused = async (code: string, with_: object) => {
      await expect(s.fields.accept(ROW, 0, false, with_)).rejects.toMatchObject({
        response: { code },
      });
      expect(s.events).not.toContain('section-written');
      expect(s.tx.bookVersion.update).not.toHaveBeenCalled();
    };
    return { ...s, confirm, refused };
  };

  it('no confirmation or no print - 409, nothing is written', async () => {
    const s = setupPublished();
    await s.refused('AUTO_TEXT_READ_REQUIRED', {});
    await s.refused('AUTO_TEXT_READ_REQUIRED', { readerId: 'u1' });
    await s.refused('AUTO_TEXT_READ_REQUIRED', { expectedPrint: s.confirm.expectedPrint });
  });

  it('the text was regenerated between the read and the lock - 409', async () => {
    const s = setupPublished();
    s.tx.contentDraft.findUnique.mockResolvedValue({
      id: 'd1',
      bookVersionId: 'v1',
      kind: 'summary_write',
      status: 'ready',
      operationId: 'op1',
      language: 'fr',
      data: {
        items: [
          sectionItem('proposed', {
            text: 'Other.',
            fieldMode: 'append',
            fieldHash: 'h',
            fieldBase: [],
          }),
        ],
      },
    });
    await s.refused('SUMMARY_PROPOSAL_CHANGED', s.confirm);
  });

  it('earlier model text of the tab is not read - 409', async () => {
    const s = setupPublished();
    s.tx.bookVersion.findUnique.mockResolvedValue({
      status: 'published',
      summaryAutoTextAt: new Date(2),
      summaryReadAt: new Date(1),
    } as never);
    await s.refused('AUTO_TEXT_NOT_READ', s.confirm);
  });

  it('confirmed: accepted and marked read by one write with one time', async () => {
    const s = setupPublished();
    await s.fields.accept(ROW, 0, false, s.confirm);
    expect(s.data().items[0].outcome).toBe('accepted');
    expect(s.tx.bookVersion.update).toHaveBeenCalledTimes(1);
    const [[{ data }]] = s.tx.bookVersion.update.mock.calls as unknown as [
      [{ data: Record<string, unknown> }],
    ];
    expect(data).toEqual({
      summaryAutoTextAt: expect.any(Date) as Date,
      summaryReadAt: data.summaryAutoTextAt,
      summaryReadById: 'u1',
    });
  });
});

describe('draftTexts (F09-5)', () => {
  const item = (target: string, text: string, extra: Record<string, unknown> = {}) =>
    sectionItem('written', { target, text, number: null, title: null, ...extra });

  it('the very short, the full and the sections by number - the input of summaryPages', () => {
    const data = readWriteData({
      items: [
        sectionItem('written', { number: 2, title: 'Two', text: 'B.' }),
        sectionItem('written', { number: 1, title: 'One', text: 'A.' }),
        item('full', 'Full.'),
        item('brief', 'Brief.'),
      ],
    });
    expect(draftTexts(data)).toEqual({
      brief: 'Brief.',
      full: 'Full.',
      sections: [
        { title: 'One', text: 'A.' },
        { title: 'Two', text: 'B.' },
      ],
    });
  });

  it('a failed text and a discarded one are not in the texts', () => {
    const data = readWriteData({
      items: [
        sectionItem('discarded', { number: 1, title: 'One', text: 'A.' }),
        item('full', '', { verdict: 'failed', outcome: 'none' }),
      ],
    });
    expect(draftTexts(data)).toEqual({ brief: null, full: null, sections: [] });
  });

  // Круг 3 (code-review): запись отклонена (`none` с текстом) - текста на странице нет.
  it('a text whose write was refused (outcome none) is not in the texts', () => {
    const data = readWriteData({
      items: [
        item('full', 'Refused full.', { outcome: 'none', failedReason: 'SUMMARY_WRITE_REFUSED' }),
        item('brief', 'Brief.'),
      ],
    });
    expect(draftTexts(data)).toEqual({ brief: 'Brief.', full: null, sections: [] });
  });
});
