import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { EMPTY_BOOK_ANALYSIS, StoredBookAnalysis } from '../../book-analysis/book-analysis-data';
import type {
  BookAnalysisService,
  BookAnalysisWriteGuard,
} from '../../book-analysis/book-analysis.service';
import { checkAnalysisRefs } from '../../book-analysis/book-analysis-refs';
import { BOOK_ANALYSIS_LIMITS } from '../../book-analysis/dto/book-analysis-blocks.dto';
import type { UpdateBookAnalysisDto } from '../../book-analysis/dto/update-book-analysis.dto';
import type { PrismaService } from '../../../prisma/prisma.service';
import {
  AnalysisItem,
  AnalysisTarget,
  AnalysisWriteData,
  analysisDataJson,
  blockPrint,
  emptyAnalysisData,
  proposalPrint,
  readAnalysisData,
  targetValue,
  ThemeLinks,
  withItem,
  withoutRegen,
} from './analysis-write.data';
import {
  analysisReadyGate,
  analysisRegenGate,
  analysisRunGate,
  AnalysisWriteFields,
  draftBlocks,
  planStep,
  pageKeyBlocks,
  withQuoteKeyRemark,
  withThemeLinks,
} from './analysis-write.fields';
import type { SeoCoverage } from '../../seo-core/seo-coverage';
import { analysisPage } from '../../seo-core/seo-pages';
import { seoBookNames } from '../../seo-core/seo-normalize';
import { SeoUsageService } from '../../seo-core/seo-usage.service';
import { codeRemark } from '../draft-quality/text-checks';
import { quotePrint } from './analysis-write.steps';
import { AnalysisWriteService } from './analysis-write.service';

/**
 * Решения редактора по ходу `ready` (`F07-1b`; `features/F07-analysis-autofill/tech.md` §5):
 * «Accept» сверяет хэш содержимого блока на момент предложения (не `updatedAt`), вливает
 * `themeKeys` героям и цитатам (решение арбитра `F07 | F07-1a`, А3) и пишет тем же телом, что
 * импорт; «Discard» блок не трогает; перегенерация решается как шаг, с повторным вливанием связей.
 */

const ANNA = { key: 'anna', name: 'Anna', role: 'main' as const, description: 'd' };
const BORIS = { key: 'boris', name: 'Boris', role: 'secondary' as const, description: 'd' };
const QUOTE = { text: 'The bell rang.', chapter: 1, interpretation: 'i' };
const theme = (key: string) => ({ key, title: key, interpretation: 'i' });
const LINKS: ThemeLinks = {
  characters: { anna: ['loss', 'home', 'gone'], boris: ['home'] },
  keyQuotes: { [quotePrint(QUOTE.text)]: ['loss'] },
};
const ROW = { id: 'd1', bookVersionId: 'v1', language: 'en' as const };
const ANSWERED = { kind: 'answered' as const, model: 'r' };

function item(target: AnalysisTarget, patch: Partial<AnalysisItem>): AnalysisItem {
  return {
    target,
    step: target === 'keyQuotes' || target === 'style' ? 2 : 1,
    verdict: 'ok',
    remarks: [],
    review: null,
    outcome: 'proposed',
    hash: null,
    value: null,
    failedReason: null,
    links: false,
    regen: null,
    regenFailedReason: null,
    ...patch,
  };
}

/** Ход `ready` с данными и блоками версии; предложение запомнило отпечаток блока на старте. */
function runData(
  items: AnalysisItem[],
  themeLinks: ThemeLinks | null = LINKS,
  owns: AnalysisWriteData['owns'] = {},
  written: AnalysisWriteData['written'] = {},
): AnalysisWriteData {
  return { ...emptyAnalysisData(owns, written), items, themeLinks };
}

interface Db {
  row: {
    id: string;
    bookVersionId: string;
    kind: string;
    status: string;
    operationId: string;
    data: unknown;
  };
  stored: StoredBookAnalysis;
  published: boolean;
}

/**
 * Подменённая база: строка хода, анализ версии и `saveGuarded` в порядке сервиса анализа (`allow`
 * под замком → запись поверх → `done`). `onSave` - вмешательство между чтением без замка и замком.
 */
/** Названия версии стенда - сверке цитатного главного (`F09-12`). */
const DORIAN_NAMES = seoBookNames({
  title: 'The Picture of Dorian Gray',
  alternativeTitles: null,
  author: 'Oscar Wilde',
});

function harness(
  data: AnalysisWriteData,
  stored: StoredBookAnalysis,
  onSave: (db: Db, call: number, dto: UpdateBookAnalysisDto) => void = () => undefined,
  status = 'ready',
) {
  const db: Db = {
    row: {
      id: 'd1',
      bookVersionId: 'v1',
      kind: 'analysis_write',
      status,
      operationId: 'op1',
      data: JSON.parse(JSON.stringify(analysisDataJson(data))) as unknown,
    },
    stored,
    published: false,
  };
  const tx = {
    $queryRaw: jest.fn(() => Promise.resolve([])),
    contentDraft: {
      findUnique: jest.fn(() => Promise.resolve({ ...db.row })),
      updateMany: jest.fn(
        (args: { where: { status?: string; operationId?: string }; data: { data: unknown } }) => {
          if (
            (args.where.status !== undefined && db.row.status !== args.where.status) ||
            (args.where.operationId !== undefined && db.row.operationId !== args.where.operationId)
          ) {
            return Promise.resolve({ count: 0 });
          }
          db.row.data = JSON.parse(JSON.stringify(args.data.data)) as unknown;
          return Promise.resolve({ count: 1 });
        },
      ),
    },
    bookVersion: {
      findUnique: jest.fn(() => Promise.resolve({ status: db.published ? 'published' : 'draft' })),
      update: jest.fn(() => Promise.resolve({})),
    },
    bookAnalysis: { findUnique: jest.fn(() => Promise.resolve({ ...db.stored })) },
  };
  const prisma = {
    ...tx,
    $transaction: jest.fn((cb: (client: typeof tx) => unknown) => cb(tx)),
  };
  let calls = 0;
  const written: UpdateBookAnalysisDto[] = [];
  const saveGuarded = jest.fn(
    async (_id: string, dto: UpdateBookAnalysisDto, guard: BookAnalysisWriteGuard) => {
      calls += 1;
      onSave(db, calls, dto);
      if (!(await guard.allow(tx as never, db.stored))) return false;
      written.push(dto);
      const { language: _language, ...blocks } = dto;
      void _language;
      db.stored = { ...db.stored, ...(blocks as Partial<StoredBookAnalysis>) };
      await guard.done(tx as never, db.stored);
      return true;
    },
  );
  // SEO-учёт хода (`F09-5`): настоящий сервис (его тихие обёртки), чтение и пересчёт подменены -
  // ключей нет, сводки нет.
  const seo = new SeoUsageService({} as PrismaService);
  const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  // Шпион на прототипе один на файл: счёт - с этого стенда, а не с прошлых тестов.
  warn.mockClear();
  // Сводка и названия версии, по которым она считалась (`draftCoverageWithNames`, `F09-12`): названия
  // есть, когда есть сводка - как у сервиса (нет ключей - ни того, ни другого).
  const draftCoverage = jest.fn<
    Promise<SeoCoverage | null>,
    Parameters<SeoUsageService['draftCoverage']>
  >(() => Promise.resolve(null));
  const draftCoverageWithNames = jest
    .spyOn(seo, 'draftCoverageWithNames')
    .mockImplementation(async (...args) => {
      const coverage = await draftCoverage(...args);
      return { coverage, names: coverage ? DORIAN_NAMES : null };
    });
  const usage = {
    draftCoverage,
    draftCoverageWithNames,
    refresh: jest.spyOn(seo, 'refresh').mockResolvedValue(undefined),
    refreshQuietly: jest.spyOn(seo, 'refreshQuietly'),
    quietly: jest.spyOn(seo, 'quietly'),
    warn,
  };
  const fields = new AnalysisWriteFields(
    prisma as unknown as PrismaService,
    { saveGuarded } as unknown as BookAnalysisService,
    seo,
  );
  const run = () => readAnalysisData(db.row.data);
  const codeOf = async (promise: Promise<unknown>) => {
    const error: unknown = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictException);
    return (error as ConflictException).getResponse() as Record<string, unknown>;
  };
  return { db, fields, run, saveGuarded, written, codeOf, tx, usage };
}

/** Проверка ссылок сервиса анализа: висячая ссылка на итоговой записи - отказ 400. */
const checkRefs = (db: Db, _call: number, dto: UpdateBookAnalysisDto) => {
  const { language: _language, ...blocks } = dto;
  void _language;
  const errors = checkAnalysisRefs({ ...db.stored, ...(blocks as Partial<StoredBookAnalysis>) });
  if (errors.length > 0) {
    throw new BadRequestException({ message: errors.map((e) => `${e.path}: ${e.message}`) });
  }
};

const EDITED = [{ ...ANNA, description: 'edited by the editor' }];

