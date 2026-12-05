import type { Prisma } from '@prisma/client';
import { FAQ_ITEMS_MAX } from '../../shared/constants/faq';
import { type FaqDraftInput, writeLlmDrafts } from './book-faq.write';

type Row = {
  id: string;
  bookVersionId: string;
  position: number;
  status: 'draft' | 'read';
  origin: 'llm' | 'editor';
  question?: string;
  keywordIds?: string[];
};
type Keyword = { id: string; target: string; bookVersionId: string };
type Where = {
  bookVersionId?: string;
  origin?: string;
  status?: string;
};

const V1 = 'v1';
const V2 = 'v2';
const row = (id: string, position: number, over: Partial<Row> = {}): Row => ({
  id,
  bookVersionId: V1,
  position,
  status: 'read',
  origin: 'editor',
  ...over,
});
const pair = (question: string, keywordIds: string[]): FaqDraftInput => ({
  question,
  answer: `${question} answer`,
  isSpoiler: false,
  keywordIds,
});

/**
 * Запись хода `faq_write` (`F09-7a`, решение `F09 | F09-7a` Q9, Q10). База — память, которая
 * исполняет `where` как есть: запрос без `bookVersionId` задел бы пары и ключи соседней версии.
 */
function setup(opts: { rows?: Row[]; keywords?: Keyword[] } = {}) {
  let rows = [...(opts.rows ?? [])];
  const keywords = opts.keywords ?? [];
  const matches = (r: Row, w: Where) =>
    (w.bookVersionId === undefined || r.bookVersionId === w.bookVersionId) &&
    (w.origin === undefined || r.origin === w.origin) &&
    (w.status === undefined || r.status === w.status);
  const byOrder = (a: Row, b: Row) => a.position - b.position || a.id.localeCompare(b.id);
  const faqItem = {
    deleteMany: jest.fn((args: { where: Where }) => {
      const before = rows.length;
      rows = rows.filter((r) => !matches(r, args.where));
      return Promise.resolve({ count: before - rows.length });
    }),
    findMany: jest.fn((args: { where: Where; take?: number }) =>
      Promise.resolve(
        rows
          .filter((r) => matches(r, args.where))
          .sort(byOrder)
          .slice(0, args.take)
          .map((r) => ({ id: r.id, position: r.position })),
      ),
    ),
    update: jest.fn((args: { where: { id: string }; data: { position: number } }) => {
      const r = rows.find((x) => x.id === args.where.id);
      if (!r) return Promise.reject(new Error('P2025'));
      r.position = args.data.position;
      return Promise.resolve({});
    }),
    aggregate: jest.fn((args: { where: Where }) => {
      const list = rows.filter((r) => matches(r, args.where));
      const max = list.length === 0 ? null : Math.max(...list.map((r) => r.position));
      return Promise.resolve({ _count: { _all: list.length }, _max: { position: max } });
    }),
    createMany: jest.fn((args: { data: Prisma.FaqItemCreateManyInput[] }) => {
      for (const [i, d] of args.data.entries()) {
        rows.push({
          id: `new${i}`,
          bookVersionId: d.bookVersionId,
          position: d.position,
          status: d.status ?? 'draft',
          origin: d.origin,
          question: d.question,
          keywordIds: [...((d.keywordIds as string[] | undefined) ?? [])],
        });
      }
      return Promise.resolve({ count: args.data.length });
    }),
  };
  const seoKeyword = {
    findMany: jest.fn(
      (args: {
        where: { id: { in: string[] }; target?: string; core?: { bookVersionId: string } };
        take?: number;
      }) =>
        Promise.resolve(
          keywords
            .filter(
              (k) =>
                args.where.id.in.includes(k.id) &&
                (args.where.target === undefined || k.target === args.where.target) &&
                (args.where.core === undefined ||
                  k.bookVersionId === args.where.core.bookVersionId),
            )
            .slice(0, args.take)
            .map((k) => ({ id: k.id })),
        ),
    ),
  };
  const tx = { faqItem, seoKeyword } as unknown as Prisma.TransactionClient;
  const state = () =>
    [...rows]
      .filter((r) => r.bookVersionId === V1)
      .sort(byOrder)
      .map((r) => [r.id, r.position] as [string, number]);
  return { tx, faqItem, seoKeyword, rows: () => rows, state };
}

const K = { id: 'k1', target: 'main_faq', bookVersionId: V1 };
const K2 = { id: 'k2', target: 'main_faq', bookVersionId: V1 };
const OTHER_SECTION = { id: 'kSummary', target: 'summary', bookVersionId: V1 };
const OTHER_VERSION = { id: 'kV2', target: 'main_faq', bookVersionId: V2 };

