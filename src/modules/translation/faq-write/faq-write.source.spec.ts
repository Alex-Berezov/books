import type { Prisma } from '@prisma/client';
import { checkWritten } from './faq-write.checks';
import { FAQ_ANALYSIS_MAX, FAQ_SECTION_MAX } from './faq-write.constants';
import { readFaqSource } from './faq-write.source';

/**
 * Опора хода «Write FAQ» в пределах (`F09-7a`, решение `F09 | F09-7a` Q7): блок анализа или глава
 * пересказа, которые не влезли в предел, пропускаются, а не обрывают отбор. Внешние блоки анализа
 * (`context`, `timeline`, `reception`, `adaptations`) идут последними — на большом анализе обрыв
 * терял их, а с ними и числа, которые разрешены в ответе (`FACT_UNSUPPORTED`).
 */
describe('readFaqSource limits (F09-7a)', () => {
  function db(over: { analysis?: object | null; sections?: object[] }) {
    return {
      bookVersion: {
        findUnique: jest.fn().mockResolvedValue({
          language: 'ru',
          title: 'Обломов',
          author: 'Иван Гончаров',
        }),
      },
      seoKeyword: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 'kw-1', phrase: 'когда вышел обломов', volume: 10, tier: null },
          ]),
      },
      bookSummarySection: { findMany: jest.fn().mockResolvedValue(over.sections ?? []) },
      bookAnalysis: { findUnique: jest.fn().mockResolvedValue(over.analysis ?? null) },
      chapter: { findMany: jest.fn().mockResolvedValue([]) },
      faqItem: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as Prisma.TransactionClient;
  }

  it('a big themes block does not push out a short timeline; its year is allowed', async () => {
    const source = await readFaqSource(
      db({
        analysis: {
          mainIdea: 'Обломовщина — лень как образ жизни.',
          themes: [
            { key: 'laziness', title: 'Лень', interpretation: 'а'.repeat(FAQ_ANALYSIS_MAX) },
          ],
          timeline: [{ year: '1859', event: 'Роман вышел отдельной книгой' }],
        },
      }),
      'v1',
    );
    expect(source).not.toBeNull();
    const ids = source!.analysis.map((b) => b.id);
    expect(ids).toContain('timeline');
    expect(ids).toContain('mainIdea');
    expect(ids).not.toContain('themes.laziness');

    const checked = checkWritten(
      [
        {
          question: 'Когда вышел «Обломов»?',
          answer: 'Роман вышел в 1859 году; лень в нём — образ жизни.',
          block: 'mainIdea',
          chapter: 0,
          quote: 'лень как образ жизни',
          isSpoiler: false,
          keys: ['k1'],
        },
      ],
      source!,
    );
    expect(checked.dropped).toEqual([]);
    expect(checked.candidates).toHaveLength(1);
  });

  it('external blocks are chosen first: themes that fill the limit exactly do not push them out', async () => {
    // Три темы по трети предела вместе занимают его без остатка; внешний блок идёт после них.
    const third = Math.floor(FAQ_ANALYSIS_MAX / 3) - 3;
    const themes = ['a', 'b', 'c'].map((key) => ({
      key,
      title: 'Т',
      interpretation: 'в'.repeat(third),
    }));
    const source = await readFaqSource(
      db({ analysis: { themes, timeline: [{ year: '1859', event: 'Роман вышел' }] } }),
      'v1',
    );
    const ids = source!.analysis.map((b) => b.id);
    expect(ids).toContain('timeline');
    expect(ids).toHaveLength(3);
    // Порядок блоков в промпте прежний: внешние — в конце.
    expect(ids.at(-1)).toBe('timeline');
  });

  it('a summary chapter over the limit is skipped, the short ones after it still go', async () => {
    const long = (n: number) => ({
      number: n,
      title: `Глава ${n}`,
      text: `<p>${'б'.repeat(FAQ_SECTION_MAX - 10)}</p>`,
    });
    const sections = [1, 2, 3, 4, 5, 6, 7].map(long);
    sections.push({ number: 8, title: 'Глава 8', text: '<p>Илья Ильич лежит на диване.</p>' });
    const source = await readFaqSource(db({ sections }), 'v1');
    const numbers = source!.chapters.map((c) => c.number);
    expect(numbers).toContain(8);
    expect(numbers).not.toContain(7);
  });
});