describe('AnalysisWriteFields.accept (F07-1b)', () => {
  const proposal = (stored: StoredBookAnalysis, value: unknown = [ANNA, BORIS]) =>
    item('characters', { hash: blockPrint(targetValue(stored, 'characters')), value });

  it('the run wrote another block after the proposal: Accept succeeds, the hash is of this block only', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const h = harness(runData([proposal(stored)]), stored, (db) => {
      db.stored = { ...db.stored, style: [{ device: 'Repetition', explanation: 'x' }] };
    });
    await h.fields.accept(ROW, 0);
    expect(h.db.stored.characters).toEqual([ANNA, BORIS]);
    expect(h.db.stored.style).toHaveLength(1);
    expect(h.run().items[0].outcome).toBe('accepted');
  });

  it('Accept notes the model text on the version in the same transaction; a refused Accept does not (T184)', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const h = harness(runData([proposal(stored)]), stored);
    await h.fields.accept(ROW, 0);
    expect(h.tx.bookVersion.update).toHaveBeenCalledTimes(1);
    expect(h.tx.bookVersion.update).toHaveBeenCalledWith({
      where: { id: 'v1' },
      data: { analysisAutoTextAt: expect.any(Date) as Date },
    });

    const refused = harness(runData([proposal(stored)]), {
      ...stored,
      characters: [{ ...ANNA, description: 'edited again' }],
    });
    await refused.codeOf(refused.fields.accept(ROW, 0));
    expect(refused.tx.bookVersion.update).not.toHaveBeenCalled();
  });

  it('the editor changed this block after the proposal: 409 ANALYSIS_BLOCK_CHANGED with the current content, nothing is written', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const h = harness(runData([proposal(stored)]), {
      ...stored,
      characters: [{ ...ANNA, description: 'edited again' }],
    });
    const body = await h.codeOf(h.fields.accept(ROW, 0));
    expect(body).toMatchObject({
      code: 'ANALYSIS_BLOCK_CHANGED',
      current: [{ ...ANNA, description: 'edited again' }],
    });
    expect(h.saveGuarded).not.toHaveBeenCalled();
    expect(h.run().items[0].outcome).toBe('proposed');
  });

  it('the editor changed this block between the read and the lock: allow refuses with 409, the block stays', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const h = harness(runData([proposal(stored)]), stored, (db) => {
      db.stored = { ...db.stored, characters: [{ ...ANNA, description: 'raced' }] };
    });
    const body = await h.codeOf(h.fields.accept(ROW, 0));
    expect(body.code).toBe('ANALYSIS_BLOCK_CHANGED');
    expect(h.db.stored.characters).toEqual([{ ...ANNA, description: 'raced' }]);
    expect(h.run().items[0].outcome).toBe('proposed');
  });

  describe('the print of the proposal the editor saw (T174, p.2)', () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };

    it('the same proposal is accepted; without a print there is no check', async () => {
      const shown = proposal(stored);
      const h = harness(runData([shown]), stored);
      await h.fields.accept(ROW, 0, { expectedPrint: proposalPrint(shown) });
      expect(h.run().items[0].outcome).toBe('accepted');
      const old = harness(runData([proposal(stored)]), stored);
      await old.fields.accept(ROW, 0);
      expect(old.run().items[0].outcome).toBe('accepted');
    });

    it('another proposal at the read: 409 ANALYSIS_PROPOSAL_CHANGED, nothing is written', async () => {
      const h = harness(runData([proposal(stored, [ANNA])]), stored);
      const body = await h.codeOf(
        h.fields.accept(ROW, 0, { expectedPrint: proposalPrint(proposal(stored)) }),
      );
      expect(body.code).toBe('ANALYSIS_PROPOSAL_CHANGED');
      expect(h.saveGuarded).not.toHaveBeenCalled();
      expect(h.run().items[0].outcome).toBe('proposed');
    });

    it('the proposal changes between the read and the lock: allow refuses, the block stays', async () => {
      // Источник уже сохранён: тело записи то же, пересборка не сработает, поймать может только
      // сверка под замком.
      const source = { title: 'T', url: 'https://example.org/a' };
      const withSource = { ...stored, sources: [source] } as StoredBookAnalysis;
      const shown = proposal(withSource);
      const h = harness(runData([shown]), withSource, (db) => {
        const pendingSources = [source] as never;
        db.row.data = JSON.parse(
          JSON.stringify(analysisDataJson(runData([{ ...shown, pendingSources }]))),
        ) as unknown;
      });
      const body = await h.codeOf(h.fields.accept(ROW, 0, { expectedPrint: proposalPrint(shown) }));
      expect(body.code).toBe('ANALYSIS_PROPOSAL_CHANGED');
      expect(h.db.stored.characters).toEqual(EDITED);
      expect(h.written).toHaveLength(0);
    });

    it('new theme links with the same text are another proposal', () => {
      expect(proposalPrint(proposal(stored))).not.toBe(
        proposalPrint({ ...proposal(stored), pendingLinks: LINKS }),
      );
    });

    it('new sources with the same text are another proposal', () => {
      const source = { title: 'T', url: 'https://example.org/a' };
      expect(proposalPrint(proposal(stored))).not.toBe(
        proposalPrint({ ...proposal(stored), pendingSources: [source] as never }),
      );
    });

    it('not a proposal and a regenerating block keep their own codes, a stale print does not hide them', async () => {
      const decided = harness(
        runData([item('characters', { hash: 'h', outcome: 'accepted' })]),
        stored,
      );
      expect(
        (await decided.codeOf(decided.fields.accept(ROW, 0, { expectedPrint: 'stale' }))).code,
      ).toBe('ANALYSIS_ITEM_NOT_PROPOSED');
      const regen = { operationId: 'op2', remark: null, pending: null, previous: null };
      const busy = harness(runData([{ ...proposal(stored), regen }]), stored);
      expect((await busy.codeOf(busy.fields.accept(ROW, 0, { expectedPrint: 'stale' }))).code).toBe(
        'ANALYSIS_REGEN_IN_PROGRESS',
      );
    });
  });

  describe('theme links accepted before the block proposal (T196, arbiter after round 3)', () => {
    const themed = {
      ...EMPTY_BOOK_ANALYSIS,
      themes: [theme('loss'), theme('home')],
      characters: [ANNA, BORIS],
    } as StoredBookAnalysis;
    const linkedValue = [
      { ...ANNA, themeKeys: ['loss', 'home'] },
      { ...BORIS, themeKeys: ['home'] },
    ];
    const NEXT = { ...ANNA, description: 'regenerated' };
    const linksOf = (patch: Partial<AnalysisItem> = {}) =>
      item('characters', {
        links: true,
        step: 3,
        hash: blockPrint(themed.characters),
        value: linkedValue,
        ...patch,
      });
    const confirmOf = (it: AnalysisItem) => ({ expectedPrint: proposalPrint(it), readerId: 'u1' });

    it.each([true, false])(
      'published %s: the characters are accepted after the links, the links stay',
      async (published) => {
        const h = harness(runData([proposal(themed, [NEXT, BORIS]), linksOf()]), themed);
        h.db.published = published;
        await h.fields.accept(ROW, 1, confirmOf(h.run().items[1]));
        await h.fields.accept(ROW, 0, confirmOf(h.run().items[0]));
        expect(h.run().items[0].outcome).toBe('accepted');
        expect(h.db.stored.characters).toEqual([
          { ...NEXT, themeKeys: ['loss', 'home'] },
          { ...BORIS, themeKeys: ['home'] },
        ]);
      },
    );

    it('the editor changed the block before the links were born: the old proposal is still 409', async () => {
      const old = item('characters', { hash: 'before-the-edit', value: [NEXT] });
      const h = harness(runData([old, linksOf()]), themed);
      await h.fields.accept(ROW, 1, confirmOf(h.run().items[1]));
      expect((await h.codeOf(h.fields.accept(ROW, 0))).code).toBe('ANALYSIS_BLOCK_CHANGED');
    });

    it.each([
      ['the same hash', blockPrint(themed.characters), true],
      ['another hash', 'before-the-edit', false],
    ])('the proposal kept under a regeneration, %s', async (_name, hash, moved) => {
      const previous = { ...proposal(themed, [NEXT]), hash };
      const waiting = item('characters', {
        outcome: 'waiting',
        value: [NEXT],
        regen: { operationId: 'op2', remark: null, pending: null, previous },
      });
      const h = harness(runData([waiting, linksOf()]), themed);
      await h.fields.accept(ROW, 1, confirmOf(h.run().items[1]));
      expect(h.run().items[0].regen?.previous?.hash).toBe(
        moved ? blockPrint(h.db.stored.characters) : hash,
      );
    });

    it('discarded links are not proposed again by Accept of the characters, a new theme proposes them', async () => {
      const themes = item('themes', {
        step: 3,
        hash: blockPrint(themed.themes),
        value: [theme('loss'), theme('home')],
      });
      const h = harness(
        runData([proposal(themed, [NEXT, BORIS]), linksOf({ outcome: 'discarded' }), themes]),
        themed,
      );
      h.db.published = true;
      const pendingLinks = () =>
        h.run().items.filter((it) => it.links && it.outcome === 'proposed').length;
      await h.fields.accept(ROW, 0, confirmOf(h.run().items[0]));
      expect(pendingLinks()).toBe(0);
      await h.fields.accept(ROW, 2, confirmOf(h.run().items[2]));
      expect(pendingLinks()).toBe(1);
    });

    it('links discarded once, then proposed by a theme and accepted: a new character gets a proposal', async () => {
      const live = {
        ...EMPTY_BOOK_ANALYSIS,
        themes: [theme('loss')],
        characters: [ANNA],
      } as StoredBookAnalysis;
      const themes = item('themes', {
        step: 3,
        hash: blockPrint(live.themes),
        value: [theme('loss'), theme('home')],
      });
      const h = harness(
        runData([proposal(live, [NEXT, BORIS]), linksOf({ outcome: 'discarded' }), themes]),
        live,
      );
      h.db.published = true;
      for (const index of [2, 3, 0]) {
        await h.fields.accept(ROW, index, confirmOf(h.run().items[index]));
      }
      expect(h.run().items[4]).toMatchObject({
        target: 'characters',
        links: true,
        outcome: 'proposed',
        value: [
          { key: 'anna', themeKeys: ['loss', 'home'] },
          { key: 'boris', themeKeys: ['home'] },
        ],
      });
    });
  });

  describe('a published version takes a proposal only with the «read» confirmation (T196)', () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const shown = proposal(stored);
    const print = proposalPrint(shown);
    // Публикация - между чтением без замка и замком: ловит только проверка под замком.
    const published = () =>
      harness(runData([shown]), stored, (db) => {
        db.published = true;
      });

    it('earlier model text of the tab is not read - 409, nothing is written', async () => {
      const h = published();
      h.tx.bookVersion.findUnique.mockResolvedValue({
        status: 'published',
        analysisAutoTextAt: new Date(2),
        analysisReadAt: new Date(1),
      } as never);
      const accept = h.fields.accept(ROW, 0, { expectedPrint: print, readerId: 'u1' });
      expect((await h.codeOf(accept)).code).toBe('AUTO_TEXT_NOT_READ');
      expect(h.run().items[0].outcome).toBe('proposed');
      expect(h.tx.bookVersion.update).not.toHaveBeenCalled();
    });

    it('theme links the editor was not shown are not written: they become a proposal', async () => {
      const themed = { ...stored, themes: [theme('loss'), theme('home')] } as StoredBookAnalysis;
      const h = harness(runData([shown]), themed, (db) => {
        db.published = true;
      });
      await h.fields.accept(ROW, 0, { expectedPrint: print, readerId: 'u1' });
      expect(h.db.stored.characters).toEqual(shown.value);
      expect(h.run().items[1]).toMatchObject({
        target: 'characters',
        links: true,
        outcome: 'proposed',
      });
    });

    it('theme links already on the site stay with the same character', async () => {
      const linked = {
        ...stored,
        themes: [theme('loss')],
        characters: [{ ...EDITED[0], themeKeys: ['loss', 'gone'] }],
      } as StoredBookAnalysis;
      const next = proposal(linked);
      const h = harness(runData([next], { characters: {}, keyQuotes: {} }), linked, (db) => {
        db.published = true;
      });
      await h.fields.accept(ROW, 0, { expectedPrint: proposalPrint(next), readerId: 'u1' });
      expect(h.db.stored.characters).toEqual([{ ...ANNA, themeKeys: ['loss'] }, BORIS]);
    });

    describe.each([
      ['characters' as const, { ...ANNA, description: 'live' }, ANNA],
      ['keyQuotes' as const, { ...QUOTE, interpretation: 'live' }, QUOTE],
    ])('the run drops a theme of the site: %s', (block, live, next) => {
      const site = {
        ...EMPTY_BOOK_ANALYSIS,
        themes: [theme('guilt'), theme('home')],
        [block]: [{ ...live, themeKeys: ['guilt', 'home'] }],
      } as StoredBookAnalysis;
      const text = item(block, { hash: blockPrint(site[block]), value: [next] });
      const themes = (patch: Partial<AnalysisItem> = {}) =>
        item('themes', {
          step: 3,
          hash: blockPrint(site.themes),
          value: [theme('home'), theme('loss')],
          ...patch,
        });
      const accepted = async (items: AnalysisItem[]) => {
        const h = harness(runData(items, { characters: {}, keyQuotes: {} }), site);
        h.db.published = true;
        const accept = (index: number) =>
          h.fields.accept(ROW, index, {
            expectedPrint: proposalPrint(h.run().items[index]),
            readerId: 'u1',
          });
        await accept(0);
        return { h, accept };
      };

      it('the proposed themes are accepted after it, the link to the kept theme stays', async () => {
        const { h, accept } = await accepted([text, themes()]);
        expect(h.db.stored[block]).toEqual([{ ...next, themeKeys: ['home'] }]);
        await accept(1);
        expect(h.run().items[1].outcome).toBe('accepted');
        expect(checkAnalysisRefs(h.db.stored)).toEqual([]);
      });

      it('themes waiting for the decision count by their new value', async () => {
        const previous = themes({ value: site.themes });
        const regen = { operationId: 'op2', remark: null, pending: null, previous };
        const { h } = await accepted([text, themes({ outcome: 'waiting', regen })]);
        expect(h.db.stored[block]).toEqual([{ ...next, themeKeys: ['home'] }]);
      });

      it.each([
        ['discarded', [themes({ outcome: 'discarded' })]],
        ['absent', []],
      ])('themes %s: every link of the site stays', async (_name, rest) => {
        const { h } = await accepted([text, ...rest]);
        expect(h.db.stored[block]).toEqual([{ ...next, themeKeys: ['guilt', 'home'] }]);
      });
    });

    it('with the confirmation and the print the text is accepted and marked read by one write', async () => {
      const h = published();
      await h.fields.accept(ROW, 0, { expectedPrint: print, readerId: 'u1' });
      expect(h.run().items[0].outcome).toBe('accepted');
      expect(h.tx.bookVersion.update).toHaveBeenCalledTimes(1);
      const [[{ data }]] = h.tx.bookVersion.update.mock.calls as unknown as [
        [{ data: Record<string, unknown> }],
      ];
      expect(data).toEqual({
        analysisAutoTextAt: expect.any(Date) as Date,
        analysisReadAt: data.analysisAutoTextAt,
        analysisReadById: 'u1',
      });
    });

    it.each([
      ['nothing', {}],
      ['no confirmation', { expectedPrint: print }],
      ['no print', { readerId: 'u1' }],
    ])('%s: 409 AUTO_TEXT_READ_REQUIRED, nothing is written', async (_name, confirm) => {
      const h = published();
      const body = await h.codeOf(h.fields.accept(ROW, 0, confirm));
      expect(body.code).toBe('AUTO_TEXT_READ_REQUIRED');
      expect(h.written).toHaveLength(0);
      expect(h.run().items[0].outcome).toBe('proposed');
    });
  });

  it('a block that is not a proposal, a regenerating one and a run that is not ready are refused', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const written = harness(runData([proposal(stored)]), stored);
    written.db.row.data = analysisDataJson(
      runData([{ ...proposal(stored), outcome: 'written' }]),
    ) as unknown;
    expect((await written.codeOf(written.fields.accept(ROW, 0))).code).toBe(
      'ANALYSIS_ITEM_NOT_PROPOSED',
    );
    const regen = harness(
      runData([
        {
          ...proposal(stored),
          regen: { operationId: 'op2', remark: null, pending: null, previous: null },
        },
      ]),
      stored,
    );
    expect((await regen.codeOf(regen.fields.accept(ROW, 0))).code).toBe(
      'ANALYSIS_REGEN_IN_PROGRESS',
    );
    const building = harness(runData([proposal(stored)]), stored, undefined, 'building');
    expect((await building.codeOf(building.fields.accept(ROW, 0))).code).toBe(
      'ANALYSIS_ITEM_NOT_PROPOSED',
    );
    expect(building.saveGuarded).not.toHaveBeenCalled();
  });

  it('themeKeys of the run links are poured into the accepted characters and quotations by key and print, only the themes of the analysis', async () => {
    const stored = {
      ...EMPTY_BOOK_ANALYSIS,
      characters: EDITED,
      keyQuotes: [{ ...QUOTE, interpretation: 'edited' }],
      themes: [theme('loss'), theme('home')],
    };
    const h = harness(
      runData([
        proposal(stored),
        item('keyQuotes', {
          hash: blockPrint(targetValue(stored, 'keyQuotes')),
          value: [QUOTE],
        }),
      ]),
      stored,
    );
    await h.fields.accept(ROW, 0);
    await h.fields.accept(ROW, 1);
    // `gone` - ключа темы нет в анализе: не вливается.
    expect(h.db.stored.characters).toEqual([
      { ...ANNA, themeKeys: ['loss', 'home'] },
      { ...BORIS, themeKeys: ['home'] },
    ]);
    expect(h.db.stored.keyQuotes).toEqual([{ ...QUOTE, themeKeys: ['loss'] }]);
  });

  it('the themeKeys limit of the import is kept when the links are poured into an accepted block', async () => {
    const max = BOOK_ANALYSIS_LIMITS.themeKeys;
    const keys = Array.from({ length: max + 3 }, (_, i) => `t${i}`);
    const stored = {
      ...EMPTY_BOOK_ANALYSIS,
      characters: EDITED,
      themes: keys.map(theme),
    };
    const h = harness(
      runData([proposal(stored, [ANNA])], { characters: { anna: keys }, keyQuotes: {} }),
      stored,
    );
    await h.fields.accept(ROW, 0);
    const poured = (h.db.stored.characters ?? [])[0].themeKeys ?? [];
    expect(poured).toHaveLength(max);
    expect(poured).toEqual(keys.slice(0, max));
  });

  it('a block of links (themeKeys already merged into the saved block) is written as it is', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED, themes: [theme('loss')] };
    const value = [{ ...ANNA, description: 'edited by the editor', themeKeys: ['loss'] }];
    const h = harness(
      runData([{ ...proposal(stored, value), links: true, step: 3 }], {
        characters: { anna: ['loss', 'other'] },
        keyQuotes: {},
      }),
      stored,
    );
    await h.fields.accept(ROW, 0);
    expect(h.written[0]).toEqual({ language: 'en', characters: value });
  });

  it('a facts subfield is written into the saved facts, the other subfields stay', async () => {
    const stored = {
      ...EMPTY_BOOK_ANALYSIS,
      facts: { settingPlace: 'Saved town', narrator: 'Saved' },
    };
    const h = harness(
      runData([
        item('facts.settingPlace', {
          hash: blockPrint('Saved town'),
          value: 'A small river town',
        }),
      ]),
      stored,
    );
    await h.fields.accept(ROW, 0);
    expect(h.written[0]).toEqual({
      language: 'en',
      facts: { settingPlace: 'A small river town', narrator: 'Saved' },
    });
  });

  it('the analysis refuses the references of the merged object: 409 ANALYSIS_WRITE_REFUSED with the errors, the proposal stays', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const h = harness(runData([proposal(stored)]), stored);
    h.saveGuarded.mockRejectedValueOnce(
      new BadRequestException({ message: ['keyQuotes.0.speakerKey: unknown character'] }),
    );
    const body = await h.codeOf(h.fields.accept(ROW, 0));
    expect(body).toMatchObject({
      code: 'ANALYSIS_WRITE_REFUSED',
      errors: ['keyQuotes.0.speakerKey: unknown character'],
    });
    expect(h.run().items[0].outcome).toBe('proposed');
  });

  it('the body depends on the other blocks and they changed between the read and the lock: replanned, not written blind', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED, themes: [theme('loss')] };
    const h = harness(runData([proposal(stored)], LINKS), stored, (db, call) => {
      if (call === 1) db.stored = { ...db.stored, themes: [theme('loss'), theme('home')] };
    });
    await h.fields.accept(ROW, 0);
    expect(h.saveGuarded).toHaveBeenCalledTimes(2);
    expect(h.db.stored.characters).toEqual([
      { ...ANNA, themeKeys: ['loss', 'home'] },
      { ...BORIS, themeKeys: ['home'] },
    ]);
  });
});

describe('AnalysisWriteFields.discardItem (F07-1b)', () => {
  it('a proposal becomes discarded, the block of the analysis is not touched', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const h = harness(
      runData([item('characters', { hash: blockPrint(EDITED), value: [ANNA] })]),
      stored,
    );
    await h.fields.discardItem(ROW, 0);
    expect(h.run().items[0].outcome).toBe('discarded');
    expect(h.db.stored.characters).toEqual(EDITED);
    expect(h.saveGuarded).not.toHaveBeenCalled();
    // Повторный «Discard» - не успех: блок уже не предложение.
    expect((await h.codeOf(h.fields.discardItem(ROW, 0))).code).toBe('ANALYSIS_ITEM_NOT_PROPOSED');
  });

  it('not a proposal, a regenerating block and a run that is not ready are refused', async () => {
    const written = harness(
      runData([item('characters', { outcome: 'written' })]),
      EMPTY_BOOK_ANALYSIS,
    );
    expect((await written.codeOf(written.fields.discardItem(ROW, 0))).code).toBe(
      'ANALYSIS_ITEM_NOT_PROPOSED',
    );
    const regen = harness(
      runData([
        item('characters', {
          regen: { operationId: 'op2', remark: null, pending: null, previous: null },
        }),
      ]),
      EMPTY_BOOK_ANALYSIS,
    );
    expect((await regen.codeOf(regen.fields.discardItem(ROW, 0))).code).toBe(
      'ANALYSIS_REGEN_IN_PROGRESS',
    );
    const building = harness(
      runData([item('characters', {})]),
      EMPTY_BOOK_ANALYSIS,
      undefined,
      'building',
    );
    expect((await building.codeOf(building.fields.discardItem(ROW, 0))).code).toBe(
      'ANALYSIS_ITEM_NOT_PROPOSED',
    );
  });
});