describe('writeLlmDrafts (F09-7a)', () => {
  it('removes only llm drafts of the version; read and editor pairs and the other version stay', async () => {
    const { tx, faqItem, rows } = setup({
      rows: [
        row('read-llm', 0, { origin: 'llm', status: 'read' }),
        row('draft-llm', 1, { origin: 'llm', status: 'draft' }),
        row('draft-editor', 2, { origin: 'editor', status: 'draft' }),
        row('editor', 3),
        row('v2-draft', 0, { bookVersionId: V2, origin: 'llm', status: 'draft' }),
      ],
      keywords: [K],
    });
    await writeLlmDrafts(tx, V1, []);
    expect(faqItem.deleteMany).toHaveBeenCalledTimes(1);
    expect(faqItem.deleteMany).toHaveBeenCalledWith({
      where: { bookVersionId: V1, origin: 'llm', status: 'draft' },
    });
    expect(
      rows()
        .map((r) => r.id)
        .sort(),
    ).toEqual(['draft-editor', 'editor', 'read-llm', 'v2-draft']);
    expect(faqItem.createMany).toHaveBeenCalledTimes(0);
  });

  it('positions are dense: the kept pairs 0..n-1, the new ones after them', async () => {
    const { tx, faqItem, state } = setup({
      rows: [
        row('a', 0),
        row('d1', 1, { origin: 'llm', status: 'draft' }),
        row('b', 2),
        row('d2', 3, { origin: 'llm', status: 'draft' }),
        row('c', 7),
      ],
      keywords: [K],
    });
    const result = await writeLlmDrafts(tx, V1, [pair('Q1', ['k1']), pair('Q2', ['k1'])]);
    expect(result).toEqual({ written: 2, rejected: [] });
    expect(state()).toEqual([
      ['a', 0],
      ['b', 1],
      ['c', 2],
      ['new0', 3],
      ['new1', 4],
    ]);
    expect(faqItem.findMany).toHaveBeenCalledTimes(1);
    expect(faqItem.findMany).toHaveBeenCalledWith({
      where: { bookVersionId: V1 },
      select: { id: true, position: true },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
      take: FAQ_ITEMS_MAX,
    });
    expect(faqItem.aggregate).toHaveBeenCalledTimes(1);
    expect(faqItem.aggregate).toHaveBeenCalledWith({
      where: { bookVersionId: V1 },
      _count: { _all: true },
      _max: { position: true },
    });
  });

  it('writes llm drafts with only main_faq keywords of this version', async () => {
    const { tx, faqItem, seoKeyword } = setup({
      keywords: [K, K2, OTHER_SECTION, OTHER_VERSION],
    });
    const result = await writeLlmDrafts(tx, V1, [
      pair('Q1', ['k1', 'kSummary', 'kV2', 'k1', 'ghost']),
      pair('Q2', ['k2']),
    ]);
    expect(result).toEqual({ written: 2, rejected: [] });
    expect(seoKeyword.findMany).toHaveBeenCalledTimes(1);
    expect(seoKeyword.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['k1', 'kSummary', 'kV2', 'ghost', 'k2'] },
        target: 'main_faq',
        core: { bookVersionId: V1 },
      },
      select: { id: true },
      take: 5,
    });
    expect(faqItem.createMany).toHaveBeenCalledTimes(1);
    expect(faqItem.createMany).toHaveBeenCalledWith({
      data: [
        {
          bookVersionId: V1,
          position: 0,
          question: 'Q1',
          answer: 'Q1 answer',
          isSpoiler: false,
          status: 'draft',
          origin: 'llm',
          keywordIds: ['k1'],
        },
        {
          bookVersionId: V1,
          position: 1,
          question: 'Q2',
          answer: 'Q2 answer',
          isSpoiler: false,
          status: 'draft',
          origin: 'llm',
          keywordIds: ['k2'],
        },
      ],
    });
  });

  it('a pair left without keywords is rejected NO_KEYWORDS and takes no place', async () => {
    const { tx, faqItem } = setup({ keywords: [K, OTHER_SECTION, OTHER_VERSION] });
    const result = await writeLlmDrafts(tx, V1, [
      pair('foreign', ['kV2', 'kSummary']),
      pair('none', []),
      pair('ok', ['k1']),
    ]);
    expect(result).toEqual({
      written: 1,
      rejected: [
        { index: 0, reason: 'NO_KEYWORDS' },
        { index: 1, reason: 'NO_KEYWORDS' },
      ],
    });
    const data = faqItem.createMany.mock.calls[0][0].data;
    expect(data.map((d) => [d.question, d.position])).toEqual([['ok', 0]]);
  });

  it('over the limit with the kept pairs counted: LIMIT_FULL', async () => {
    const kept = Array.from({ length: FAQ_ITEMS_MAX - 2 }, (_, i) => row(`r${i}`, i));
    const { tx, faqItem } = setup({
      rows: [...kept, row('old-draft', FAQ_ITEMS_MAX - 2, { origin: 'llm', status: 'draft' })],
      keywords: [K],
    });
    const result = await writeLlmDrafts(tx, V1, [
      pair('Q0', ['k1']),
      pair('Q1', []),
      pair('Q2', ['k1']),
      pair('Q3', ['k1']),
    ]);
    expect(result).toEqual({
      written: 2,
      rejected: [
        { index: 1, reason: 'NO_KEYWORDS' },
        { index: 3, reason: 'LIMIT_FULL' },
      ],
    });
    const data = faqItem.createMany.mock.calls[0][0].data;
    expect(data.map((d) => [d.question, d.position])).toEqual([
      ['Q0', FAQ_ITEMS_MAX - 2],
      ['Q2', FAQ_ITEMS_MAX - 1],
    ]);
  });

  it('a full version writes nothing', async () => {
    const full = Array.from({ length: FAQ_ITEMS_MAX }, (_, i) => row(`r${i}`, i));
    const { tx, faqItem } = setup({ rows: full, keywords: [K] });
    const result = await writeLlmDrafts(tx, V1, [pair('Q0', ['k1'])]);
    expect(result).toEqual({ written: 0, rejected: [{ index: 0, reason: 'LIMIT_FULL' }] });
    expect(faqItem.createMany).toHaveBeenCalledTimes(0);
  });
});
