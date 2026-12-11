import { ContentDraft, LlmTask, Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { LlmService } from '../../llm/llm.service';
import type { LlmTaskService } from '../../llm-worker/llm-task.service';
import type { LlmTaskContext } from '../../llm-worker/llm-task.types';
import {
  SEO_META_INVALID_RESPONSE,
  SEO_META_NO_KEYWORDS,
  SEO_META_REMARKS,
  SEO_META_STEP_UNKNOWN,
  SEO_META_SUMMARY_MAX,
  SEO_META_WRITE_STAGE,
} from './seo-meta-write.constants';
import {
  emptySeoMetaData,
  readSeoMetaData,
  SEO_META_NO_KEYWORDS_NOTE,
  SEO_META_NO_SOURCE_NOTE,
  type SeoMetaData,
} from './seo-meta-write.data';
import { SeoMetaWriteHandler } from './seo-meta-write.handler';

/**
 * Шаги хода «Generate meta from core» (`F09-6`, `tech.md` §7; решение `F09 | F09-6`): ключи своего
 * раздела в промпте, пустой раздел — шаг пропущен без вызова модели, ответ длиннее предела —
 * замечание и отказ, предложение — только в данных хода: в версию ход не пишет (Q2).
 */
describe('SeoMetaWriteHandler (F09-6)', () => {
  const TASK = { id: 't1', operationId: 'op-1', payload: { draftId: 'd1' } } as unknown as LlmTask;
  const ctx = {
    signal: new AbortController().signal,
    renewLease: jest.fn(),
    callOptions: { taskId: 't1' },
  } as unknown as LlmTaskContext;

  function setup(
    answers: unknown[],
    keywords: Record<string, string[]>,
    data: SeoMetaData = emptySeoMetaData(),
  ) {
    const row = {
      id: 'd1',
      kind: 'seo_meta_write',
      status: 'building',
      operationId: 'op-1',
      bookVersionId: 'v1',
      language: 'ru',
      data,
    } as unknown as ContentDraft;
    const db = {
      contentDraft: {
        findUnique: jest.fn(() => Promise.resolve({ ...row })),
        updateMany: jest.fn((args: { data: { data?: unknown } }) => {
          if (args.data.data !== undefined) row.data = args.data.data as Prisma.JsonValue;
          return Promise.resolve({ count: 1 });
        }),
      },
      seoKeyword: {
        findMany: jest.fn((args: { where: { target: string } }) =>
          Promise.resolve(
            (keywords[args.where.target] ?? []).map((phrase, i) => ({
              id: `k${i}`,
              phrase,
              volume: 100 - i,
              tier: null,
            })),
          ),
        ),
      },
      bookVersion: {
        findUnique: jest.fn().mockResolvedValue({
          language: 'ru',
          title: 'Обломов',
          author: 'Иван Гончаров',
          description: '<p>Роман о помещике.</p>',
        }),
        update: jest.fn(),
      },
      bookSummary: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ brief: '<p>Кратко.</p>', summary: '<p>Полно.</p>' }),
      },
      seo: { upsert: jest.fn(), update: jest.fn() },
    };
    const queue = [...answers];
    const llm = {
      callStage: jest.fn<Promise<object>, [string, string, unknown, unknown]>(() => {
        const json = queue.shift();
        return Promise.resolve({
          json,
          content: JSON.stringify(json),
          model: 'm',
          callId: 'c',
          costUsd: new Prisma.Decimal('0.01'),
        });
      }),
    };
    const tasks = {
      pauseOperation: jest.fn(),
      completeOperation: jest.fn(async (_id: string, fn?: (tx: unknown) => Promise<void>) => {
        if (fn) await fn(db);
      }),
      failOperation: jest.fn(async (_id: string, fn?: (tx: unknown) => Promise<void>) => {
        if (fn) await fn(db);
      }),
    };
    const handler = new SeoMetaWriteHandler(
      db as unknown as PrismaService,
      llm as unknown as LlmService,
      tasks as unknown as LlmTaskService,
    );
    const run = () => handler.handler.run(TASK, ctx);
    return { row, db, llm, tasks, handler, run, data: () => readSeoMetaData(row.data) };
  }

  const prompt = (llm: { callStage: jest.Mock }, call = 0): string =>
    (llm.callStage.mock.calls[call][2] as Array<{ content: string }>)
      .map((m) => m.content)
      .join('\n');

  it('the meta step sends the main_meta keywords and keeps the proposal in the run data only', async () => {
    const t = setup([{ title: '  Обломов — Гончаров  ', description: 'Роман о лени и любви.' }], {
      main_meta: ['обломов читать'],
      main_description: ['обломов о чём'],
    });
    await expect(t.run()).resolves.toEqual({ kind: 'continue' });
    expect(t.llm.callStage).toHaveBeenCalledTimes(1);
    expect(t.llm.callStage.mock.calls[0][1]).toBe(SEO_META_WRITE_STAGE);
    expect(prompt(t.llm)).toContain('- обломов читать');
    expect(prompt(t.llm)).not.toContain('обломов о чём');
    expect(t.data().proposal).toEqual({
      metaTitle: 'Обломов — Гончаров',
      metaDescription: 'Роман о лени и любви.',
      description: null,
    });
    expect(t.data().steps[0]).toEqual({ name: 'meta', status: 'done', note: null });
    expect(t.db.bookVersion.update).not.toHaveBeenCalled();
    expect(t.db.seo.upsert).not.toHaveBeenCalled();
    expect(t.db.seo.update).not.toHaveBeenCalled();
  });

  it('the description step sends the main_description keywords; the version description is not overwritten', async () => {
    const data: SeoMetaData = {
      ...emptySeoMetaData(),
      step: 2,
      steps: [
        { name: 'meta', status: 'done', note: null },
        { name: 'description', status: 'pending', note: null },
      ],
    };
    const t = setup(
      [{ description: 'Первый абзац.\n\nВторой абзац.' }],
      { main_meta: ['обломов читать'], main_description: ['обломов о чём'] },
      data,
    );
    await t.run();
    expect(prompt(t.llm)).toContain('- обломов о чём');
    expect(prompt(t.llm)).not.toContain('- обломов читать');
    expect(t.data().proposal.description).toBe('Первый абзац.\n\nВторой абзац.');
    expect(t.db.bookVersion.update).not.toHaveBeenCalled();
  });

  it('an empty main_meta section skips the step without calling the model', async () => {
    const t = setup([], { main_description: ['обломов о чём'] });
    await expect(t.run()).resolves.toEqual({ kind: 'continue' });
    expect(t.llm.callStage).not.toHaveBeenCalled();
    expect(t.data().steps[0]).toEqual({
      name: 'meta',
      status: 'skipped',
      note: SEO_META_NO_KEYWORDS_NOTE,
    });
    expect(t.data().step).toBe(2);
  });

  it('a description step without a source (no description, no summary) is skipped without the model (Q13)', async () => {
    const data: SeoMetaData = { ...emptySeoMetaData(), step: 2 };
    const t = setup([], { main_description: ['обломов о чём'] }, data);
    t.db.bookVersion.findUnique.mockResolvedValue({
      language: 'ru',
      title: 'Обломов',
      author: 'Иван Гончаров',
      description: '<p> </p>',
    });
    t.db.bookSummary.findUnique.mockResolvedValue(null);
    await expect(t.run()).resolves.toEqual({ kind: 'continue' });
    expect(t.llm.callStage).not.toHaveBeenCalled();
    expect(t.data().steps[1]).toEqual({
      name: 'description',
      status: 'skipped',
      note: SEO_META_NO_SOURCE_NOTE,
    });
  });

  it('the meta step without a source still goes to the model: the title and author are enough (Q4)', async () => {
    const t = setup([{ title: 'Обломов', description: 'Роман Гончарова.' }], {
      main_meta: ['обломов читать'],
    });
    t.db.bookVersion.findUnique.mockResolvedValue({
      language: 'ru',
      title: 'Обломов',
      author: 'Иван Гончаров',
      description: '',
    });
    t.db.bookSummary.findUnique.mockResolvedValue(null);
    await t.run();
    expect(t.llm.callStage).toHaveBeenCalledTimes(1);
    expect(t.data().steps[0].status).toBe('done');
  });

  it('a title over the limit gets a remark; once the remarks are spent the step fails and the run goes on (Q12)', async () => {
    const long = { title: 'a'.repeat(61), description: 'ok' };
    const t = setup(
      Array.from({ length: SEO_META_REMARKS + 1 }, () => long),
      { main_meta: ['обломов читать'] },
    );
    await expect(t.run()).resolves.toEqual({ kind: 'continue' });
    expect(t.llm.callStage).toHaveBeenCalledTimes(SEO_META_REMARKS + 1);
    expect(prompt(t.llm, 1)).toContain('title is 61 characters, at most 60');
    expect(t.tasks.failOperation).not.toHaveBeenCalled();
    expect(t.data().steps[0]).toEqual({
      name: 'meta',
      status: 'failed',
      note: SEO_META_INVALID_RESPONSE,
    });
    expect(t.data().step).toBe(2);
    // Оплаченное записано: три ответа по 0.01.
    expect(t.data().costUsd).toBe('0.03');
    expect(t.data().proposal.metaTitle).toBeNull();
  });

  it('a step number out of range fails the run with SEO_META_STEP_UNKNOWN, no model', async () => {
    const t = setup([], { main_meta: ['обломов читать'] }, { ...emptySeoMetaData(), step: 7 });
    await t.run();
    expect(t.llm.callStage).not.toHaveBeenCalled();
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: 'building' },
      data: { status: 'failed', failedReason: SEO_META_STEP_UNKNOWN },
    });
  });

  it('the version is gone mid-run: the operation is closed, nothing written, no model', async () => {
    const t = setup([], { main_meta: ['обломов читать'] });
    t.db.bookVersion.findUnique.mockResolvedValue(null);
    await expect(t.run()).resolves.toEqual({ kind: 'done' });
    expect(t.llm.callStage).not.toHaveBeenCalled();
    expect(t.tasks.completeOperation).toHaveBeenCalledTimes(1);
    expect(t.tasks.completeOperation).toHaveBeenCalledWith('op-1');
    expect(t.db.contentDraft.updateMany).not.toHaveBeenCalled();
  });

  // Посадки решения `F09 | F09-6` Q14: длина meta description — единственная ошибка последнего
  // ответа — обрезка кодом и `done`; ошибка в title — `failed`, как прежде.
  const SENTENCES =
    'Моряк Марлоу ведёт пароходик Компании вглубь Африки к станции агента Курца. ' +
    'Слухи о Курце растут с каждой станцией, и путь становится спуском во тьму колониальной наживы.';

  it('the last answer only too long in the meta description: clipped at a sentence, step done (Q14)', async () => {
    const answer = { title: 'Сердце тьмы — Джозеф Конрад', description: SENTENCES };
    const t = setup(
      Array.from({ length: SEO_META_REMARKS + 1 }, () => answer),
      { main_meta: ['сердце тьмы'] },
    );
    await t.run();
    expect(t.llm.callStage).toHaveBeenCalledTimes(SEO_META_REMARKS + 1);
    expect(t.data().steps[0]).toEqual({ name: 'meta', status: 'done', note: null });
    expect(t.data().proposal.metaDescription).toBe(
      'Моряк Марлоу ведёт пароходик Компании вглубь Африки к станции агента Курца.',
    );
  });

  // Последней считается попытка по номеру, а не по числу ответов в форме: ответ не по форме
  // проверку длины не зовёт, и счёт по вызовам проверки обрезку бы пропустил.
  it('an answer out of form before: the last attempt is still clipped (Q14)', async () => {
    const answer = { title: 'Сердце тьмы — Джозеф Конрад', description: SENTENCES };
    const t = setup([{ wrong: true }, answer, answer], { main_meta: ['сердце тьмы'] });
    await t.run();
    expect(t.llm.callStage).toHaveBeenCalledTimes(SEO_META_REMARKS + 1);
    expect(t.data().steps[0]).toEqual({ name: 'meta', status: 'done', note: null });
    expect(t.data().proposal.metaDescription).toBe(
      'Моряк Марлоу ведёт пароходик Компании вглубь Африки к станции агента Курца.',
    );
  });

  it('no sentence boundary of 70+ characters: clipped at a word with «…» within 155 (Q14)', async () => {
    const words = 'слово '.repeat(40).trim();
    const t = setup(
      Array.from({ length: SEO_META_REMARKS + 1 }, () => ({ title: 'Т', description: words })),
      { main_meta: ['сердце тьмы'] },
    );
    await t.run();
    const clipped = t.data().proposal.metaDescription ?? '';
    expect(t.data().steps[0].status).toBe('done');
    expect(clipped.endsWith('слово…')).toBe(true);
    expect(clipped.length).toBeLessThanOrEqual(155);
  });

  it('a long meta description is still remarked before the last answer (Q14)', async () => {
    const t = setup(
      [
        { title: 'Т', description: SENTENCES },
        { title: 'Т', description: 'Коротко о книге.' },
      ],
      { main_meta: ['сердце тьмы'] },
    );
    await t.run();
    expect(t.llm.callStage).toHaveBeenCalledTimes(2);
    expect(prompt(t.llm, 1)).toContain(`at most 155: remove at least ${SENTENCES.length - 155}`);
    expect(t.data().proposal.metaDescription).toBe('Коротко о книге.');
  });

  it('the last answer has a long title as well: no clipping, the step fails (Q14)', async () => {
    const answer = { title: 'a'.repeat(61), description: SENTENCES };
    const t = setup(
      Array.from({ length: SEO_META_REMARKS + 1 }, () => answer),
      { main_meta: ['сердце тьмы'] },
    );
    await t.run();
    expect(t.data().steps[0].status).toBe('failed');
    expect(t.data().proposal.metaDescription).toBeNull();
  });

  // Посадки `F09-9` п.8: число или год вне опоры — замечание, в последней попытке — шаг `failed`.
  describe('numbers outside the source (F09-9)', () => {
    const keys = { main_meta: ['обломов 1859'], main_description: ['обломов 1859'] };
    const repeated = (answer: unknown) =>
      Array.from({ length: SEO_META_REMARKS + 1 }, () => answer);

    it('meta: a year only a keyword names gets a remark, the next answer is taken', async () => {
      const t = setup(
        [
          { title: 'Обломов', description: 'Роман 1859 года.' },
          { title: 'Обломов', description: 'Роман о лени.' },
        ],
        keys,
      );
      await t.run();
      expect(t.llm.callStage).toHaveBeenCalledTimes(2);
      expect(prompt(t.llm, 1)).toContain('these numbers are not in the book blocks: 1859');
      expect(t.data().proposal.metaDescription).toBe('Роман о лени.');
    });

    it('meta: a number of the title counts as well; repeated to the end — the step fails', async () => {
      const t = setup(repeated({ title: 'Обломов 1859', description: 'Роман.' }), keys);
      await t.run();
      expect(t.llm.callStage).toHaveBeenCalledTimes(SEO_META_REMARKS + 1);
      expect(t.data().steps[0]).toEqual({
        name: 'meta',
        status: 'failed',
        note: SEO_META_INVALID_RESPONSE,
      });
      expect(t.data().proposal.metaTitle).toBeNull();
    });

    it('description: repeated to the end — the step fails', async () => {
      const t = setup(repeated({ description: 'Роман 1859 года.' }), keys, DESC_STEP);
      await t.run();
      expect(t.data().steps[1].status).toBe('failed');
      expect(t.data().proposal.description).toBeNull();
    });

    it.each([
      ['title', { title: 'Обломов 1859' }],
      ['author', { author: 'Гончаров, 1859' }],
      ['description', { description: '<p>Роман 1859 года.</p>' }],
    ])('a year of the %s of the version is allowed', async (_, patch) => {
      const t = setup([{ title: 'Обломов', description: 'Роман 1859 года.' }], keys);
      t.db.bookVersion.findUnique.mockResolvedValue({
        language: 'ru',
        title: 'Обломов',
        author: 'Иван Гончаров',
        description: '',
        ...patch,
      });
      await t.run();
      expect(t.llm.callStage).toHaveBeenCalledTimes(1);
      expect(t.data().steps[0].status).toBe('done');
    });

    it('the same number written another way is allowed', async () => {
      const t = setup([{ title: 'Обломов', description: 'Роман 1859 года, 20000 слов.' }], keys);
      t.db.bookVersion.findUnique.mockResolvedValue({
        language: 'ru',
        title: 'Обломов',
        author: 'Иван Гончаров',
        description: 'Вышел 12.06.1859, в нём 20,000 слов.',
      });
      await t.run();
      expect(t.llm.callStage).toHaveBeenCalledTimes(1);
      expect(t.data().steps[0].status).toBe('done');
    });

    it('description: a number only in the paragraph the code drops does not fail the step', async () => {
      const description = [para(4), para(4), para(4), `Роман вышел в 1859 году. ${para(2)}`].join(
        '\n\n',
      );
      const t = setup(repeated({ description }), keys, DESC_STEP);
      await t.run();
      expect(t.data().steps[1].status).toBe('done');
      expect(t.data().proposal.description).not.toContain('1859');
    });

    it('a year of the summary is allowed', async () => {
      const t = setup([{ description: 'Роман 1859 года.' }], keys, DESC_STEP);
      t.db.bookSummary.findUnique.mockResolvedValue({ brief: null, summary: '<p>В 1859.</p>' });
      await t.run();
      expect(t.llm.callStage).toHaveBeenCalledTimes(1);
      expect(t.data().steps[1].status).toBe('done');
    });

    it('a number only in the tail the code clips does not fail the step', async () => {
      const description = `${SENTENCES} Роман вышел в 1859 году.`;
      const t = setup(repeated({ title: 'Обломов', description }), keys);
      await t.run();
      expect(t.data().steps[0].status).toBe('done');
      expect(t.data().proposal.metaDescription).not.toContain('1859');
    });
  });

  // Опора описания (Q4): описание и пересказ без HTML, краткий раньше полного, пересказ до предела.
  it('book(): plain text of the description, brief before the full summary, summary up to the limit', async () => {
    const t = setup([], {});
    t.db.bookSummary.findUnique.mockResolvedValueOnce({
      brief: '<p>Кратко.</p>',
      summary: `<p>Полно.</p><p>${'ж'.repeat(SEO_META_SUMMARY_MAX)}</p>`,
    });
    const book = await t.handler.book('v1');
    expect(book?.description).toBe('Роман о помещике.');
    expect(book?.summary.startsWith('Кратко.\n\nПолно.')).toBe(true);
    expect(book?.summary).not.toContain('<p>');
    expect(book?.summary).toHaveLength(SEO_META_SUMMARY_MAX);
  });

  it('book(): no summary row and no description — empty source; no version — null', async () => {
    const t = setup([], {});
    t.db.bookSummary.findUnique.mockResolvedValueOnce(null);
    t.db.bookVersion.findUnique.mockResolvedValueOnce({
      language: 'ru',
      title: 'Обломов',
      author: 'Иван Гончаров',
      description: null,
    });
    await expect(t.handler.book('v1')).resolves.toMatchObject({ description: '', summary: '' });
    t.db.bookVersion.findUnique.mockResolvedValueOnce(null);
    await expect(t.handler.book('v1')).resolves.toBeNull();
  });

  // Посадки решения `F09 | F09-6` Q17: описание длиннее 1200 только в последнем ответе.
  const DESC_STEP: SeoMetaData = {
    ...emptySeoMetaData(),
    step: 2,
    steps: [
      { name: 'meta', status: 'done', note: null },
      { name: 'description', status: 'pending', note: null },
    ],
  };
  // Предложение в 92 знака с пробелом; абзац из четырёх — 367 знаков.
  const SENTENCE =
    'Марлоу ведёт пароходик Компании вверх по реке, и каждая станция говорит о Курце всё больше. ';
  const para = (n: number) => SENTENCE.repeat(n).trim();
  const lastLong = (description: string) =>
    Array.from({ length: SEO_META_REMARKS + 1 }, () => ({ description }));

  it('the last description over 1200: whole paragraphs dropped from the end, step done (Q17)', async () => {
    const text = [para(4), para(4), para(4), para(2)].join('\n\n');
    const t = setup(lastLong(text), { main_description: ['сердце тьмы о чём'] }, DESC_STEP);
    await t.run();
    expect(t.llm.callStage).toHaveBeenCalledTimes(SEO_META_REMARKS + 1);
    expect(t.data().steps[1]).toEqual({ name: 'description', status: 'done', note: null });
    expect(t.data().proposal.description).toBe([para(4), para(4), para(4)].join('\n\n'));
  });

  it('one long paragraph: cut at the last sentence within 1200, not shorter than 500 (Q17)', async () => {
    const text = para(14);
    const t = setup(lastLong(text), { main_description: ['сердце тьмы о чём'] }, DESC_STEP);
    await t.run();
    const cut = t.data().proposal.description ?? '';
    expect(t.data().steps[1].status).toBe('done');
    expect(cut).toBe(para(13));
    expect(cut.length).toBeLessThanOrEqual(1200);
    expect(cut.length).toBeGreaterThanOrEqual(500);
  });

  it('dropping paragraphs would leave under 500: cut at a sentence instead (Q17)', async () => {
    const text = [para(2), para(12)].join('\n\n');
    const t = setup(lastLong(text), { main_description: ['сердце тьмы о чём'] }, DESC_STEP);
    await t.run();
    const cut = t.data().proposal.description ?? '';
    expect(t.data().steps[1].status).toBe('done');
    expect(cut.startsWith(`${para(2)}\n\n`)).toBe(true);
    expect(cut.length).toBeGreaterThanOrEqual(500);
    expect(cut.length).toBeLessThanOrEqual(1200);
  });

  it('no paragraph or sentence boundary in 500–1200: the step fails, nothing cut (Q17)', async () => {
    const text = 'слово '.repeat(250).trim();
    const t = setup(lastLong(text), { main_description: ['сердце тьмы о чём'] }, DESC_STEP);
    await t.run();
    expect(t.data().steps[1]).toEqual({
      name: 'description',
      status: 'failed',
      note: SEO_META_INVALID_RESPONSE,
    });
    expect(t.data().proposal.description).toBeNull();
  });

  it('a long description before the last answer is still remarked, not cut (Q17)', async () => {
    const long = para(14);
    const t = setup(
      [{ description: long }, { description: para(5) }],
      { main_description: ['сердце тьмы о чём'] },
      DESC_STEP,
    );
    await t.run();
    expect(t.llm.callStage).toHaveBeenCalledTimes(2);
    expect(prompt(t.llm, 1)).toContain(`at most 1200: remove at least ${long.length - 1200}`);
    expect(t.data().proposal.description).toBe(para(5));
  });

  it('the meta step failed, the description step still writes its proposal (Q12)', async () => {
    const data: SeoMetaData = {
      ...emptySeoMetaData(),
      step: 2,
      steps: [
        { name: 'meta', status: 'failed', note: SEO_META_INVALID_RESPONSE },
        { name: 'description', status: 'pending', note: null },
      ],
    };
    const t = setup([{ description: 'Абзац.' }], { main_description: ['обломов о чём'] }, data);
    await expect(t.run()).resolves.toEqual({ kind: 'continue' });
    expect(t.data().steps[1]).toEqual({ name: 'description', status: 'done', note: null });
    expect(t.data().proposal).toEqual({
      metaTitle: null,
      metaDescription: null,
      description: 'Абзац.',
    });
  });

  it('a description step that keeps breaking the shape fails alone', async () => {
    const data: SeoMetaData = { ...emptySeoMetaData(), step: 2 };
    const t = setup(
      Array.from({ length: SEO_META_REMARKS + 1 }, () => ({ description: '' })),
      { main_description: ['обломов о чём'] },
      data,
    );
    await t.run();
    expect(t.data().steps[1]).toEqual({
      name: 'description',
      status: 'failed',
      note: SEO_META_INVALID_RESPONSE,
    });
    expect(t.data().proposal.description).toBeNull();
    expect(t.tasks.failOperation).not.toHaveBeenCalled();
  });

  it.each([
    ['both steps failed', 'failed', 'failed'],
    ['one skipped, one failed', 'skipped', 'failed'],
  ] as const)('closing: %s — no proposal, the run fails', async (_, first, second) => {
    const t = setup(
      [],
      {},
      {
        ...emptySeoMetaData(),
        step: 3,
        steps: [
          { name: 'meta', status: first, note: null },
          { name: 'description', status: second, note: SEO_META_INVALID_RESPONSE },
        ],
      },
    );
    await expect(t.run()).resolves.toEqual({ kind: 'done' });
    expect(t.tasks.failOperation).toHaveBeenCalledTimes(1);
    expect(t.tasks.completeOperation).not.toHaveBeenCalled();
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: 'building' },
      data: { status: 'failed', failedReason: SEO_META_INVALID_RESPONSE },
    });
    expect(t.llm.callStage).not.toHaveBeenCalled();
  });

  it('closing: both steps skipped — the run fails with SEO_META_NO_KEYWORDS, not as a model error', async () => {
    const t = setup(
      [],
      {},
      {
        ...emptySeoMetaData(),
        step: 3,
        steps: [
          { name: 'meta', status: 'skipped', note: SEO_META_NO_KEYWORDS_NOTE },
          { name: 'description', status: 'skipped', note: SEO_META_NO_KEYWORDS_NOTE },
        ],
      },
    );
    await t.run();
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', status: 'building' },
      data: { status: 'failed', failedReason: SEO_META_NO_KEYWORDS },
    });
  });

  it('closing with one step done: the run is ready with the partial proposal', async () => {
    const t = setup(
      [],
      {},
      {
        ...emptySeoMetaData(),
        step: 3,
        steps: [
          { name: 'meta', status: 'done', note: null },
          { name: 'description', status: 'failed', note: SEO_META_INVALID_RESPONSE },
        ],
      },
    );
    await expect(t.run()).resolves.toEqual({ kind: 'done' });
    expect(t.tasks.completeOperation).toHaveBeenCalledTimes(1);
    expect(t.tasks.failOperation).not.toHaveBeenCalled();
    expect(t.llm.callStage).not.toHaveBeenCalled();
  });

  it.each([
    ['another operation', { operationId: 'op-2' }],
    ['a row no longer building', { status: 'discarded' }],
  ])('a row of %s: the step is gone, no model call', async (_, patch) => {
    const t = setup([], { main_meta: ['обломов читать'] });
    Object.assign(t.row, patch);
    await expect(t.run()).resolves.toEqual({ kind: 'done' });
    expect(t.llm.callStage).not.toHaveBeenCalled();
    expect(t.db.contentDraft.updateMany).not.toHaveBeenCalled();
  });

  it('the run discarded during the model call: the answer is not written into the row', async () => {
    const t = setup([{ title: 'Обломов', description: 'Роман.' }], {
      main_meta: ['обломов читать'],
    });
    t.db.contentDraft.updateMany.mockImplementationOnce(() => Promise.resolve({ count: 0 }));
    await expect(t.run()).resolves.toEqual({ kind: 'done' });
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(t.db.contentDraft.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'd1', status: 'building', operationId: 'op-1' },
      }),
    );
    expect(t.data().proposal.metaTitle).toBeNull();
  });

  it.each([
    ['LLM_BUDGET_EXCEEDED:operation', 'LIMIT_REACHED'],
    ['LLM_BUDGET_EXCEEDED:ceiling', 'CEILING_REACHED'],
    ['STEP_ERROR', 'STEP_FAILED'],
  ])('a failure outside the step %s pauses the operation with %s', async (reason, pause) => {
    const t = setup([], {});
    await t.handler.handler.onFailed?.(TASK, reason);
    expect(t.tasks.pauseOperation).toHaveBeenCalledTimes(1);
    expect(t.tasks.pauseOperation).toHaveBeenCalledWith('op-1', pause);
    expect(t.tasks.failOperation).not.toHaveBeenCalled();
  });

  it('the keywords of the step are read for the version of the run', async () => {
    const t = setup([{ title: 'Обломов', description: 'Роман.' }], {
      main_meta: ['обломов читать'],
    });
    await t.run();
    expect(t.db.seoKeyword.findMany).toHaveBeenCalledTimes(1);
    const { where } = t.db.seoKeyword.findMany.mock.calls[0][0] as { where: { core?: unknown } };
    expect(where.core).toEqual({ bookVersionId: 'v1' });
  });
});