describe('regeneration of a block: the gate and the decision (F07-1b)', () => {
  const regen = { operationId: 'op2', remark: 'shorter', pending: null, previous: null };

  it('the regen gate writes only while the block carries its operation; the ready row is written by status', async () => {
    const waiting = item('characters', { outcome: 'waiting', value: [ANNA], regen });
    const h = harness(runData([waiting]), EMPTY_BOOK_ANALYSIS);
    expect(await h.fields.read(ROW, analysisRegenGate('op2', 0))).not.toBeNull();
    expect(await h.fields.read(ROW, analysisRegenGate('other', 0))).toBeNull();
    expect(await h.fields.read(ROW, analysisRegenGate('op2', 1))).toBeNull();
    // Отмена: отметку сняли - перегенерация ничего не пишет.
    await h.fields.mutate(ROW, analysisReadyGate, (data) => ({
      ...data,
      items: [{ ...data.items[0], regen: null }],
    }));
    expect(await h.fields.read(ROW, analysisRegenGate('op2', 0))).toBeNull();
    expect(h.tx.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(h.tx.contentDraft.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'd1', status: 'ready' } }),
    );
  });

  it('a regenerated block that is already in the analysis (even written by the run itself) is changed only by a proposal, the links poured back, the saved block untouched', async () => {
    const stored = {
      ...EMPTY_BOOK_ANALYSIS,
      characters: [{ ...ANNA, themeKeys: ['loss'] }],
      themes: [theme('loss'), theme('home')],
    };
    const data = runData(
      [item('characters', { outcome: 'waiting', value: [{ ...ANNA, description: 'new' }], regen })],
      LINKS,
      { characters: true },
      { characters: blockPrint(stored.characters) },
    );
    const h = harness(data, stored);
    await expect(h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 1, 0)).resolves.toBe(
      'settled',
    );
    const [result] = h.run().items;
    expect(result.outcome).toBe('proposed');
    expect(result.hash).toBe(blockPrint(stored.characters));
    expect(result.value).toEqual([{ ...ANNA, description: 'new', themeKeys: ['loss', 'home'] }]);
    expect(h.db.stored.characters).toEqual(stored.characters);
    expect(h.saveGuarded).not.toHaveBeenCalled();
  });

  it('a regenerated block that is empty in the analysis (the previous answer failed the import) and owned by the run is written, keys kept and the links poured', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, themes: [theme('loss'), theme('home')] };
    const data = runData(
      [item('characters', { outcome: 'waiting', value: [ANNA, BORIS], regen, pendingDropped: [] })],
      LINKS,
      { characters: true },
      { characters: blockPrint(null) },
    );
    const h = harness(data, stored);
    await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 1, 0);
    expect(h.db.stored.characters).toEqual([
      { ...ANNA, themeKeys: ['loss', 'home'] },
      { ...BORIS, themeKeys: ['home'] },
    ]);
    expect(h.run().items[0].outcome).toBe('written');
    // Записанный итог перегенерации - в `merged` хода (/fix 2, блокер 4).
    expect(h.run().merged.characters).toEqual(h.db.stored.characters);
  });

  it('a regenerated block the editor changed is a proposal with the print of the block as it is now', async () => {
    const stored = {
      ...EMPTY_BOOK_ANALYSIS,
      characters: EDITED,
      themes: [theme('loss')],
    };
    const data = runData(
      [item('characters', { outcome: 'waiting', value: [ANNA], regen })],
      LINKS,
      { characters: true },
      { characters: blockPrint([ANNA]) },
    );
    const h = harness(data, stored);
    await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 1, 0);
    const [result] = h.run().items;
    expect(result.outcome).toBe('proposed');
    expect(result.hash).toBe(blockPrint(EDITED));
    expect(result.value).toEqual([{ ...ANNA, themeKeys: ['loss'] }]);
    expect(h.db.stored.characters).toEqual(EDITED);
    expect(h.saveGuarded).not.toHaveBeenCalled();
  });

  it('a character the new answer dropped while the saved quotations still point at him: the result is a proposal flagged IMPORT_INVALID with the path of the dangling reference, the saved block stays', async () => {
    const stored = {
      ...EMPTY_BOOK_ANALYSIS,
      characters: [ANNA, BORIS],
      keyQuotes: [{ ...QUOTE, speakerKey: 'boris' }],
    };
    const data = runData(
      [item('characters', { outcome: 'waiting', value: [ANNA], regen })],
      null,
      { characters: true },
      { characters: blockPrint(stored.characters) },
    );
    const h = harness(data, stored);
    await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 1, 0);
    const [result] = h.run().items;
    expect(result.outcome).toBe('proposed');
    expect(result.verdict).toBe('flags');
    expect(result.remarks.map((r) => r.code)).toEqual(['IMPORT_INVALID']);
    expect(result.remarks[0].where).toContain('keyQuotes');
    expect(result.value).toEqual([ANNA]);
    expect(h.db.stored.characters).toEqual([ANNA, BORIS]);
    expect(h.saveGuarded).not.toHaveBeenCalled();
  });

  // Цитатами владеет ход: говорящего снимет сам «Accept», предложение без ложной ошибки (`T251`).
  for (const links of [null, LINKS]) {
    it(`a dropped character and the quotations of the run (${links ? 'with' : 'no'} theme links): a clean proposal, «Accept» drops the orphan speaker by the same write`, async () => {
      const keyQuotes = [{ ...QUOTE, speakerKey: 'boris' }];
      const NEXT = { ...QUOTE, interpretation: 'new', speakerKey: 'boris' };
      const stored = { ...EMPTY_BOOK_ANALYSIS, characters: [ANNA, BORIS], keyQuotes };
      const data = runData(
        [
          item('characters', { outcome: 'waiting', value: [ANNA], regen }),
          // Предложение цитат - с говорящим, которого «Accept» героев уберёт.
          item('keyQuotes', { hash: blockPrint(keyQuotes), value: [NEXT] }),
        ],
        links,
        { characters: true, keyQuotes: true },
        { characters: blockPrint(stored.characters), keyQuotes: blockPrint(keyQuotes) },
      );
      const step = {
        step: 1 as const,
        verdict: 'ok' as const,
        remarks: [],
        attempt: 1 as const,
        outcome: 'done' as const,
        failedReason: null,
        authorModel: 'a',
        review: { kind: 'answered' as const, model: 'r' },
        source: 'text' as const,
        dropped: [],
      };
      const h = harness({ ...data, steps: [step] }, stored);
      await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 1, 0);
      expect(h.run().items[0]).toMatchObject({ outcome: 'proposed', verdict: 'ok', remarks: [] });
      expect(h.db.stored).toEqual(stored);

      // Отметку идущей перегенерации снимает обработчик задачи после записи итога.
      await h.fields.mutate(ROW, analysisReadyGate, (d) => withItem(d, 0, { regen: null }));
      await h.fields.accept(ROW, 0);
      expect(h.db.stored.characters).toEqual([ANNA]);
      expect(h.db.stored.keyQuotes).toEqual([QUOTE]);
      expect(checkAnalysisRefs(h.db.stored)).toEqual([]);
      const run = h.run();
      expect(run.steps[0].dropped.map((f) => [f.code, f.path])).toEqual([
        ['IMPORT_INVALID', 'keyQuotes.0.speakerKey'],
      ]);
      expect(run.written.keyQuotes).toBe(blockPrint([QUOTE]));
      // Предложение цитат - на записанном блоке: его «Accept» не отбивается записью самого хода.
      expect(run.items[1].hash).toBe(blockPrint([QUOTE]));

      await h.fields.accept(ROW, 1);
      const { speakerKey: _speaker, ...accepted } = NEXT;
      void _speaker;
      expect(h.db.stored.keyQuotes).toEqual([accepted]);
      expect(checkAnalysisRefs(h.db.stored)).toEqual([]);
    });
  }

  for (const [name, owns, published] of [
    ['the quotations of the editor', false, false],
    ['a published version', true, true],
  ] as const) {
    it(`${name}: «Accept» of the characters leaves the saved quotations alone - the refs check answers 409`, async () => {
      const keyQuotes = [{ ...QUOTE, speakerKey: 'boris' }];
      const stored = { ...EMPTY_BOOK_ANALYSIS, characters: [ANNA, BORIS], keyQuotes };
      const data = runData(
        [item('characters', { hash: blockPrint(stored.characters), value: [ANNA] })],
        null,
        { characters: true, keyQuotes: owns },
        { characters: blockPrint(stored.characters), keyQuotes: blockPrint(keyQuotes) },
      );
      const h = harness(data, stored, checkRefs);
      h.db.published = published;
      const refused = await h.codeOf(
        h.fields.accept(ROW, 0, {
          expectedPrint: proposalPrint(h.run().items[0]),
          ...(published ? { readerId: 'editor' } : {}),
        }),
      );
      expect(refused).toMatchObject({
        code: 'ANALYSIS_WRITE_REFUSED',
        errors: ['keyQuotes.0.speakerKey: unknown character key "boris"'],
      });
      expect(h.db.stored).toEqual(stored);
      expect(h.run().items[0].outcome).toBe('proposed');
    });
  }

  // Героев редактор ещё не решил: снятый говорящий не вернулся бы (решение арбитра `T251 | qa-круг-2`).
  describe('the quotations speak by a character that waits for the editor', () => {
    const value = [
      { ...QUOTE, speakerKey: 'boris' },
      { text: 'Gone.', speakerKey: 'ghost' },
    ];
    const waiting = (saved: StoredBookAnalysis['characters']) => {
      const stored = { ...EMPTY_BOOK_ANALYSIS, characters: saved };
      const data = runData(
        [
          item('characters', { hash: blockPrint(saved), value: [ANNA, BORIS] }),
          item('keyQuotes', { hash: blockPrint(null), value }),
        ],
        null,
      );
      return harness(data, stored, checkRefs);
    };

    for (const saved of [[ANNA], null]) {
      it(`saved characters ${saved ? 'without him' : 'absent'}: the quotations first - 409, after the characters - written with the speaker`, async () => {
        const h = waiting(saved);
        expect((await h.codeOf(h.fields.accept(ROW, 1))).code).toBe('ANALYSIS_WRITE_REFUSED');
        expect(h.db.stored.keyQuotes).toBeNull();
        await h.fields.accept(ROW, 0);
        await h.fields.accept(ROW, 1);
        expect(h.db.stored.keyQuotes).toEqual([value[0], { text: 'Gone.' }]);
      });
    }

    it('the characters are discarded: the quotations are written without the speaker', async () => {
      const h = waiting([ANNA]);
      await h.fields.discardItem(ROW, 0);
      await h.fields.accept(ROW, 1);
      expect(h.db.stored.keyQuotes).toEqual([QUOTE, { text: 'Gone.' }]);
    });

    // `T256`: итог перегенерации героев до решения (`waiting`) держит говорящего при любом отпечатке.
    it('the characters wait as a regeneration result: the quotations first - 409', async () => {
      const stored = { ...EMPTY_BOOK_ANALYSIS, characters: [ANNA] };
      const data = runData(
        [
          item('characters', {
            outcome: 'waiting',
            hash: blockPrint([BORIS]),
            value: [ANNA, BORIS],
          }),
          item('keyQuotes', { hash: blockPrint(null), value }),
        ],
        null,
      );
      const h = harness(data, stored, checkRefs);
      expect((await h.codeOf(h.fields.accept(ROW, 1))).code).toBe('ANALYSIS_WRITE_REFUSED');
    });
  });

  it('a published version: «Accept» of the quotations writes what the editor saw, the speaker included', async () => {
    const value = [{ ...QUOTE, speakerKey: 'boris' }];
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: [ANNA], keyQuotes: [QUOTE] };
    const h = harness(
      runData([item('keyQuotes', { hash: blockPrint([QUOTE]), value })], null),
      stored,
    );
    h.db.published = true;
    await h.fields.accept(ROW, 0, {
      expectedPrint: proposalPrint(h.run().items[0]),
      readerId: 'editor',
    });
    expect(h.written[0].keyQuotes).toEqual(value);
  });

  it('a regenerated block without dangling references is a clean proposal: no flag', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: [ANNA, BORIS] };
    const data = runData(
      [item('characters', { outcome: 'waiting', value: [ANNA, BORIS], regen })],
      null,
      { characters: true },
      { characters: blockPrint(stored.characters) },
    );
    const h = harness(data, stored);
    await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 1, 0);
    expect(h.run().items[0]).toMatchObject({ outcome: 'proposed', verdict: 'ok', remarks: [] });
  });

  it('planStep with `only` plans that block alone and pours the links; without it the other waiting blocks of the step go too', () => {
    const state = {
      stored: { ...EMPTY_BOOK_ANALYSIS, themes: [theme('loss'), theme('home')] },
      published: false,
    };
    const data = runData(
      [
        item('characters', { outcome: 'waiting', value: [ANNA] }),
        item('facts.narrator', { outcome: 'waiting', value: 'Third person' }),
      ],
      LINKS,
      { characters: true, 'facts.narrator': true },
      {
        characters: blockPrint(null),
        'facts.narrator': blockPrint(null),
      },
    );
    const only = planStep(data, 1, state, 'en', null, 0);
    expect(only.writes).toEqual([0]);
    expect(only.dto).toEqual({
      language: 'en',
      characters: [{ ...ANNA, themeKeys: ['loss', 'home'] }],
    });
    const whole = planStep(data, 1, state, 'en');
    expect(whole.writes).toEqual([0, 1]);
    // Шаг хода связей не вливает: их вливает шаг 3 отдельным элементом.
    expect(whole.dto).toMatchObject({ characters: [ANNA] });
  });
});

describe('withThemeLinks', () => {
  it('no links or not a list - the value as it is; the limit cuts the tail and says so', () => {
    const themeKeys = new Set(['a', 'b']);
    const value = [ANNA];
    expect(withThemeLinks('characters', value, null, themeKeys, [])).toBe(value);
    expect(withThemeLinks('style', value, LINKS, themeKeys, [])).toBe(value);
    expect(withThemeLinks('characters', 'text', LINKS, themeKeys, [])).toBe('text');
    const max = BOOK_ANALYSIS_LIMITS.themeKeys;
    const many = Array.from({ length: max + 2 }, (_, i) => `k${i}`);
    const cut: Parameters<typeof withThemeLinks>[4] = [];
    const out = withThemeLinks(
      'characters',
      [ANNA],
      { characters: { anna: many }, keyQuotes: {} },
      new Set(many),
      cut,
    ) as Array<{ themeKeys: string[] }>;
    expect(out[0].themeKeys).toHaveLength(max);
    expect(cut).toEqual([expect.objectContaining({ code: 'LIMIT_OUT' })]);
  });
});

describe('Accept of a theme pours its key into characters and quotations (F07-1b, decision Б)', () => {
  const THEMES = [theme('loss'), theme('home')];
  const themeProposal = (stored: StoredBookAnalysis) =>
    item('themes', { step: 3, hash: blockPrint(targetValue(stored, 'themes')), value: THEMES });

  it('blocks the run still owns get the keys with the same write; written blocks stay', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: [ANNA, BORIS], keyQuotes: [QUOTE] };
    const data = runData(
      [themeProposal(stored)],
      LINKS,
      { characters: true, keyQuotes: true },
      {
        characters: blockPrint(stored.characters),
        keyQuotes: blockPrint(stored.keyQuotes),
      },
    );
    const h = harness(data, stored);
    await h.fields.accept(ROW, 0);
    expect(h.saveGuarded).toHaveBeenCalledTimes(1);
    expect(Object.keys(h.written[0]).sort()).toEqual([
      'characters',
      'keyQuotes',
      'language',
      'themes',
    ]);
    expect(h.db.stored.characters).toEqual([
      { ...ANNA, themeKeys: ['loss', 'home'] },
      { ...BORIS, themeKeys: ['home'] },
    ]);
    expect(h.db.stored.keyQuotes).toEqual([{ ...QUOTE, themeKeys: ['loss'] }]);
    // Записанное ходом - снова его: отпечаток после записи, следующий шаг вправе писать блок.
    expect(h.run().written.characters).toBe(blockPrint(h.db.stored.characters));
    expect(h.run().items.map((i) => [i.target, i.links, i.outcome])).toEqual([
      ['themes', false, 'accepted'],
    ]);
  });

  it('blocks the run does not own (the editor wrote them): new proposals of the links with the print of the block and the limit of themeKeys', async () => {
    const max = BOOK_ANALYSIS_LIMITS.themeKeys;
    const keys = Array.from({ length: max + 2 }, (_, i) => `t${i}`);
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED, keyQuotes: [QUOTE] };
    const data = {
      ...runData([
        item('themes', { step: 3, hash: blockPrint(null), value: keys.map(theme) }),
        item('keyQuotes', { step: 3, links: true, outcome: 'none', value: null }),
      ]),
      themeLinks: { characters: { anna: keys }, keyQuotes: { [quotePrint(QUOTE.text)]: ['t0'] } },
    };
    const h = harness(data, stored);
    await h.fields.accept(ROW, 0);
    expect(Object.keys(h.written[0]).sort()).toEqual(['language', 'themes']);
    expect(h.db.stored.characters).toEqual(EDITED);
    const items = h.run().items;
    // Снятое \`none\` того же блока переиспользуется, новое - в конец.
    expect(items.map((i) => [i.target, i.links, i.outcome])).toEqual([
      ['themes', false, 'accepted'],
      ['keyQuotes', true, 'proposed'],
      ['characters', true, 'proposed'],
    ]);
    expect(items[1]).toMatchObject({
      hash: blockPrint([QUOTE]),
      value: [{ ...QUOTE, themeKeys: ['t0'] }],
    });
    expect(items[2].hash).toBe(blockPrint(EDITED));
    const poured = (items[2].value as Array<{ themeKeys: string[] }>)[0].themeKeys;
    expect(poured).toEqual(keys.slice(0, max));
    // Предложение связей принимается тем же «Accept» со сверкой хэша.
    await h.fields.accept(ROW, 2);
    expect((h.db.stored.characters ?? [])[0].themeKeys).toEqual(keys.slice(0, max));
  });

  it('the editor changed the block after the theme proposal of links: its Accept is 409', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const h = harness(runData([themeProposal(stored)], LINKS), stored);
    await h.fields.accept(ROW, 0);
    const links = h.run().items.findIndex((i) => i.links);
    h.db.stored = { ...h.db.stored, characters: [{ ...ANNA, description: 'again' }] };
    expect((await h.codeOf(h.fields.accept(ROW, links))).code).toBe('ANALYSIS_BLOCK_CHANGED');
  });
});

describe('Accept of a block and then of its links (F07-1b, blocker 1)', () => {
  it('the links proposal follows the block the run itself accepted: its print is renewed, its Accept passes', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED, themes: [theme('loss')] };
    const linksValue = [{ ...EDITED[0], themeKeys: ['loss'] }];
    const h = harness(
      runData(
        [
          item('characters', { hash: blockPrint(EDITED), value: [ANNA, BORIS] }),
          item('characters', { step: 3, links: true, hash: blockPrint(EDITED), value: linksValue }),
        ],
        { characters: { anna: ['loss'], boris: ['loss'] }, keyQuotes: {} },
      ),
      stored,
    );
    await h.fields.accept(ROW, 0);
    // Ключи уже влиты «Accept» героев (А3): предложению связей нечего добавить - снято, не 409.
    expect(h.run().items.map((i) => i.outcome)).toEqual(['accepted', 'none']);
    expect(h.db.stored.characters).toEqual([
      { ...ANNA, themeKeys: ['loss'] },
      { ...BORIS, themeKeys: ['loss'] },
    ]);
  });

  it('keys the block accept could not pour (the theme is still a proposal) come back as a links proposal on the accepted block when the theme is accepted, and it is accepted', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const h = harness(
      runData(
        [
          item('characters', { hash: blockPrint(EDITED), value: [ANNA] }),
          item('characters', { step: 3, links: true, hash: blockPrint(EDITED), value: EDITED }),
          item('themes', { step: 3, hash: blockPrint(null), value: [theme('loss')] }),
        ],
        { characters: { anna: ['loss'] }, keyQuotes: {} },
      ),
      stored,
    );
    await h.fields.accept(ROW, 0);
    expect(h.run().items.map((i) => i.outcome)).toEqual(['accepted', 'none', 'proposed']);
    await h.fields.accept(ROW, 2);
    const links = h.run().items[1];
    expect(links).toMatchObject({ outcome: 'proposed', hash: blockPrint([ANNA]) });
    await h.fields.accept(ROW, 1);
    expect(h.db.stored.characters).toEqual([{ ...ANNA, themeKeys: ['loss'] }]);
  });
});

describe('409 after the attempts are spent (F07-1b, blocker 8)', () => {
  it('ANALYSIS_BLOCK_CHANGED carries the content of the block now, not null', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED, themes: [theme('loss')] };
    const h = harness(
      runData([item('characters', { hash: blockPrint(EDITED), value: [ANNA] })], {
        characters: { anna: ['t1', 't2', 't3', 't4'] },
        keyQuotes: {},
      }),
      stored,
      (db, call) => {
        // Темы меняются перед каждым замком: тело записи не сходится ни в одной попытке.
        db.stored = { ...db.stored, themes: [theme(`t${call}`)] };
      },
    );
    const body = await h.codeOf(h.fields.accept(ROW, 0));
    expect(body).toMatchObject({ code: 'ANALYSIS_BLOCK_CHANGED', current: EDITED });
  });
});

describe('a regenerated proposal enters merged only by Accept (/fix 2, blocker 4)', () => {
  const drop = {
    step: 1 as const,
    path: 'characters.0.quote',
    text: 'new drop',
    chapter: 1,
    reason: 'NOT_FOUND' as const,
  };
  const regenerated = () => ({
    ...runData([
      item('characters', { hash: blockPrint(EDITED), value: [BORIS], pendingDropped: [drop] }),
    ]),
    merged: { characters: [ANNA] },
    droppedQuotes: [{ ...drop, text: 'old drop' }],
  });

  it('Discard of the regenerated proposal: merged and the dropped quotations stay as before the regeneration', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const h = harness(regenerated(), stored);
    await h.fields.discardItem(ROW, 0);
    expect(h.run().merged.characters).toEqual([ANNA]);
    expect(h.run().droppedQuotes.map((d) => d.text)).toEqual(['old drop']);
  });

  it('Accept of the regenerated proposal: the block goes into merged, its dropped quotations replace the old ones', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const h = harness(regenerated(), stored);
    await h.fields.accept(ROW, 0);
    expect(h.run().merged.characters).toEqual([BORIS]);
    expect(h.run().droppedQuotes.map((d) => d.text)).toEqual(['new drop']);
    expect(h.run().items[0].pendingDropped).toBeNull();
  });
});

describe('a write of the run into an owned block and the cut themeKeys (/fix 3, blockers 1, 3, 4)', () => {
  const step = (n: 1 | 2 | 3) => ({
    step: n,
    verdict: 'ok' as const,
    remarks: [],
    attempt: 1 as const,
    outcome: 'done' as const,
    failedReason: null,
    authorModel: 'm',
    review: null,
    source: 'text' as const,
    dropped: [],
  });
  const withSteps = (data: AnalysisWriteData): AnalysisWriteData => ({
    ...data,
    steps: [step(1), step(2), step(3)],
  });

  it('Accept of a theme writes the owned characters: every proposal of the characters gets the print of the written block - the plain one and the links (blocker 1)', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: [ANNA] };
    const data = runData(
      [
        item('themes', { step: 3, hash: blockPrint(null), value: [theme('loss')] }),
        // Итог перегенерации героев, предложение над тем же блоком.
        item('characters', { hash: blockPrint([ANNA]), value: [ANNA, BORIS] }),
      ],
      { characters: { anna: ['loss'] }, keyQuotes: {} },
      { characters: true },
      { characters: blockPrint([ANNA]) },
    );
    const h = harness(data, stored);
    await h.fields.accept(ROW, 0);
    expect(h.db.stored.characters).toEqual([{ ...ANNA, themeKeys: ['loss'] }]);
    expect(h.run().items[1].hash).toBe(blockPrint(h.db.stored.characters));
    // Не 409: ход сам изменил блок, предложение принимается.
    await h.fields.accept(ROW, 1);
    expect(h.run().items[1].outcome).toBe('accepted');
  });

  it('a regenerated result written into an empty owned block: the other proposals of that unit get the print of the written block, the links are rebuilt on it (blocker 1)', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, themes: [theme('loss')] };
    const regen = { operationId: 'op2', remark: null, pending: null, previous: null };
    const data = runData(
      [
        item('characters', { outcome: 'waiting', value: [ANNA], regen, pendingDropped: [] }),
        item('characters', { step: 3, links: true, hash: blockPrint(null), value: [] }),
      ],
      { characters: { anna: ['loss'] }, keyQuotes: {} },
      { characters: true },
      { characters: blockPrint(null) },
    );
    const h = harness(data, stored);
    await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 1, 0);
    const [written, links] = h.run().items;
    expect(written.outcome).toBe('written');
    // Связи уже влиты записью перегенерации: предложению связей нечего добавить.
    expect(links.outcome).toBe('none');
    // В merged - фактически записанное, с влитыми themeKeys (blocker 4).
    expect(h.run().merged.characters).toEqual([{ ...ANNA, themeKeys: ['loss'] }]);
  });

  it('Accept of characters: merged gets the block as written, with the poured themeKeys (blocker 4)', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED, themes: [theme('loss')] };
    const h = harness(
      runData(
        [item('characters', { hash: blockPrint(EDITED), value: [ANNA], pendingDropped: [] })],
        {
          characters: { anna: ['loss'] },
          keyQuotes: {},
        },
      ),
      stored,
    );
    await h.fields.accept(ROW, 0);
    expect(h.run().merged.characters).toEqual([{ ...ANNA, themeKeys: ['loss'] }]);
  });

  it('themeKeys cut by the limit at Accept go into steps[].dropped of the themes step as LIMIT_OUT, replaced by code and path, not added again (blocker 3)', async () => {
    const max = BOOK_ANALYSIS_LIMITS.themeKeys;
    const keys = Array.from({ length: max + 2 }, (_, i) => `t${i}`);
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED, themes: keys.map(theme) };
    const proposal = () => item('characters', { hash: blockPrint(EDITED), value: [ANNA] });
    const h = harness(
      withSteps(runData([proposal(), proposal()], { characters: { anna: keys }, keyQuotes: {} })),
      stored,
    );
    await h.fields.accept(ROW, 0);
    const dropped = () => h.run().steps.find((s) => s.step === 3)?.dropped ?? [];
    expect(dropped()).toEqual([
      expect.objectContaining({ code: 'LIMIT_OUT', path: 'characters.anna.themeKeys' }),
    ]);
    // Второе предложение над тем же блоком: та же обрезка - замена, а не вторая строка.
    h.db.stored = { ...h.db.stored, characters: EDITED };
    await h.fields.accept(ROW, 1);
    expect(dropped()).toHaveLength(1);
  });
});

describe('F07-2b: regeneration of the blocks of steps 3-5 in the decision and Accept', () => {
  const regen = { operationId: 'op2', remark: null, pending: null, previous: null };
  const SRC = (n: number) => ({ title: `Source ${n}`, url: `https://s.example/${n}` });
  const stepOf = (n: 1 | 2 | 3 | 4 | 5) => ({
    step: n,
    verdict: 'ok' as const,
    remarks: [],
    attempt: 1 as const,
    outcome: 'done' as const,
    failedReason: null,
    authorModel: 'm',
    review: null,
    source: 'text' as const,
    dropped: [],
  });
  const steps = (data: AnalysisWriteData): AnalysisWriteData => ({
    ...data,
    steps: ([1, 2, 3, 4, 5] as const).map(stepOf),
  });
  const dropped = (data: AnalysisWriteData, n: number) =>
    data.steps.find((s) => s.step === n)?.dropped ?? [];

  it('themeKeys cut at a regeneration that is written go to the themes step, not to the step of the block', async () => {
    const max = BOOK_ANALYSIS_LIMITS.themeKeys;
    const keys = Array.from({ length: max + 1 }, (_, i) => `t${i}`);
    const stored = { ...EMPTY_BOOK_ANALYSIS, themes: keys.map(theme) };
    const data = steps(
      runData(
        [item('characters', { outcome: 'waiting', value: [ANNA], regen, pendingDropped: [] })],
        { characters: { anna: keys }, keyQuotes: {} },
        { characters: true },
        { characters: blockPrint(null) },
      ),
    );
    const h = harness(data, stored);
    await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 1, 0);
    expect(h.run().items[0].outcome).toBe('written');
    expect(dropped(h.run(), 3)).toEqual([
      expect.objectContaining({ code: 'LIMIT_OUT', path: 'characters.anna.themeKeys' }),
    ]);
    expect(dropped(h.run(), 1)).toEqual([]);
  });

  it('a regenerated proposal records no LIMIT_OUT - the cut is recorded by its Accept', async () => {
    const max = BOOK_ANALYSIS_LIMITS.themeKeys;
    const keys = Array.from({ length: max + 1 }, (_, i) => `t${i}`);
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED, themes: keys.map(theme) };
    const data = steps(
      runData(
        [item('characters', { outcome: 'waiting', value: [ANNA], regen, pendingDropped: [] })],
        { characters: { anna: keys }, keyQuotes: {} },
      ),
    );
    const h = harness(data, stored);
    await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 1, 0);
    expect(h.run().items[0].outcome).toBe('proposed');
    expect(dropped(h.run(), 3)).toEqual([]);
    expect(dropped(h.run(), 1)).toEqual([]);
  });

  it('regenerated themes written into an empty owned block: their links go into the owned characters by the same write and join the links of the run', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: [ANNA] };
    const newLinks = { characters: { anna: ['sin'] }, keyQuotes: {} };
    const data = runData(
      [
        item('themes', {
          step: 3,
          outcome: 'waiting',
          value: [theme('sin')],
          regen,
          pendingDropped: [],
          pendingLinks: newLinks,
        }),
      ],
      { characters: { anna: ['old'] }, keyQuotes: {} },
      { themes: true, characters: true },
      { themes: blockPrint(null), characters: blockPrint([ANNA]) },
    );
    const h = harness(data, stored);
    await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 3, 0);
    expect(h.saveGuarded).toHaveBeenCalledTimes(1);
    expect(h.db.stored.themes).toEqual([theme('sin')]);
    expect(h.db.stored.characters).toEqual([{ ...ANNA, themeKeys: ['sin'] }]);
    expect(h.run().themeLinks).toEqual({ characters: { anna: ['old', 'sin'] }, keyQuotes: {} });
    expect(h.run().written.characters).toBe(blockPrint(h.db.stored.characters));
    expect(h.run().items[0]).toMatchObject({ outcome: 'written', pendingLinks: null });
  });

  it('regenerated themes as a proposal keep the links of the run until Accept; Accept pours the new links and joins them to the links of the run', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: [ANNA], themes: [theme('old')] };
    const newLinks = { characters: { anna: ['sin'] }, keyQuotes: {} };
    const oldLinks = { characters: { anna: ['old'] }, keyQuotes: {} };
    const data = runData(
      [
        item('themes', {
          step: 3,
          outcome: 'waiting',
          value: [theme('sin')],
          regen,
          pendingDropped: [],
          pendingLinks: newLinks,
        }),
      ],
      oldLinks,
      { characters: true },
      { characters: blockPrint([ANNA]) },
    );
    const h = harness(data, stored);
    await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 3, 0);
    expect(h.run().items[0].outcome).toBe('proposed');
    expect(h.run().themeLinks).toEqual(oldLinks);
    expect(h.saveGuarded).not.toHaveBeenCalled();
    await h.fields.mutate(ROW, analysisReadyGate, (d) => ({
      ...d,
      items: [{ ...d.items[0], regen: null }],
    }));
    await h.fields.accept(ROW, 0);
    expect(h.db.stored.themes).toEqual([theme('sin')]);
    expect(h.db.stored.characters).toEqual([{ ...ANNA, themeKeys: ['sin'] }]);
    expect(h.run().themeLinks).toEqual({ characters: { anna: ['old', 'sin'] }, keyQuotes: {} });
  });

  it('a regenerated step 5 block written into an empty owned block: its sources are added to the saved ones by url in the same write', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, sources: [SRC(0)] };
    const data = runData(
      [
        item('context', {
          step: 5,
          outcome: 'waiting',
          value: 'New paragraph.',
          regen,
          pendingDropped: [],
          pendingSources: [SRC(0), SRC(1)],
        }),
      ],
      null,
      { context: true, sources: true },
      { context: blockPrint(null), sources: blockPrint([SRC(0)]) },
    );
    const h = harness(data, stored);
    await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 5, 0);
    expect(h.saveGuarded).toHaveBeenCalledTimes(1);
    expect(h.written[0]).toMatchObject({ context: 'New paragraph.', sources: [SRC(0), SRC(1)] });
    expect(h.run().written.sources).toBe(blockPrint([SRC(0), SRC(1)]));
    expect(h.run().items[0]).toMatchObject({ outcome: 'written', pendingSources: null });
  });

  it('the run may write the block but not the sources (the editor changed them): the block and its sources go as one proposal', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, sources: [SRC(9)] };
    const data = runData(
      [
        item('context', {
          step: 5,
          outcome: 'waiting',
          value: 'New paragraph.',
          regen,
          pendingDropped: [],
          pendingSources: [SRC(1)],
        }),
      ],
      null,
      { context: true, sources: true },
      { context: blockPrint(null), sources: blockPrint([SRC(0)]) },
    );
    const h = harness(data, stored);
    await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 5, 0);
    expect(h.saveGuarded).not.toHaveBeenCalled();
    expect(h.run().items[0]).toMatchObject({
      outcome: 'proposed',
    });
  });

  it('Accept of a step 5 proposal writes the sources with it; the editor changed the sources - their edit is kept and the new one added; a neighbour proposal is not broken by the first Accept', async () => {
    const stored = {
      ...EMPTY_BOOK_ANALYSIS,
      context: 'Old.',
      reception: 'Old.',
      sources: [SRC(0)],
    };
    const proposal = (target: 'context' | 'reception', n: number) =>
      item(target, {
        step: 5,
        hash: blockPrint('Old.'),
        value: `New ${target}.`,
        pendingDropped: [],
        pendingSources: [SRC(n)],
      });
    const h = harness(runData([proposal('context', 1), proposal('reception', 2)], null), stored);
    await h.fields.accept(ROW, 0);
    expect(h.db.stored.sources).toEqual([SRC(0), SRC(1)]);
    expect(h.db.stored.context).toBe('New context.');
    // Соседнее предложение: источники дополнил «Accept» хода, а не редактор - не 409.
    await h.fields.accept(ROW, 1);
    expect(h.db.stored.sources).toEqual([SRC(0), SRC(1), SRC(2)]);

    // Источники правил редактор: объединение только добавляет - его правка остаётся (круг 3, B).
    const edited = harness(runData([proposal('context', 1)], null), {
      ...stored,
      sources: [SRC(7)],
    });
    await edited.fields.accept(ROW, 0);
    expect(edited.db.stored.sources).toEqual([SRC(7), SRC(1)]);
  });
});

describe('F07-2b, /fix 1: links, sources and their prints after a write', () => {
  const regen = { operationId: 'op2', remark: null, pending: null, previous: null };
  const SRC = (n: number) => ({ title: `Source ${n}`, url: `https://s.example/${n}` });

  it('regenerated themes with empty links of the answer do not wipe the links of the run (merge, not replace)', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, themes: [theme('loss')] };
    const data = runData(
      [
        item('themes', {
          step: 3,
          outcome: 'waiting',
          value: [theme('loss')],
          regen,
          pendingDropped: [],
          pendingLinks: { characters: {}, keyQuotes: {} },
        }),
      ],
      LINKS,
      { themes: true },
      { themes: blockPrint(null) },
    );
    const h = harness(data, { ...stored, themes: undefined } as unknown as StoredBookAnalysis);
    await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 3, 0);
    expect(h.run().items[0].outcome).toBe('written');
    expect(h.run().themeLinks).toEqual(LINKS);
  });

  it('two waiting step 5 blocks decided together (a break before the decision): the sources of both are written, not the last only', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, sources: [SRC(0)] };
    const waiting = (target: 'context' | 'reception', n: number) =>
      item(target, {
        step: 5,
        outcome: 'waiting',
        value: `New ${target}.`,
        pendingDropped: [],
        pendingSources: [SRC(n)],
      });
    const data = runData(
      [waiting('context', 1), waiting('reception', 2)],
      null,
      { context: true, reception: true, sources: true },
      {
        context: blockPrint(null),
        reception: blockPrint(null),
        sources: blockPrint([SRC(0)]),
      },
    );
    const h = harness(data, stored, () => undefined, 'building');
    await h.fields.settleStep(ROW, analysisRunGate('op1'), 5);
    expect(h.db.stored.sources).toEqual([SRC(0), SRC(1), SRC(2)]);
  });

  it('Accept of a step 5 proposal while the run owns the sources: the run keeps them (written), a sources proposal follows the written block', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, context: 'Old.', sources: [SRC(0)] };
    const data = runData(
      [
        item('context', {
          step: 5,
          hash: blockPrint('Old.'),
          value: 'New.',
          pendingDropped: [],
          pendingSources: [SRC(1)],
        }),
        item('sources', { step: 5, hash: blockPrint([SRC(0)]), value: [SRC(0), SRC(3)] }),
      ],
      null,
      { sources: true },
      { sources: blockPrint([SRC(0)]) },
    );
    const h = harness(data, stored);
    await h.fields.accept(ROW, 0);
    expect(h.run().written.sources).toBe(blockPrint([SRC(0), SRC(1)]));
    expect(h.run().items[1].hash).toBe(blockPrint([SRC(0), SRC(1)]));
    await h.fields.accept(ROW, 1);
    expect(h.run().items[1].outcome).toBe('accepted');
  });

  it('Accept of the sources proposal: a regenerated step 5 proposal compares the sources with the written block, not 409 forever', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, context: 'Old.', sources: [SRC(0)] };
    const data = runData(
      [
        item('sources', { step: 5, hash: blockPrint([SRC(0)]), value: [SRC(0), SRC(3)] }),
        item('context', {
          step: 5,
          hash: blockPrint('Old.'),
          value: 'New.',
          pendingDropped: [],
          pendingSources: [SRC(1)],
        }),
      ],
      null,
    );
    const h = harness(data, stored);
    await h.fields.accept(ROW, 0);
    await h.fields.accept(ROW, 1);
    expect(h.db.stored.sources).toEqual([SRC(0), SRC(3), SRC(1)]);
  });
});

describe('F07-2b, /fix 3: the limit of the sources by the fact and one source of the theme links', () => {
  const regen = { operationId: 'op2', remark: null, pending: null, previous: null };
  const SRC = (n: number) => ({ title: `Source ${n}`, url: `https://s.example/${n}` });
  const full = (count: number) => Array.from({ length: count }, (_, i) => SRC(100 + i));
  const waiting = (pendingSources: Array<{ title: string; url: string }>) =>
    item('context', {
      step: 5,
      outcome: 'waiting',
      value: 'New.',
      regen,
      pendingDropped: [],
      pendingSources,
    });

  it('no saved sources at all (null): the regenerated block and its sources are written', async () => {
    const data = runData(
      [waiting([SRC(1)])],
      null,
      { context: true, sources: true },
      {
        context: blockPrint(null),
        sources: blockPrint(null),
      },
    );
    const h = harness(data, EMPTY_BOOK_ANALYSIS);
    await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 5, 0);
    expect(h.saveGuarded).toHaveBeenCalledTimes(1);
    expect(h.db.stored).toMatchObject({ context: 'New.', sources: [SRC(1)] });
    expect(h.run().items[0].outcome).toBe('written');
  });

  it('every source of the block is already saved: the block is written though the run does not own the sources, the sources stay', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, sources: [SRC(7), SRC(1)] };
    const data = runData(
      [waiting([SRC(1)])],
      null,
      { context: true },
      {
        context: blockPrint(null),
      },
    );
    const h = harness(data, stored);
    await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 5, 0);
    expect(h.written[0]).toEqual({ language: 'en', context: 'New.' });
    expect(h.db.stored.sources).toEqual([SRC(7), SRC(1)]);
  });

  it('the union does not fit the limit: the block is a proposal flagged LIMIT_OUT on the sources, its Accept is 409 ANALYSIS_WRITE_REFUSED', async () => {
    const saved = full(BOOK_ANALYSIS_LIMITS.sources);
    const stored = { ...EMPTY_BOOK_ANALYSIS, sources: saved };
    const data = runData(
      [waiting([SRC(1)])],
      null,
      { context: true, sources: true },
      {
        context: blockPrint(null),
        sources: blockPrint(saved),
      },
    );
    const h = harness(data, stored);
    await h.fields.settleStep(ROW, analysisRegenGate('op2', 0), 5, 0);
    expect(h.saveGuarded).not.toHaveBeenCalled();
    const proposal = h.run().items[0];
    expect(proposal).toMatchObject({ outcome: 'proposed', verdict: 'flags' });
    expect(proposal.remarks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'LIMIT_OUT', where: expect.stringMatching(/^sources/) }),
      ]),
    );
    await h.fields.mutate(ROW, analysisReadyGate, (d) => ({
      ...d,
      items: [{ ...d.items[0], regen: null }],
    }));
    expect((await h.codeOf(h.fields.accept(ROW, 0))).code).toBe('ANALYSIS_WRITE_REFUSED');
    expect(h.saveGuarded).not.toHaveBeenCalled();
  });

  it('another write of the sources before the Accept, the union still fits: Accept passes (no stale print)', async () => {
    const stored = {
      ...EMPTY_BOOK_ANALYSIS,
      context: 'Old.',
      reception: 'Old.',
      sources: [SRC(0)],
    };
    const proposal = (target: 'context' | 'reception', n: number) =>
      item(target, {
        step: 5,
        hash: blockPrint('Old.'),
        value: `New ${target}.`,
        pendingDropped: [],
        pendingSources: [SRC(n)],
      });
    const h = harness(runData([proposal('context', 1), proposal('reception', 2)], null), stored);
    // Редактор дописал источник руками между предложениями и «Accept».
    h.db.stored = { ...h.db.stored, sources: [SRC(0), SRC(9)] };
    await h.fields.accept(ROW, 1);
    expect(h.db.stored.sources).toEqual([SRC(0), SRC(9), SRC(2)]);
  });

  it('the sources fill up between the read and the lock: the body is rebuilt and the Accept is 409 ANALYSIS_WRITE_REFUSED, nothing is written', async () => {
    const saved = full(BOOK_ANALYSIS_LIMITS.sources - 1);
    const stored = { ...EMPTY_BOOK_ANALYSIS, context: 'Old.', sources: saved };
    const proposal = item('context', {
      step: 5,
      hash: blockPrint('Old.'),
      value: 'New.',
      pendingDropped: [],
      pendingSources: [SRC(1)],
    });
    const h = harness(runData([proposal], null), stored, (db, call) => {
      // Редактор занял последнее место, пока «Accept» шёл к замку.
      if (call === 1) db.stored = { ...db.stored, sources: [...saved, SRC(50)] };
    });
    expect((await h.codeOf(h.fields.accept(ROW, 0))).code).toBe('ANALYSIS_WRITE_REFUSED');
    expect(h.written).toEqual([]);
    expect(h.db.stored.context).toBe('Old.');
  });

  it('a neighbour proposal whose union no longer fits after an Accept: its Accept is 409 ANALYSIS_WRITE_REFUSED, nothing is written', async () => {
    const saved = full(BOOK_ANALYSIS_LIMITS.sources - 1);
    const stored = { ...EMPTY_BOOK_ANALYSIS, context: 'Old.', reception: 'Old.', sources: saved };
    const proposal = (target: 'context' | 'reception', n: number) =>
      item(target, {
        step: 5,
        hash: blockPrint('Old.'),
        value: `New ${target}.`,
        pendingDropped: [],
        pendingSources: [SRC(n)],
      });
    const h = harness(runData([proposal('context', 1), proposal('reception', 2)], null), stored);
    await h.fields.accept(ROW, 0);
    expect(h.db.stored.sources).toHaveLength(BOOK_ANALYSIS_LIMITS.sources);
    expect((await h.codeOf(h.fields.accept(ROW, 1))).code).toBe('ANALYSIS_WRITE_REFUSED');
    expect(h.db.stored.reception).toBe('Old.');
  });

  it('Accept of regenerated themes pours the links of the run too, not only those of the answer, into the characters the run owns', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: [ANNA, BORIS], themes: [theme('love')] };
    const data = runData(
      [
        item('themes', {
          step: 3,
          hash: blockPrint([theme('love')]),
          value: [theme('love'), theme('war')],
          pendingDropped: [],
          // Ответ связал только Бориса; связь Анны с «love» - у хода.
          pendingLinks: { characters: { boris: ['war'] }, keyQuotes: {} },
        }),
      ],
      { characters: { anna: ['love'] }, keyQuotes: {} },
      { characters: true },
      { characters: blockPrint([ANNA, BORIS]) },
    );
    const h = harness(data, stored);
    await h.fields.accept(ROW, 0);
    expect(h.db.stored.characters).toEqual([
      { ...ANNA, themeKeys: ['love'] },
      { ...BORIS, themeKeys: ['war'] },
    ]);
  });
});

describe('SEO after Accept (F09-5)', () => {
  const proposal = (stored: StoredBookAnalysis) =>
    item('characters', {
      hash: blockPrint(targetValue(stored, 'characters')),
      value: [ANNA, BORIS],
    });

  it('usage is refreshed once, after the accepted block is committed', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const h = harness(runData([proposal(stored)]), stored);
    h.usage.refresh.mockImplementation(() => {
      expect(h.db.stored.characters).toEqual([ANNA, BORIS]);
      expect(h.run().items[0].outcome).toBe('accepted');
      return Promise.resolve();
    });
    await h.fields.accept(ROW, 0);
    expect(h.usage.refresh).toHaveBeenCalledTimes(1);
    expect(h.usage.refreshQuietly).toHaveBeenCalledTimes(1);
    expect(h.usage.refreshQuietly).toHaveBeenCalledWith('v1', 'analysis');
  });

  it('a refused Accept refreshes nothing', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const h = harness(runData([proposal(stored)]), {
      ...stored,
      characters: [{ ...ANNA, description: 'edited again' }],
    });
    await h.codeOf(h.fields.accept(ROW, 0));
    expect(h.usage.refresh).not.toHaveBeenCalled();
  });

  it('with keywords the coverage of the run draft goes into the run data', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const data = { ...runData([proposal(stored)]), merged: { mainIdea: 'A book about bells.' } };
    const h = harness(data, stored);
    const coverage: SeoCoverage = {
      primaryUsed: 0,
      primaryTotal: 1,
      keywords: [{ id: 'k1', phrase: 'bells', primary: true, found: false, exact: 0 }],
      warnings: [{ kind: 'primary_missing', phrase: 'bells' }],
    };
    h.usage.draftCoverage.mockResolvedValue(coverage);
    await h.fields.accept(ROW, 0);
    // Сводка - под замком хода тем же соединением `tx` (B09), страница - `analysisPage`.
    expect(h.usage.draftCoverage).toHaveBeenCalledTimes(1);
    expect(h.usage.draftCoverage).toHaveBeenCalledWith(
      'v1',
      'en',
      'analysis',
      [analysisPage({ mainIdea: 'A book about bells.' })],
      { db: h.tx },
    );
    expect(h.run().seoCoverage).toEqual(coverage);
  });

  it('Accept for «Accept all» (noteSeo: false) leaves the coverage and the refresh to the pass', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const h = harness(runData([proposal(stored)]), stored);
    await h.fields.accept(ROW, 0, undefined, { noteSeo: false });
    expect(h.db.stored.characters).toEqual([ANNA, BORIS]);
    expect(h.usage.draftCoverage).not.toHaveBeenCalled();
    expect(h.usage.refreshQuietly).not.toHaveBeenCalled();
  });

  it('a failed refresh does not undo the accepted block', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const h = harness(runData([proposal(stored)]), stored);
    h.usage.refresh.mockRejectedValue(new Error('lock timeout'));
    await expect(h.fields.accept(ROW, 0)).resolves.toBeUndefined();
    expect(h.run().items[0].outcome).toBe('accepted');
  });

  // Круг 4 (решение `F09 | F09-5 круг 4` F): отброшенный блок на странице не стоит.
  it('Discard recounts the coverage without the discarded block; no core refresh', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const data = {
      ...runData([proposal(stored)]),
      merged: { mainIdea: 'A book about bells.', characters: [ANNA, BORIS] },
    };
    const h = harness(data, stored);
    await h.fields.discardItem(ROW, 0);
    expect(h.run().items[0].outcome).toBe('discarded');
    expect(h.usage.draftCoverage).toHaveBeenCalledTimes(1);
    expect(h.usage.draftCoverage).toHaveBeenCalledWith(
      'v1',
      'en',
      'analysis',
      [analysisPage({ mainIdea: 'A book about bells.' })],
      { db: h.tx },
    );
    expect(h.usage.refreshQuietly).not.toHaveBeenCalled();
  });

  // `LEGACY-522`, решение арбитра `F09 | F09-12` В2: отклонённые «Key quotes» унесли цитатный главный -
  // замечание кода у «Главной мысли» с флагом; ключ вернулся на страницу - замечание снято, вердикт `ok`.
  it('Discard of key quotes that carried the quote main key flags the main idea; the key back clears it', async () => {
    const quoteKey = (found: boolean): SeoCoverage => ({
      primaryUsed: found ? 1 : 0,
      primaryTotal: 1,
      keywords: [{ id: 'k1', phrase: 'dorian gray quotes', primary: true, found, exact: 0 }],
      warnings: found ? [] : [{ kind: 'primary_missing', phrase: 'dorian gray quotes' }],
    });
    const data = {
      ...runData([
        item('keyQuotes', { outcome: 'proposed' }),
        item('mainIdea', { step: 3, outcome: 'written', review: ANSWERED }),
        item('themes', { step: 3, outcome: 'written' }),
      ]),
      merged: { mainIdea: 'Beauty corrupts.' },
    };
    const h = harness(data, EMPTY_BOOK_ANALYSIS);
    h.usage.draftCoverage.mockResolvedValue(quoteKey(false));
    await h.fields.discardItem(ROW, 0);
    const [, mainIdea, themes] = h.run().items;
    expect(mainIdea.verdict).toBe('flags');
    expect(mainIdea.remarks).toEqual([
      expect.objectContaining({ code: 'QUOTE_KEY_MISSING', where: 'mainIdea', by: 'code' }),
    ]);
    expect(themes.remarks).toEqual([]);
    expect(h.run().seoCoverage).toEqual(quoteKey(false));
    // Повтор сверки ставит то же замечание один раз.
    h.usage.draftCoverage.mockResolvedValue(quoteKey(false));
    await h.fields.noteSeo(ROW, analysisReadyGate);
    expect(h.run().items[1].remarks).toHaveLength(1);
    h.usage.draftCoverage.mockResolvedValue(quoteKey(true));
    await h.fields.noteSeo(ROW, analysisReadyGate);
    expect(h.run().items[1]).toMatchObject({ verdict: 'ok', remarks: [] });
    // Ключей не стало (сводки нет) - прежнее замечание тоже снимается.
    h.usage.draftCoverage.mockResolvedValue(quoteKey(false));
    await h.fields.noteSeo(ROW, analysisReadyGate);
    expect(h.run().items[1].remarks).toHaveLength(1);
    h.usage.draftCoverage.mockResolvedValue(null);
    await h.fields.noteSeo(ROW, analysisReadyGate);
    expect(h.run().items[1]).toMatchObject({ verdict: 'ok', remarks: [] });
  });

  // Решение арбитра `F09 | F09-12 круг 1` Q2: без пункта цитат и цитат на странице (книга без цитат) -
  // только `primary_missing`, замечания кода нет.
  it('no key quotes in the run and on the page - no QUOTE_KEY_MISSING, primary_missing only', async () => {
    const h = harness(
      {
        ...runData([item('mainIdea', { step: 3, outcome: 'written' })]),
        merged: { mainIdea: 'Idea.' },
      },
      EMPTY_BOOK_ANALYSIS,
    );
    const coverage: SeoCoverage = {
      primaryUsed: 0,
      primaryTotal: 1,
      keywords: [{ id: 'k1', phrase: 'dorian gray quotes', primary: true, found: false, exact: 0 }],
      warnings: [{ kind: 'primary_missing', phrase: 'dorian gray quotes' }],
    };
    h.usage.draftCoverage.mockResolvedValue(coverage);
    await h.fields.noteSeo(ROW, analysisReadyGate);
    expect(h.run().items[0].remarks).toEqual([]);
    expect(h.run().seoCoverage).toEqual(coverage);
  });

  // Решения арбитра `F09 | F09-12 круг 1` Q1, `круг 2` K2-K3: «стоит на странице» шага 3 - страница
  // сверки, у цитат и у стиля; пункт связей тем - не цитаты хода.
  it('pageKeyBlocks: page quotes and style without the discarded ones; stored only when the run has none', () => {
    const q = (text: string) => ({ text, chapter: 1, interpretation: 'Why.' });
    const d = (device: string) => ({
      device,
      explanation: 'E.',
      example: { text: 'L.', chapter: 1 },
    });
    const stored = { keyQuotes: [q('Stored line.')], style: [d('Stored device')] };
    const own = {
      ...runData([
        item('keyQuotes', { outcome: 'proposed' }),
        item('style', { outcome: 'proposed' }),
      ]),
      merged: { keyQuotes: [q('Run line.')], style: [d('Run device')] },
    };
    expect(pageKeyBlocks(own, stored)).toEqual({
      keyQuotes: [q('Run line.')],
      style: [d('Run device')],
    });
    const gone = {
      ...own,
      items: [item('keyQuotes', { outcome: 'discarded' }), item('style', { outcome: 'discarded' })],
    };
    expect(pageKeyBlocks(gone, stored)).toEqual({ keyQuotes: [], style: [] });
    expect(pageKeyBlocks({ ...runData([]), merged: { keyQuotes: [] } }, stored).keyQuotes).toEqual(
      [],
    );
    expect(pageKeyBlocks(runData([]), stored)).toEqual(stored);
    expect(pageKeyBlocks(runData([]), { keyQuotes: null, style: null })).toEqual({
      keyQuotes: [],
      style: [],
    });
    // Связи тем шага 3 (`links`) - не цитаты хода: сохранённые остаются стоящими.
    const links = runData([item('keyQuotes', { step: 3, outcome: 'waiting', links: true })]);
    expect(pageKeyBlocks(links, stored).keyQuotes).toEqual([q('Stored line.')]);
  });

  // Решение арбитра `F09 | F09-12 круг 2` K2: пункт связей тем без цитат хода замечания не ставит.
  it('a theme links item on key quotes is not the run quotes - no QUOTE_KEY_MISSING', async () => {
    const h = harness(
      {
        ...runData([
          item('keyQuotes', { step: 3, outcome: 'written', links: true }),
          item('mainIdea', { step: 3, outcome: 'written', review: ANSWERED }),
        ]),
        merged: { mainIdea: 'Idea.' },
      },
      EMPTY_BOOK_ANALYSIS,
    );
    h.usage.draftCoverage.mockResolvedValue({
      primaryUsed: 0,
      primaryTotal: 1,
      keywords: [{ id: 'k1', phrase: 'dorian gray quotes', primary: true, found: false, exact: 0 }],
      warnings: [{ kind: 'primary_missing', phrase: 'dorian gray quotes' }],
    });
    await h.fields.noteSeo(ROW, analysisReadyGate);
    expect(h.run().items[1].remarks).toEqual([]);
  });

  it('withQuoteKeyRemark: other remarks stay, failed stays failed, a discarded main idea gets none', () => {
    const remark = codeRemark('QUOTE_KEY_MISSING', 'mainIdea', 'lost');
    const other = codeRemark('JUNK', 'mainIdea', 'junk');
    const data = runData([
      item('mainIdea', { step: 3, outcome: 'written', verdict: 'flags', remarks: [other] }),
      item('mainIdea', { step: 3, outcome: 'none', verdict: 'failed' }),
      item('mainIdea', { step: 3, outcome: 'discarded' }),
      item('mainIdea', { step: 3, outcome: 'proposed', review: ANSWERED }),
      item('mainIdea', { step: 3, outcome: 'accepted', review: ANSWERED }),
      item('mainIdea', { step: 3, outcome: 'waiting', review: ANSWERED }),
      // Ждущий итог перегенерации: его текст ещё не в `merged`, сводка его не видела.
      item('mainIdea', { step: 3, outcome: 'proposed', review: ANSWERED, pendingDropped: [] }),
    ]);
    const marked = withQuoteKeyRemark(data, remark);
    expect(marked.items.map((i) => [i.verdict, i.remarks.map((r) => r.code)])).toEqual([
      ['flags', ['JUNK', 'QUOTE_KEY_MISSING']],
      ['failed', []],
      ['ok', []],
      ['flags', ['QUOTE_KEY_MISSING']],
      ['flags', ['QUOTE_KEY_MISSING']],
      ['flags', ['QUOTE_KEY_MISSING']],
      ['ok', []],
    ]);
    // Снятие: `ok` только при ответе проверяющей (`F06 | F06-1` В5), иначе `flags`.
    const unreviewed = runData([
      item('mainIdea', { step: 3, outcome: 'written', verdict: 'flags', remarks: [remark] }),
    ]);
    expect(withQuoteKeyRemark(unreviewed, null).items[0]).toMatchObject({
      verdict: 'flags',
      remarks: [],
    });
    expect(withQuoteKeyRemark(marked, null).items[3]).toMatchObject({ verdict: 'ok', remarks: [] });
    expect(withQuoteKeyRemark(marked, remark)).toBe(marked);
    expect(withQuoteKeyRemark(marked, null).items[0]).toMatchObject({
      verdict: 'flags',
      remarks: [other],
    });
    expect(withQuoteKeyRemark(data, null)).toBe(data);
  });

  it('draftBlocks: a target is dropped only when every item of it is discarded or none', () => {
    const merged = { mainIdea: 'Idea.', characters: [ANNA], themes: [] };
    const data = {
      ...runData([
        item('characters', { outcome: 'discarded' }),
        item('characters', { outcome: 'accepted' }),
        item('mainIdea', { outcome: 'none' }),
      ]),
      merged,
    };
    expect(draftBlocks(data)).toEqual({ characters: [ANNA], themes: [] });
    expect(data.merged).toBe(merged);
    expect(draftBlocks({ ...data, items: [] })).toEqual(merged);
  });

  // Решение арбитра `F09 | F09-12 круг 3` C1: пункт связей тем своего текста не пишет - единицу записи
  // на странице решают пункты текста, у цитат и у героев одинаково.
  it('draftBlocks: a live theme links item does not keep a discarded block on the page', () => {
    const quote = { text: 'Line 2.', chapter: 2, interpretation: 'Why.' };
    const merged = { mainIdea: 'Idea.', characters: [ANNA], keyQuotes: [quote] };
    const data = {
      ...runData([
        item('characters', { outcome: 'discarded' }),
        item('keyQuotes', { outcome: 'discarded' }),
        item('characters', { step: 3, outcome: 'written', links: true }),
        item('keyQuotes', { step: 3, outcome: 'written', links: true }),
      ]),
      merged,
    };
    expect(draftBlocks(data)).toEqual({ mainIdea: 'Idea.' });
  });

  it('Discard of key quotes with a live theme links item flags the main idea; the page has no quotes', async () => {
    const quote = { text: 'Line 2.', chapter: 2, interpretation: 'Dorian Gray quotes at work.' };
    const data = {
      ...runData([
        item('keyQuotes', { outcome: 'proposed' }),
        item('keyQuotes', { step: 3, outcome: 'written', links: true }),
        item('mainIdea', { step: 3, outcome: 'written', review: ANSWERED }),
      ]),
      merged: { mainIdea: 'Beauty corrupts.', keyQuotes: [quote] },
    };
    const h = harness(data, EMPTY_BOOK_ANALYSIS);
    h.usage.draftCoverage.mockResolvedValue({
      primaryUsed: 0,
      primaryTotal: 1,
      keywords: [{ id: 'k1', phrase: 'dorian gray quotes', primary: true, found: false, exact: 0 }],
      warnings: [{ kind: 'primary_missing', phrase: 'dorian gray quotes' }],
    });
    await h.fields.discardItem(ROW, 0);
    // Сверке ушла страница без отклонённых цитат.
    expect(h.usage.draftCoverage).toHaveBeenCalledTimes(1);
    expect(h.usage.draftCoverage).toHaveBeenCalledWith(
      'v1',
      'en',
      'analysis',
      [analysisPage({ mainIdea: 'Beauty corrupts.' })],
      { db: h.tx },
    );
    expect(h.run().items[2].remarks.map((r) => r.code)).toEqual(['QUOTE_KEY_MISSING']);
  });

  // Решение арбитра `F09 | F09-12 круг 1` Q2, вторая ветка: пункта цитат нет, цитаты на странице есть.
  it('quote key expected by the quotes on the page alone: the flag is set without a key quotes item', async () => {
    const quote = { text: 'Line 2.', chapter: 2, interpretation: 'Why.' };
    const h = harness(
      {
        ...runData([item('mainIdea', { step: 3, outcome: 'written', review: ANSWERED })]),
        merged: { mainIdea: 'Idea.', keyQuotes: [quote] },
      },
      EMPTY_BOOK_ANALYSIS,
    );
    h.usage.draftCoverage.mockResolvedValue({
      primaryUsed: 0,
      primaryTotal: 1,
      keywords: [{ id: 'k1', phrase: 'dorian gray quotes', primary: true, found: false, exact: 0 }],
      warnings: [{ kind: 'primary_missing', phrase: 'dorian gray quotes' }],
    });
    await h.fields.noteSeo(ROW, analysisReadyGate);
    expect(h.run().items[0].remarks.map((r) => r.code)).toEqual(['QUOTE_KEY_MISSING']);
  });

  // Решение арбитра `F09 | F09-12 круг 4` (b): пункт «не записан» (`none`, сбой импорта) - не текст хода,
  // страница берёт сохранённые цитаты и флага нет; отклонённый редактором - свой блок, страница пустая.
  it('a key quotes item that is not written (none) keeps the stored quotes; a discarded one does not', async () => {
    const quote = { text: 'Line 2.', chapter: 2, interpretation: 'Dorian Gray quotes at work.' };
    const stored = { ...EMPTY_BOOK_ANALYSIS, keyQuotes: [quote] };
    const failed = runData([
      item('keyQuotes', { outcome: 'none', verdict: 'failed', failedReason: 'IMPORT_INVALID' }),
      item('mainIdea', { step: 3, outcome: 'written', review: ANSWERED }),
    ]);
    expect(pageKeyBlocks(failed, stored).keyQuotes).toEqual([quote]);
    const discarded = runData([
      item('keyQuotes', { outcome: 'discarded' }),
      item('mainIdea', { step: 3, outcome: 'written', review: ANSWERED }),
    ]);
    expect(pageKeyBlocks(discarded, stored).keyQuotes).toEqual([]);
    const missing: SeoCoverage = {
      primaryUsed: 0,
      primaryTotal: 1,
      keywords: [{ id: 'k1', phrase: 'dorian gray quotes', primary: true, found: false, exact: 0 }],
      warnings: [{ kind: 'primary_missing', phrase: 'dorian gray quotes' }],
    };
    const none = harness({ ...failed, merged: { mainIdea: 'Idea.' } }, stored);
    none.usage.draftCoverage.mockResolvedValue(missing);
    await none.fields.noteSeo(ROW, analysisReadyGate);
    expect(none.run().items[1].remarks).toEqual([]);
    const gone = harness({ ...discarded, merged: { mainIdea: 'Idea.' } }, stored);
    gone.usage.draftCoverage.mockResolvedValue(missing);
    await gone.fields.noteSeo(ROW, analysisReadyGate);
    expect(gone.run().items[1].remarks.map((r) => r.code)).toEqual(['QUOTE_KEY_MISSING']);
  });

  // Решение арбитра `F09 | F09-12 круг 3` C2: ждущий итог перегенерации флага не получает, а блок до
  // него (`regen.previous`) - получает: отмена или сбой вернут его со свежим флагом без новой сверки.
  it('a waiting regen of the main idea: the flag goes to the block before it; a cancel brings it back flagged', () => {
    const remark = codeRemark('QUOTE_KEY_MISSING', 'mainIdea', 'lost');
    const previous = item('mainIdea', { step: 3, outcome: 'written', review: ANSWERED });
    const waiting = item('mainIdea', {
      step: 3,
      outcome: 'waiting',
      review: ANSWERED,
      pendingDropped: [],
      regen: { operationId: 'op9', remark: null, pending: null, previous },
    });
    const data = runData([waiting]);
    const marked = withQuoteKeyRemark(data, remark);
    expect(marked.items[0].remarks).toEqual([]);
    expect(marked.items[0].regen?.previous?.remarks).toEqual([remark]);
    expect(marked.items[0].regen?.previous?.verdict).toBe('flags');
    expect(withQuoteKeyRemark(marked, remark)).toBe(marked);
    const cancelled = withoutRegen(marked, 0, null);
    expect(cancelled.items[0]).toMatchObject({
      outcome: 'written',
      verdict: 'flags',
      remarks: [remark],
    });
    // Ключ вернулся - снято и с блока до итога.
    const cleared = withQuoteKeyRemark(marked, null);
    expect(cleared.items[0].regen?.previous).toMatchObject({ verdict: 'ok', remarks: [] });
  });

  it('a failed coverage in the run transaction does not undo the accepted block', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, characters: EDITED };
    const h = harness(runData([proposal(stored)]), stored);
    h.usage.draftCoverage.mockRejectedValue(new Error('current transaction is aborted'));
    await expect(h.fields.accept(ROW, 0)).resolves.toBeUndefined();
    expect(h.db.stored.characters).toEqual([ANNA, BORIS]);
    expect(h.run().items[0].outcome).toBe('accepted');
    expect(h.usage.refreshQuietly).toHaveBeenCalledTimes(1);
    // Сбой ловит общая обёртка вокруг всей транзакции хода (первый вызов), второй - пересчёт ядра.
    expect(h.usage.quietly).toHaveBeenCalledTimes(2);
    expect(h.usage.quietly).toHaveBeenNthCalledWith(1, 'analysis run d1', expect.any(Function));
    expect(h.usage.warn).toHaveBeenCalledTimes(1);
    expect(h.usage.warn).toHaveBeenCalledWith(
      'SEO usage of analysis run d1 not updated: Error: current transaction is aborted',
    );
  });
});

describe('LEGACY-514: the run does not close its own proposal (T219)', () => {
  const SRC = (n: number) => ({ title: `Source ${n}`, url: `https://s.example/${n}` });

  it('Accept of a step 5 block with new sources while the run does not own them: the sources proposal is not 409', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, context: 'Old.', sources: [SRC(0)] };
    const data = runData([
      item('context', {
        step: 5,
        hash: blockPrint('Old.'),
        value: 'New.',
        pendingDropped: [],
        pendingSources: [SRC(1)],
      }),
      item('sources', { step: 5, hash: blockPrint([SRC(0)]), value: [SRC(0), SRC(3)] }),
    ]);
    const h = harness(data, stored);
    await h.fields.accept(ROW, 0);
    expect(h.db.stored.sources).toEqual([SRC(0), SRC(1)]);
    expect(h.run().items[1].hash).toBe(blockPrint([SRC(0), SRC(1)]));
    expect(h.run().written.sources).toBeUndefined();
    await h.fields.accept(ROW, 1);
    expect(h.run().items[1].outcome).toBe('accepted');
    // Импорт заменяет блок целиком: источник, дописанный самим ходом, не стёрт (code-review, круг 1).
    expect(h.db.stored.sources).toEqual([SRC(0), SRC(3), SRC(1)]);
  });

  it('a sources proposal waiting under a regeneration: the previous proposal moves to the written block with the added source', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, context: 'Old.', sources: [SRC(0)] };
    const previous = item('sources', {
      step: 5,
      hash: blockPrint([SRC(0)]),
      value: [SRC(0), SRC(3)],
    });
    const data = runData([
      item('context', {
        step: 5,
        hash: blockPrint('Old.'),
        value: 'New.',
        pendingDropped: [],
        pendingSources: [SRC(1)],
      }),
      item('sources', {
        step: 5,
        outcome: 'waiting',
        value: [SRC(0), SRC(4)],
        regen: { operationId: 'op2', remark: null, pending: null, previous },
      }),
    ]);
    const h = harness(data, stored);
    await h.fields.accept(ROW, 0);
    expect(h.run().items[1].regen?.previous).toMatchObject({
      hash: blockPrint([SRC(0), SRC(1)]),
      value: [SRC(0), SRC(3), SRC(1)],
    });
  });

  it('the editor changed the sources himself: their proposal stays stale and Accept answers 409', async () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, context: 'Old.', sources: [SRC(0)] };
    const data = runData([
      item('context', {
        step: 5,
        hash: blockPrint('Old.'),
        value: 'New.',
        pendingDropped: [],
        pendingSources: [SRC(1)],
      }),
      item('sources', { step: 5, hash: blockPrint([SRC(7)]), value: [SRC(7), SRC(3)] }),
    ]);
    const h = harness(data, stored);
    await h.fields.accept(ROW, 0);
    expect(h.db.stored.sources).toEqual([SRC(0), SRC(1)]);
    expect(h.run().items[1]).toMatchObject({ hash: blockPrint([SRC(7)]), value: [SRC(7), SRC(3)] });
    expect((await h.codeOf(h.fields.accept(ROW, 1))).code).toBe('ANALYSIS_BLOCK_CHANGED');
  });

  it('a stale themes proposal (its print is not the stored themes) does not take links off the site on Accept of characters', async () => {
    const site = {
      ...EMPTY_BOOK_ANALYSIS,
      themes: [theme('guilt'), theme('home')],
      characters: [{ ...ANNA, description: 'live', themeKeys: ['guilt', 'home'] }],
    } as StoredBookAnalysis;
    const text = item('characters', { hash: blockPrint(site.characters), value: [ANNA] });
    const stale = item('themes', {
      step: 3,
      hash: blockPrint([theme('other')]),
      value: [theme('home'), theme('loss')],
    });
    const h = harness(runData([text, stale], { characters: {}, keyQuotes: {} }), site);
    h.db.published = true;
    await h.fields.accept(ROW, 0, {
      expectedPrint: proposalPrint(h.run().items[0]),
      readerId: 'u1',
    });
    expect(h.db.stored.characters).toEqual([{ ...ANNA, themeKeys: ['guilt', 'home'] }]);
  });
});

describe('LEGACY-514: «Accept all» after the links of the run were filtered (T237)', () => {
  /**
   * Ход с настоящими полями; `get` не предмет проверки. Запись, как `saveGuarded`, отказывает 400
   * на висячей ссылке слитого анализа (`validateMerged`): иначе тема, убранная при живой связи
   * героя, записалась бы.
   */
  function pass(h: ReturnType<typeof harness>) {
    refsChecked(h);
    const service = new AnalysisWriteService(
      h.tx as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      h.fields,
      {} as never,
    );
    jest.spyOn(service, 'get').mockResolvedValue({} as never);
    return service;
  }

  function refsChecked(h: ReturnType<typeof harness>) {
    const save = h.saveGuarded.getMockImplementation()!;
    h.saveGuarded.mockImplementation((id, dto, guard) => {
      const { language: _language, ...blocks } = dto;
      void _language;
      const errors = checkAnalysisRefs({
        ...h.db.stored,
        ...(blocks as Partial<StoredBookAnalysis>),
      });
      if (errors.length > 0) {
        return Promise.reject(
          new BadRequestException(errors.map((e) => `${e.path}: ${e.message}`)),
        );
      }
      return save(id, dto, guard);
    });
  }

  it('themes regenerated without «gone», the run owns the heroes: one pass writes both, the heroes lose «gone» with the themes', async () => {
    const stored = {
      ...EMPTY_BOOK_ANALYSIS,
      themes: [theme('gone'), theme('loss')],
      characters: [{ ...ANNA, themeKeys: ['gone', 'loss'] }],
    } as StoredBookAnalysis;
    const themes = item('themes', {
      step: 3,
      hash: blockPrint(stored.themes),
      value: [theme('loss'), theme('home')],
      pendingDropped: [],
      pendingLinks: { characters: { anna: ['home'] }, keyQuotes: {} },
    });
    const heroes = item('characters', {
      hash: blockPrint(stored.characters),
      value: [{ ...ANNA, description: 'new' }],
    });
    const data = runData(
      [themes, heroes],
      { characters: { anna: ['loss'] }, keyQuotes: {} },
      { themes: true, characters: true },
      { themes: blockPrint(stored.themes), characters: blockPrint(stored.characters) },
    );
    const h = harness(data, stored);
    const answer = await pass(h).acceptAll('d1');
    expect(answer.skipped).toEqual([]);
    // Свои герои теряют `gone` той же записью тем (решение арбитра `T237`, Границы п.4).
    expect(h.run().items.map((i) => [i.target, i.links, i.outcome])).toEqual([
      ['themes', false, 'accepted'],
      ['characters', false, 'accepted'],
    ]);
    expect(h.db.stored.themes?.map((t) => t.key)).toEqual(['loss', 'home']);
    expect(h.db.stored.characters?.[0].themeKeys).toEqual(['loss', 'home']);
    // Темы и свои герои - одной записью, без окна между ними (/qa T237, books-tests).
    const both = h.written.filter((dto) => 'themes' in dto && 'characters' in dto);
    expect(both).toHaveLength(1);
  });

  it('published version, the heroes on the site hold «gone»: one pass accepts the themes first, they take «gone» off the heroes (T243, C)', async () => {
    const stored = {
      ...EMPTY_BOOK_ANALYSIS,
      themes: [theme('gone'), theme('loss')],
      characters: [{ ...ANNA, themeKeys: ['gone', 'loss'] }],
    } as StoredBookAnalysis;
    const themes = item('themes', {
      step: 3,
      hash: blockPrint(stored.themes),
      value: [theme('loss'), theme('home')],
    });
    const heroes = item('characters', {
      hash: blockPrint(stored.characters),
      value: [{ ...ANNA, description: 'new' }],
    });
    const data = runData([themes, heroes], { characters: { anna: ['loss'] }, keyQuotes: {} });
    const h = harness(data, stored);
    h.db.published = true;
    const items = h.run().items.map((shown, index) => ({ index, print: proposalPrint(shown) }));
    const accept = jest.spyOn(h.fields, 'accept');
    const answer = await pass(h).acceptAll('d1', { items, readerId: 'u1' });
    expect(answer.skipped).toEqual([]);
    // Темы приняты первой попыткой: «gone» с героев сайта сняла их запись (решение `T243 | LEGACY-514`, C).
    expect(accept.mock.calls.map(([, index]) => index)).toEqual([0, 1]);
    expect(h.run().items.map((i) => i.outcome)).toEqual(['accepted', 'accepted']);
    expect(h.db.stored.themes?.map((t) => t.key)).toEqual(['loss', 'home']);
    expect(h.db.stored.characters?.[0].themeKeys).toEqual(['loss']);
  });

  // Решение арбитра `T237 | LEGACY-514`, A1: ключ темы, которую убирает ждущее предложение тем, не
  // пишется из значения героев и цитат.
  const site = {
    ...EMPTY_BOOK_ANALYSIS,
    themes: [theme('gone'), theme('loss')],
    characters: [{ ...ANNA, themeKeys: ['loss'] }],
  } as StoredBookAnalysis;
  const newThemes = (patch: Partial<AnalysisItem> = {}) =>
    item('themes', {
      step: 3,
      hash: blockPrint(site.themes),
      value: [theme('loss'), theme('home')],
      ...patch,
    });

  it('A1: Accept of heroes whose value carries the key of a theme the themes proposal removes writes them without it; the themes are accepted next', async () => {
    const heroes = item('characters', {
      hash: blockPrint(site.characters),
      value: [{ ...ANNA, description: 'new', themeKeys: ['gone', 'loss'] }],
    });
    const h = harness(runData([newThemes(), heroes], { characters: {}, keyQuotes: {} }), site);
    refsChecked(h);
    await h.fields.accept(ROW, 1);
    expect(h.db.stored.characters?.[0].themeKeys).toEqual(['loss']);
    await h.fields.accept(ROW, 0);
    expect(h.db.stored.themes?.map((t) => t.key)).toEqual(['loss', 'home']);
  });

  it('A1: a stale themes proposal removes nothing - the key stays', async () => {
    const heroes = item('characters', {
      hash: blockPrint(site.characters),
      value: [{ ...ANNA, description: 'new', themeKeys: ['gone', 'loss'] }],
    });
    const stale = newThemes({ hash: blockPrint([theme('other')]) });
    const h = harness(runData([stale, heroes], { characters: {}, keyQuotes: {} }), site);
    await h.fields.accept(ROW, 1);
    expect(h.db.stored.characters?.[0].themeKeys).toEqual(['gone', 'loss']);
  });

  it('A1: a regenerated heroes block does not take the key of a theme the themes proposal removes (planStep, only)', () => {
    const heroes = item('characters', {
      outcome: 'waiting',
      value: [{ ...ANNA, description: 'new', themeKeys: ['gone'] }],
    });
    const data = runData([newThemes(), heroes], {
      characters: { anna: ['gone', 'loss'] },
      keyQuotes: {},
    });
    const plan = planStep(data, 1, { stored: site, published: false }, 'en', null, 1);
    expect((plan.values.get(1) as Array<{ themeKeys: string[] }>)[0].themeKeys).toEqual(['loss']);
  });

  // /qa T237, круг 1: порядок, итог перегенерации, цитаты.
  it('A1: themes accepted first, then heroes whose value carries the removed key: the heroes are written without it', async () => {
    const heroes = item('characters', {
      hash: blockPrint(site.characters),
      value: [{ ...ANNA, description: 'new', themeKeys: ['gone', 'loss'] }],
    });
    const h = harness(runData([newThemes(), heroes], { characters: {}, keyQuotes: {} }), site);
    refsChecked(h);
    await h.fields.accept(ROW, 0);
    await h.fields.accept(ROW, 1);
    expect(h.db.stored.themes?.map((t) => t.key)).toEqual(['loss', 'home']);
    expect(h.db.stored.characters?.[0].themeKeys).toEqual(['loss']);
  });

  it('a waiting themes result (not yet a proposal) removes nothing from a regenerated heroes block', () => {
    const heroes = item('characters', {
      outcome: 'waiting',
      value: [{ ...ANNA, description: 'new', themeKeys: ['gone'] }],
    });
    const data = runData([newThemes({ outcome: 'waiting', hash: null }), heroes], {
      characters: {},
      keyQuotes: {},
    });
    const plan = planStep(data, 1, { stored: site, published: false }, 'en', null, 1);
    expect((plan.values.get(1) as Array<{ themeKeys: string[] }>)[0].themeKeys).toEqual(['gone']);
  });

  it('A1: a regenerated heroes block drops a key of a theme that is not in the analysis (planStep, only)', () => {
    const heroes = item('characters', {
      outcome: 'waiting',
      value: [{ ...ANNA, description: 'new', themeKeys: ['ghost', 'loss'] }],
    });
    const data = runData([heroes], { characters: {}, keyQuotes: {} });
    const plan = planStep(data, 1, { stored: site, published: false }, 'en', null, 0);
    expect((plan.values.get(0) as Array<{ themeKeys: string[] }>)[0].themeKeys).toEqual(['loss']);
  });

  it('A1 without run links (null): the dropped key still leaves the value (withThemeLinks)', () => {
    const value = withThemeLinks(
      'characters',
      [{ ...ANNA, themeKeys: ['gone', 'loss'] }],
      null,
      new Set(['loss']),
      [],
      new Set(['gone']),
    );
    expect(value).toEqual([{ ...ANNA, themeKeys: ['loss'] }]);
  });

  it('A1 for quotations: Accept of quotations whose value carries the removed key writes them without it', async () => {
    const quotes = item('keyQuotes', {
      hash: blockPrint(site.keyQuotes),
      value: [{ ...QUOTE, themeKeys: ['gone', 'loss'] }],
    });
    const h = harness(runData([newThemes(), quotes], { characters: {}, keyQuotes: {} }), site);
    await h.fields.accept(ROW, 1);
    expect(h.db.stored.keyQuotes?.[0].themeKeys).toEqual(['loss']);
  });

  // /qa T237, итоговый круг: ход без связей, цитаты, висячий ключ через Accept, условия отбора.
  it('a run without theme links (null) that owns the heroes: Accept of the themes drops the removed key from them in the same write', async () => {
    const stored = {
      ...EMPTY_BOOK_ANALYSIS,
      themes: [theme('gone'), theme('loss')],
      characters: [{ ...ANNA, themeKeys: ['gone', 'loss'] }],
    } as StoredBookAnalysis;
    const themes = item('themes', {
      step: 3,
      hash: blockPrint(stored.themes),
      value: [theme('loss'), theme('home')],
    });
    const heroes = item('characters', {
      hash: blockPrint(stored.characters),
      value: [{ ...ANNA, description: 'new', themeKeys: ['loss'] }],
    });
    const data = runData(
      [themes, heroes],
      null,
      { themes: true, characters: true },
      { themes: blockPrint(stored.themes), characters: blockPrint(stored.characters) },
    );
    const h = harness(data, stored);
    refsChecked(h);
    await h.fields.accept(ROW, 0);
    expect(h.db.stored.themes?.map((t) => t.key)).toEqual(['loss', 'home']);
    expect(h.db.stored.characters?.[0].themeKeys).toEqual(['loss']);
    // Записанные свои герои - запись хода: предложение героев сверяется с записанным, не 409.
    expect(h.run().items[1].hash).toBe(blockPrint(h.db.stored.characters));
    expect(h.run().written.characters).toBe(blockPrint(h.db.stored.characters));
  });

  it('published version: Accept of heroes carrying the key of a theme the themes proposal removes writes them without it', async () => {
    const heroes = item('characters', {
      hash: blockPrint(site.characters),
      value: [{ ...ANNA, description: 'new', themeKeys: ['gone', 'loss'] }],
    });
    const h = harness(runData([newThemes(), heroes], { characters: {}, keyQuotes: {} }), site);
    h.db.published = true;
    const items = [{ index: 1, print: proposalPrint(h.run().items[1]) }];
    await pass(h).acceptAll('d1', { items, readerId: 'u1' });
    expect(h.db.stored.characters?.[0].themeKeys).toEqual(['loss']);
    expect(h.run().items[1].outcome).toBe('accepted');
  });

  it('a themes proposal flagged IMPORT_INVALID (a regen renamed a linked theme) does not take the key off the own heroes: 409, nothing written (F07-2b, arbiter T237 P)', async () => {
    const stored = {
      ...EMPTY_BOOK_ANALYSIS,
      themes: [theme('gone'), theme('loss')],
      characters: [{ ...ANNA, themeKeys: ['gone', 'loss'] }],
    } as StoredBookAnalysis;
    const themes = item('themes', {
      step: 3,
      hash: blockPrint(stored.themes),
      value: [theme('loss'), theme('home')],
      verdict: 'flags',
      remarks: [codeRemark('IMPORT_INVALID', 'characters', 'unknown theme key "gone"')],
    });
    const data = runData(
      [themes],
      { characters: {}, keyQuotes: {} },
      { themes: true, characters: true },
      { themes: blockPrint(stored.themes), characters: blockPrint(stored.characters) },
    );
    const h = harness(data, stored);
    refsChecked(h);
    await expect(h.fields.accept(ROW, 0)).rejects.toMatchObject({
      response: { code: 'ANALYSIS_WRITE_REFUSED' },
    });
    expect(h.db.stored).toEqual(stored);
  });

  it('own quotations lose the key of a removed theme with the Accept of the themes', async () => {
    const stored = {
      ...EMPTY_BOOK_ANALYSIS,
      themes: [theme('gone'), theme('loss')],
      keyQuotes: [{ ...QUOTE, themeKeys: ['gone', 'loss'] }],
    } as StoredBookAnalysis;
    const themes = item('themes', {
      step: 3,
      hash: blockPrint(stored.themes),
      value: [theme('loss'), theme('home')],
    });
    const h = harness(
      runData(
        [themes],
        { characters: {}, keyQuotes: {} },
        { themes: true, keyQuotes: true },
        { themes: blockPrint(stored.themes), keyQuotes: blockPrint(stored.keyQuotes) },
      ),
      stored,
    );
    refsChecked(h);
    await h.fields.accept(ROW, 0);
    expect(h.db.stored.keyQuotes?.[0].themeKeys).toEqual(['loss']);
  });

  it('A1 for quotations: a regenerated quotations block drops the removed key and a key of a missing theme (planStep, only)', () => {
    const quotes = item('keyQuotes', {
      outcome: 'waiting',
      value: [{ ...QUOTE, themeKeys: ['gone', 'ghost', 'loss'] }],
    });
    const data = runData([newThemes(), quotes], { characters: {}, keyQuotes: {} });
    const plan = planStep(data, 1, { stored: site, published: false }, 'en', null, 1);
    expect((plan.values.get(1) as Array<{ themeKeys: string[] }>)[0].themeKeys).toEqual(['loss']);
  });

  it('A1: Accept of heroes with a key of a theme missing from the analysis writes them without it (before: 409)', async () => {
    const heroes = item('characters', {
      hash: blockPrint(site.characters),
      value: [{ ...ANNA, description: 'new', themeKeys: ['ghost', 'loss'] }],
    });
    const h = harness(runData([heroes], { characters: {}, keyQuotes: {} }), site);
    refsChecked(h);
    await h.fields.accept(ROW, 0);
    expect(h.db.stored.characters?.[0].themeKeys).toEqual(['loss']);
  });

  it.each([
    ['a links proposal', { links: true }],
    ['a discarded themes proposal', { outcome: 'discarded' as const }],
    ['an accepted themes proposal', { outcome: 'accepted' as const }],
  ])('A1: %s removes nothing - the key of a live theme stays', async (_name, patch) => {
    const heroes = item('characters', {
      hash: blockPrint(site.characters),
      value: [{ ...ANNA, description: 'new', themeKeys: ['gone', 'loss'] }],
    });
    const h = harness(runData([newThemes(patch), heroes], { characters: {}, keyQuotes: {} }), site);
    await h.fields.accept(ROW, 1);
    expect(h.db.stored.characters?.[0].themeKeys).toEqual(['gone', 'loss']);
  });

  // Решение арбитра `T243 | LEGACY-514`, C: «Accept» неустаревшего предложения тем той же записью
  // снимает убираемые им ключи из `themeKeys` героев и цитат, которыми ход не владеет.
  describe('T243: Accept of the themes takes the removed keys off the heroes and quotations the run does not own', () => {
    const held = {
      ...EMPTY_BOOK_ANALYSIS,
      themes: [theme('gone'), theme('loss')],
      characters: [{ ...ANNA, description: 'editor', themeKeys: ['gone', 'loss'] }],
      keyQuotes: [{ ...QUOTE, themeKeys: ['gone'] }],
    } as StoredBookAnalysis;
    const themesOf = (stored: StoredBookAnalysis) =>
      item('themes', {
        step: 3,
        hash: blockPrint(stored.themes),
        value: [theme('loss'), theme('home')],
      });

    it('published version, no proposal of the heroes: the themes are written in one write with the heroes and quotations without «gone», the rest of the blocks untouched', async () => {
      const h = harness(runData([themesOf(held)], { characters: {}, keyQuotes: {} }), held);
      h.db.published = true;
      const items = [{ index: 0, print: proposalPrint(h.run().items[0]) }];
      await pass(h).acceptAll('d1', { items, readerId: 'u1' });
      expect(h.db.stored.themes?.map((t) => t.key)).toEqual(['loss', 'home']);
      expect(h.db.stored.characters).toEqual([
        { ...ANNA, description: 'editor', themeKeys: ['loss'] },
      ]);
      expect(h.db.stored.keyQuotes).toEqual([{ ...QUOTE, themeKeys: [] }]);
      expect(h.written).toHaveLength(1);
      expect(Object.keys(h.written[0]).sort()).toEqual([
        'characters',
        'keyQuotes',
        'language',
        'themes',
      ]);
      expect(h.run().items[0].outcome).toBe('accepted');
    });

    it('heroes edited by the editor (the run owned them, the print moved): Accept of the themes takes «gone» off them, not 409', async () => {
      const data = runData(
        [themesOf(held)],
        { characters: {}, keyQuotes: {} },
        { themes: true, characters: true, keyQuotes: true },
        { themes: blockPrint(held.themes), characters: 'before-the-editor', keyQuotes: 'before' },
      );
      const h = harness(data, held);
      refsChecked(h);
      await h.fields.accept(ROW, 0);
      expect(h.db.stored.characters?.[0]).toEqual({
        ...ANNA,
        description: 'editor',
        themeKeys: ['loss'],
      });
      expect(h.db.stored.keyQuotes).toEqual([{ ...QUOTE, themeKeys: [] }]);
      expect(h.written).toHaveLength(1);
      // Блок не стал своим: правка редактора остаётся чужой.
      expect(h.run().written.characters).toBe('before-the-editor');
    });

    it('heroes accepted before a step-3 themes proposal is decided: its Accept takes the key off them in the same write', async () => {
      const accepted = item('characters', {
        outcome: 'accepted',
        hash: blockPrint(held.characters),
        value: held.characters,
      });
      const h = harness(
        runData([themesOf(held), accepted], {
          characters: { anna: ['gone', 'loss'] },
          keyQuotes: {},
        }),
        held,
      );
      refsChecked(h);
      await h.fields.accept(ROW, 0);
      expect(h.db.stored.characters?.[0].themeKeys).toEqual(['loss']);
      expect(h.written).toHaveLength(1);
    });

    // Решение арбитра `T243 | LEGACY-514`, круг 1 (A): перегенерация тем, убравшая тему, ключ которой
    // держат чужие герои, - по-прежнему флаг `IMPORT_INVALID` и 409 (F07-2b, P), чужие блоки не меняются.
    it('a regenerated themes block that drops a theme foreign heroes hold is flagged IMPORT_INVALID (F07-2b, P - the accepted limit of T243)', () => {
      const regen = item('themes', {
        step: 3,
        outcome: 'waiting',
        value: [theme('loss'), theme('home')],
      });
      const plan = planStep(
        runData([regen], { characters: {}, keyQuotes: {} }),
        3,
        { stored: held, published: false },
        'en',
        null,
        0,
      );
      expect(plan.proposals).toEqual([0]);
      expect(plan.refused.get(0)?.some((error) => error.startsWith('characters'))).toBe(true);
      expect(plan.dto).toBeNull();
    });

    it('a stale themes proposal (the editor changed the themes): 409, the foreign heroes keep their keys', async () => {
      const stale = item('themes', { ...themesOf(held), hash: blockPrint([theme('other')]) });
      const h = harness(runData([stale], { characters: {}, keyQuotes: {} }), held);
      await expect(h.fields.accept(ROW, 0)).rejects.toMatchObject({
        response: { code: 'ANALYSIS_BLOCK_CHANGED' },
      });
      expect(h.db.stored).toEqual(held);
    });

    it('a regenerated themes proposal without the flag (the key reached a foreign hero after the regeneration): its Accept takes nothing off, 409', async () => {
      const regen = item('themes', { ...themesOf(held), pendingDropped: [] });
      const h = harness(runData([regen], { characters: {}, keyQuotes: {} }), held);
      refsChecked(h);
      await expect(h.fields.accept(ROW, 0)).rejects.toMatchObject({
        response: { code: 'ANALYSIS_WRITE_REFUSED' },
      });
      expect(h.db.stored).toEqual(held);
    });

    it('a pending proposal of the quotations on the old print moves to the written block too', async () => {
      const quotes = item('keyQuotes', {
        hash: blockPrint(held.keyQuotes),
        value: [{ ...QUOTE, interpretation: 'new', themeKeys: [] }],
      });
      const h = harness(runData([themesOf(held), quotes], { characters: {}, keyQuotes: {} }), held);
      refsChecked(h);
      await h.fields.accept(ROW, 0);
      expect(h.run().items[1].hash).toBe(blockPrint(h.db.stored.keyQuotes));
      await h.fields.accept(ROW, 1);
      expect(h.db.stored.keyQuotes).toEqual([{ ...QUOTE, interpretation: 'new', themeKeys: [] }]);
    });

    it('a key of a theme that stays is not taken off; nothing to take off - the heroes are not in the write', async () => {
      const kept = { ...held, characters: [{ ...ANNA, themeKeys: ['loss'] }], keyQuotes: [] };
      const h = harness(runData([themesOf(kept)], { characters: {}, keyQuotes: {} }), kept);
      refsChecked(h);
      await h.fields.accept(ROW, 0);
      expect(h.db.stored.characters).toEqual([{ ...ANNA, themeKeys: ['loss'] }]);
      expect('characters' in h.written[0]).toBe(false);
    });

    it('a pending proposal of the heroes on the old print moves to the written block and is accepted after', async () => {
      const heroes = item('characters', {
        hash: blockPrint(held.characters),
        value: [{ ...ANNA, description: 'new', themeKeys: ['loss'] }],
      });
      const h = harness(runData([themesOf(held), heroes], { characters: {}, keyQuotes: {} }), held);
      refsChecked(h);
      await h.fields.accept(ROW, 0);
      expect(h.run().items[1].hash).toBe(blockPrint(h.db.stored.characters));
      await h.fields.accept(ROW, 1);
      expect(h.db.stored.characters?.[0]).toEqual({
        ...ANNA,
        description: 'new',
        themeKeys: ['loss'],
      });
    });

    it('a proposal of the heroes on another print (stale) stays stale', async () => {
      const heroes = item('characters', {
        hash: blockPrint([ANNA]),
        value: [{ ...ANNA, description: 'new' }],
      });
      const h = harness(runData([themesOf(held), heroes], { characters: {}, keyQuotes: {} }), held);
      refsChecked(h);
      await h.fields.accept(ROW, 0);
      expect(h.run().items[1].hash).toBe(blockPrint([ANNA]));
    });

    it('a themes proposal flagged IMPORT_INVALID takes nothing off: 409, nothing written (F07-2b, P)', async () => {
      const flagged = item('themes', {
        ...themesOf(held),
        verdict: 'flags',
        remarks: [codeRemark('IMPORT_INVALID', 'characters', 'unknown theme key "gone"')],
      });
      const h = harness(runData([flagged], { characters: {}, keyQuotes: {} }), held);
      refsChecked(h);
      await expect(h.fields.accept(ROW, 0)).rejects.toMatchObject({
        response: { code: 'ANALYSIS_WRITE_REFUSED' },
      });
      expect(h.db.stored).toEqual(held);
    });
  });
});

// `T259`: «Accept all» героев и цитат одной записью, ложный флаг цитат, снятие причин шага героев.
describe('heroes and quotations that refuse each other (T259)', () => {
  const CARL = { key: 'carl', name: 'Carl', role: 'secondary' as const, description: 'd' };
  const OLD = [{ ...QUOTE, speakerKey: 'boris' }];
  const NEXT = [{ text: 'Carl spoke.', chapter: 2, interpretation: 'i', speakerKey: 'carl' }];
  const stored: StoredBookAnalysis = {
    ...EMPTY_BOOK_ANALYSIS,
    characters: [ANNA, BORIS],
    keyQuotes: OLD,
  };
  const pairData = (quotes: unknown[] = NEXT, quotesHash: string = blockPrint(OLD)) =>
    runData(
      [
        item('characters', { hash: blockPrint(stored.characters), value: [ANNA, CARL] }),
        item('keyQuotes', { hash: quotesHash, value: quotes as AnalysisItem['value'] }),
      ],
      null,
      { characters: true, keyQuotes: false },
      { characters: blockPrint(stored.characters), keyQuotes: blockPrint(OLD) },
    );
  const shown = () => ({ noteSeo: false, pair: () => ({}) });

  it('«Accept» of the characters alone: the quotations of the editor keep the old speaker - 409', async () => {
    const h = harness(pairData(), stored, checkRefs);
    expect((await h.codeOf(h.fields.accept(ROW, 0))).code).toBe('ANALYSIS_WRITE_REFUSED');
    expect(h.db.stored).toEqual(stored);
  });

  it('«Accept all»: the characters and the quotations of the new speaker are one write', async () => {
    const h = harness(pairData(), stored, checkRefs);
    await expect(h.fields.accept(ROW, 0, {}, shown())).resolves.toBe(1);
    expect(h.saveGuarded).toHaveBeenCalledTimes(1);
    expect(h.db.stored.characters).toEqual([ANNA, CARL]);
    expect(h.db.stored.keyQuotes).toEqual(NEXT);
    expect(checkAnalysisRefs(h.db.stored)).toEqual([]);
    expect(h.run().items.map((i) => i.outcome)).toEqual(['accepted', 'accepted']);
  });

  it('the quotations are not shown to the editor: no pair, 409', async () => {
    const h = harness(pairData(), stored, checkRefs);
    const refused = await h.codeOf(
      h.fields.accept(ROW, 0, {}, { noteSeo: false, pair: () => null }),
    );
    expect(refused.code).toBe('ANALYSIS_WRITE_REFUSED');
    expect(h.db.stored).toEqual(stored);
  });

  // `T260`: каждая ветка отбора цитат для пары - не принимаемое предложение пару не образует.
  it.each([
    ['links', { links: true }],
    [
      'regeneration',
      { regen: { operationId: 'op2', remark: null, pending: null, previous: null } },
    ],
    ['discarded', { outcome: 'discarded' as const }],
    ['waiting', { outcome: 'waiting' as const }],
    ['accepted', { outcome: 'accepted' as const }],
  ])('the quotations item is %s: no pair, the characters alone - 409', async (_name, patch) => {
    const data = runData(
      [
        item('characters', { hash: blockPrint(stored.characters), value: [ANNA, CARL] }),
        item('keyQuotes', {
          hash: blockPrint(OLD),
          value: NEXT as AnalysisItem['value'],
          ...patch,
        }),
      ],
      null,
      { characters: true, keyQuotes: false },
      { characters: blockPrint(stored.characters), keyQuotes: blockPrint(OLD) },
    );
    const h = harness(data, stored, checkRefs);
    const refused = await h.codeOf(h.fields.accept(ROW, 0, {}, shown()));
    expect(refused.code).toBe('ANALYSIS_WRITE_REFUSED');
    expect(refused.errors).toEqual([expect.stringContaining('keyQuotes.0.speakerKey')]);
    expect(h.db.stored).toEqual(stored);
  });

  it('the run owns the quotations block and nobody changed it: no pair, the run clears the speaker itself', async () => {
    const data = pairData();
    data.owns.keyQuotes = true;
    data.written.keyQuotes = blockPrint(OLD);
    const h = harness(data, stored, checkRefs);
    await expect(h.fields.accept(ROW, 0, {}, shown())).resolves.toBeUndefined();
    expect(h.db.stored.characters).toEqual([ANNA, CARL]);
    expect(h.db.stored.keyQuotes).toEqual([QUOTE]);
    expect(h.run().items.map((i) => i.outcome)).toEqual(['accepted', 'proposed']);
  });

  it('the run owns the quotations block, but the editor changed it: paired', async () => {
    const data = pairData();
    data.owns.keyQuotes = true;
    data.written.keyQuotes = blockPrint([QUOTE]);
    const h = harness(data, stored, checkRefs);
    await expect(h.fields.accept(ROW, 0, {}, shown())).resolves.toBe(1);
    expect(h.db.stored.keyQuotes).toEqual(NEXT);
    expect(h.run().items.map((i) => i.outcome)).toEqual(['accepted', 'accepted']);
  });

  it('the characters item has links: no pair, 409 by the speaker of the quotations', async () => {
    const data = pairData();
    data.items[0].links = true;
    const h = harness(data, stored, checkRefs);
    const refused = await h.codeOf(h.fields.accept(ROW, 0, {}, shown()));
    expect(refused.code).toBe('ANALYSIS_WRITE_REFUSED');
    expect(refused.errors).toEqual([expect.stringContaining('keyQuotes.0.speakerKey')]);
    expect(h.db.stored).toEqual(stored);
    expect(h.run().items.map((i) => i.outcome)).toEqual(['proposed', 'proposed']);
  });

  it('no stored quotation loses its speaker: nothing to pair, the quotations stay proposed', async () => {
    const kept = { ...stored, keyQuotes: [{ ...QUOTE, speakerKey: 'anna' }] };
    const data = runData(
      [
        item('characters', { hash: blockPrint(kept.characters), value: [ANNA, CARL] }),
        item('keyQuotes', {
          hash: blockPrint(kept.keyQuotes),
          value: NEXT as AnalysisItem['value'],
        }),
      ],
      null,
      { characters: true, keyQuotes: false },
      { characters: blockPrint(kept.characters), keyQuotes: blockPrint(kept.keyQuotes) },
    );
    const h = harness(data, kept, checkRefs);
    await expect(h.fields.accept(ROW, 0, {}, shown())).resolves.toBeUndefined();
    expect(h.db.stored.keyQuotes).toEqual(kept.keyQuotes);
    expect(h.run().items.map((i) => i.outcome)).toEqual(['accepted', 'proposed']);
  });

  it('a speaker of the quotations is not among the new characters: no pair, 409', async () => {
    const ghost = [{ ...NEXT[0], speakerKey: 'ghost' }];
    const h = harness(pairData(ghost), stored, checkRefs);
    const refused = await h.codeOf(h.fields.accept(ROW, 0, {}, shown()));
    expect(refused.code).toBe('ANALYSIS_WRITE_REFUSED');
    expect(h.db.stored).toEqual(stored);
  });

  it('the quotations proposal is stale (the block changed after it): no pair, 409', async () => {
    const h = harness(pairData(NEXT, blockPrint([QUOTE])), stored, checkRefs);
    const refused = await h.codeOf(h.fields.accept(ROW, 0, {}, shown()));
    expect(refused.code).toBe('ANALYSIS_WRITE_REFUSED');
    expect(h.db.stored).toEqual(stored);
  });

  it('a published version: no pair, the characters alone - 409, nothing is written', async () => {
    const h = harness(pairData(), stored, checkRefs);
    h.db.published = true;
    const confirm = { expectedPrint: proposalPrint(h.run().items[0]), readerId: 'editor' };
    const refused = await h.codeOf(
      h.fields.accept(ROW, 0, confirm, { noteSeo: false, pair: () => ({ readerId: 'editor' }) }),
    );
    expect(refused.code).toBe('ANALYSIS_WRITE_REFUSED');
    expect(h.db.stored).toEqual(stored);
  });

  // `T260` (из `T259`): флаг публикации под замком - версию опубликовали между чтением и замком.
  it('the version is published between the read and the lock: the pair is dropped, nothing is written', async () => {
    const h = harness(pairData(), stored, (db, call, dto) => {
      if (call === 1) db.published = true;
      checkRefs(db, call, dto);
    });
    const confirm = { expectedPrint: proposalPrint(h.run().items[0]), readerId: 'editor' };
    const refused = await h.codeOf(
      h.fields.accept(ROW, 0, confirm, { noteSeo: false, pair: () => ({ readerId: 'editor' }) }),
    );
    expect(refused.code).toBe('ANALYSIS_WRITE_REFUSED');
    expect(h.db.stored).toEqual(stored);
  });

  it('the print of the quotations the editor saw differs: the characters go alone - 409 by the references, not "changed"', async () => {
    const h = harness(pairData(), stored, checkRefs);
    const refused = await h.codeOf(
      h.fields.accept(ROW, 0, {}, { noteSeo: false, pair: () => ({ expectedPrint: 'other' }) }),
    );
    expect(refused.code).toBe('ANALYSIS_WRITE_REFUSED');
    expect(h.db.stored).toEqual(stored);
  });

  it('the print of the quotations matches: paired; they change between the read and the lock: replanned without the pair', async () => {
    const print = proposalPrint(harness(pairData(), stored).run().items[1]);
    const ok = harness(pairData(), stored, checkRefs);
    await expect(
      ok.fields.accept(ROW, 0, {}, { noteSeo: false, pair: () => ({ expectedPrint: print }) }),
    ).resolves.toBe(1);

    const h = harness(pairData(), stored, (db, call, dto) => {
      checkRefs(db, call, dto);
      if (call !== 1) return;
      const data = readAnalysisData(db.row.data);
      db.row.data = JSON.parse(
        JSON.stringify(
          analysisDataJson(
            withItem(data, 1, {
              pendingSources: [{ url: 'https://x.test/a', title: 'a' }] as never,
            }),
          ),
        ),
      ) as unknown;
    });
    const refused = await h.codeOf(
      h.fields.accept(ROW, 0, {}, { noteSeo: false, pair: () => ({ expectedPrint: print }) }),
    );
    expect(refused.code).toBe('ANALYSIS_WRITE_REFUSED');
    expect(h.db.stored).toEqual(stored);
  });

  it('the editor changed the quotations between the read and the lock: the pair is dropped, the characters are accepted alone, the quotations of the editor stay', async () => {
    const edited = [{ ...QUOTE, interpretation: 'e' }];
    const h = harness(pairData(), stored, (db, call) => {
      if (call === 1) db.stored = { ...db.stored, keyQuotes: edited };
    });
    await expect(h.fields.accept(ROW, 0, {}, shown())).resolves.toBeUndefined();
    expect(h.db.stored.keyQuotes).toEqual(edited);
    expect(h.db.stored.characters).toEqual([ANNA, CARL]);
    expect(h.run().items.map((i) => i.outcome)).toEqual(['accepted', 'proposed']);
  });

  // (л): одно определение ждущих героев - устаревшее предложение говорящего держит (409 обратим).
  it('a stale proposal of the characters still holds the speaker of the quotations', async () => {
    const saved = [ANNA];
    const value = [{ ...QUOTE, speakerKey: 'boris' }];
    const data = runData(
      [
        item('characters', { hash: blockPrint([BORIS]), value: [ANNA, BORIS] }),
        item('keyQuotes', { hash: blockPrint(null), value }),
      ],
      null,
    );
    const h = harness(data, { ...EMPTY_BOOK_ANALYSIS, characters: saved }, checkRefs);
    expect((await h.codeOf(h.fields.accept(ROW, 1))).code).toBe('ANALYSIS_WRITE_REFUSED');
    expect(h.db.stored.keyQuotes).toBeNull();
  });

  describe('the flag of the quotations whose speaker waits for the editor (в)', () => {
    const state = { stored: { ...EMPTY_BOOK_ANALYSIS, characters: [ANNA] }, published: false };
    const SPEAKER = 'keyQuotes.0.speakerKey: unknown character key "boris"';
    const refusal = (...errors: string[]) => ({ blocks: new Set(['keyQuotes']), errors });
    const flagged = (items: AnalysisItem[], errors: string[]) => {
      const data = runData(
        [
          ...items,
          item('keyQuotes', {
            outcome: 'waiting',
            value: [{ ...QUOTE, speakerKey: 'boris' }] as AnalysisItem['value'],
          }),
        ],
        null,
        { keyQuotes: true },
        { keyQuotes: blockPrint(null) },
      );
      const plan = planStep(data, 2, state, 'en', refusal(...errors));
      return plan.refused.get(data.items.length - 1);
    };
    const heroes = (patch: Partial<AnalysisItem> = {}) =>
      item('characters', { hash: blockPrint([ANNA]), value: [ANNA, BORIS], ...patch });

    it('one fresh proposal of the characters holds the speaker: no flag', () => {
      expect(flagged([heroes()], [SPEAKER])).toBeUndefined();
    });

    it('the other errors of the block stay when the speaker is held', () => {
      expect(flagged([heroes()], [SPEAKER, 'keyQuotes.1.text: bad'])).toEqual([
        'keyQuotes.1.text: bad',
      ]);
    });

    it.each([
      ['waiting', [heroes({ outcome: 'waiting' })]],
      [
        'regenerating',
        [heroes({ regen: { operationId: 'op2', remark: null, pending: null, previous: null } })],
      ],
    ])(
      'a proposal of the characters that is %s cannot be accepted: it holds nobody - the flag stays',
      (_name, items) => {
        expect(flagged(items, [SPEAKER])).toEqual([SPEAKER]);
      },
    );

    it('a speaker is read from the quotation by the path of the error, not from the message', () => {
      expect(flagged([heroes()], ['keyQuotes.0.speakerKey: any wording at all'])).toBeUndefined();
    });

    it.each([
      ['stale', [heroes({ hash: blockPrint([BORIS]) })]],
      [
        'with an import flag',
        [heroes({ remarks: [codeRemark('IMPORT_INVALID', 'characters.0', 'x')] })],
      ],
      ['two proposals', [heroes(), heroes()]],
      ['not holding the speaker', [heroes({ value: [ANNA] })]],
      ['no proposal', []],
    ])('%s: the flag stays', (_name, items) => {
      expect(flagged(items, [SPEAKER])).toEqual([SPEAKER]);
    });
  });

  // (г): перегенерация героев несёт только ссылки героев и говорящих, не чужие ошибки отказа.
  it('a regenerated characters proposal takes only the hero and speaker errors of the refusal', () => {
    const regen = { operationId: 'op2', remark: null, pending: null, previous: null };
    const data = runData(
      [item('characters', { outcome: 'waiting', value: [ANNA], regen })],
      null,
      { characters: true },
      { characters: blockPrint([ANNA, BORIS]) },
    );
    const speaker = 'keyQuotes.0.speakerKey: unknown character key "boris"';
    const plan = planStep(
      data,
      1,
      { stored: { ...EMPTY_BOOK_ANALYSIS, characters: [ANNA, BORIS] }, published: false },
      'en',
      { blocks: new Set(['characters']), errors: ['facts.narrator: too long', speaker] },
      0,
    );
    expect(plan.refused.get(0)).toEqual([speaker]);
  });

  it('a regenerated quotations proposal keeps the errors of its own block', () => {
    const regen = { operationId: 'op2', remark: null, pending: null, previous: null };
    const data = runData(
      [item('keyQuotes', { outcome: 'waiting', value: NEXT as AnalysisItem['value'], regen })],
      null,
      { keyQuotes: true },
      { keyQuotes: blockPrint(OLD) },
    );
    const plan = planStep(
      data,
      2,
      { stored, published: false },
      'en',
      { blocks: new Set(['keyQuotes']), errors: ['keyQuotes.0.text: too long'] },
      0,
    );
    expect(plan.refused.get(0)).toEqual(['keyQuotes.0.text: too long']);
  });

  // (п) шага 1: итог цитат со своими причинами заменил нумерацию - прежние причины записи героев сняты.
  describe('reasons of the characters step about speakers after the quotations are taken', () => {
    const fix = (path: string) => ({ code: 'IMPORT_INVALID' as const, path, note: 'n' });
    const step = (n: 1 | 2, dropped: ReturnType<typeof fix>[]) => ({
      step: n,
      verdict: 'ok' as const,
      remarks: [],
      attempt: 1 as const,
      outcome: 'done' as const,
      failedReason: null,
      authorModel: 'a',
      review: { kind: 'answered' as const, model: 'r' },
      source: 'text' as const,
      dropped,
    });
    const accept = async (pendingSpeakers: ReturnType<typeof fix>[] | null) => {
      const keyQuotes = [QUOTE];
      const data = {
        ...runData(
          [item('keyQuotes', { hash: blockPrint(keyQuotes), value: [{ ...QUOTE, text: 'N' }] })],
          null,
        ),
        steps: [step(1, [fix('keyQuotes.4.speakerKey'), fix('characters.0.name')]), step(2, [])],
      };
      data.items[0] = { ...data.items[0], pendingSpeakers };
      const h = harness(data, { ...EMPTY_BOOK_ANALYSIS, keyQuotes });
      await h.fields.accept(ROW, 0);
      return h.run().steps[0].dropped.map((f) => f.path);
    };

    it('the result carries its own reasons: the old speaker reasons of step 1 go, other reasons stay', async () => {
      expect(await accept([fix('keyQuotes.0.speakerKey')])).toEqual(['characters.0.name']);
    });

    it('the result without its own reasons (a record before T258): nothing is taken away', async () => {
      expect(await accept(null)).toEqual(['keyQuotes.4.speakerKey', 'characters.0.name']);
    });
  });
});
