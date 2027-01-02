/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest отдаёт body как any, и обращение к полям ответа иначе не написать; тот же приём во всех e2e-спеках репозитория */
import request from 'supertest';
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, INestApplication, ValidationPipe } from '@nestjs/common';
import { Language, RoleName } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { BookAnalysisService } from '../src/modules/book-analysis/book-analysis.service';
import { LLM_BUDGET_ID } from '../src/modules/llm/llm-budget.service';
import { LlmWorkerService } from '../src/modules/llm-worker/llm-worker.service';
import { TextReviseService } from '../src/modules/translation/text-revise/text-revise.service';
import { httpServerOf } from './http-server';
import { cleanupBookWithRights, createBookWithRights } from './helpers/book-with-rights';
import { llmCallName } from './helpers/llm-call-name';
import { grantStaffRoles } from './helpers/staff-roles';

/**
 * F10-1: ход «Revise» - правка сохранённого текста пересказа и анализа под невзятые ключи и
 * замечание редактора. Итог - предложение; «Accept» сверяет отпечаток текста на старте и пишет тем
 * же телом, что ход вида. Исполнитель на базе, проходы руками; внешний `fetch` подменён, ответ модели
 * - по имени схемы ответа.
 */
describe('Revise «Revise» (e2e)', () => {
  const FAKE_KEY = 'sk-or-e2e-fake-key';
  const AUTHOR = 'openai/gpt-6-luna';
  const REVIEWER = 'anthropic/claude-haiku-5.5';
  const priced = (id: string) => ({
    id,
    name: id,
    pricing: { prompt: '0.000001', completion: '0.000002' },
    supported_parameters: ['structured_outputs'],
  });
  const MODELS = {
    data: [
      'anthropic/claude-sonnet-5.5',
      AUTHOR,
      'z-ai/glm-5.3',
      'qwen/qwen3.7-plus',
      'openai/gpt-5.6-terra',
      REVIEWER,
      'deepseek/deepseek-v4-pro',
    ].map(priced),
  };

  /** Ровные предложения: страница длинная, доля ключей ниже предела переспама (3 %). */
  const FILLER = Array.from(
    { length: 12 },
    (_, i) => `On day ${i + 1} she walks along quiet streets and talks with neighbours at home.`,
  );
  /** Сохранённый полный: шестнадцать предложений - проверка доли правок работает (В7). */
  const SAVED_FULL = `<p>${['Anna lives in the old town by the river.', ...FILLER, 'In winter the river freezes over.'].join(' ')}</p>`;
  /** Правка: одно предложение несёт ключ «frozen river», остальное дословно. */
  const REVISED_FULL = SAVED_FULL.replace(
    'In winter the river freezes over.',
    'In winter the frozen river stops the mill.',
  );
  const KEY = 'frozen river';
  const OK_REVIEW = { verdict: 'ok', remarks: [] };
  const STYLE_POOR = {
    verdict: 'remarks',
    remarks: [{ code: 'STYLE_POOR', where: 'frozen river', note: 'The keyword is a list.' }],
  };

  let app: INestApplication;
  let prisma: PrismaService;
  let worker: LlmWorkerService;
  let fetchSpy: jest.SpyInstance;
  const tokens: Record<'admin' | 'cm' | 'user', string> = { admin: '', cm: '', user: '' };
  const stamp = Date.now();
  const slugs: string[] = [];

  interface ChatBody {
    model: string;
    messages: Array<{ role: string; content: string }>;
  }
  let answer: (name: string, body: ChatBody) => unknown;
  const calls: Array<{ name: string; body: ChatBody }> = [];
  const callsOf = (name: string) => calls.filter((c) => c.name === name);
  const textOf = (body: ChatBody) => body.messages.map((m) => m.content).join('\n');
  const defaultAnswer = (name: string): unknown =>
    ({
      text_revise_write: { text: REVISED_FULL },
      text_revise_review: OK_REVIEW,
    })[name];

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const urlOf = (input: unknown): string =>
    typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;

  const http = () => request(httpServerOf(app));
  const auth = (r: request.Test, who: 'admin' | 'cm' | 'user' = 'admin') =>
    r.set('Authorization', `Bearer ${tokens[who]}`);

  /** Версия с сохранённым пересказом и ядром: ключ `KEY` раздела пересказа ещё не взят. */
  const versionWithSummary = async (
    options: { status?: 'draft' | 'published'; core?: boolean } = {},
  ) => {
    const slug = `f101-${stamp}-${slugs.length}`;
    slugs.push(slug);
    const { book } = await createBookWithRights(prisma, slug);
    const version = await prisma.bookVersion.create({
      data: {
        bookId: book.id,
        language: Language.en,
        title: 'Book en',
        author: 'Author',
        description: 'Desc',
        coverImageUrl: 'https://example.com/c.jpg',
        type: 'text',
        isFree: true,
        status: options.status ?? 'draft',
        originalLanguage: 'English',
        chapters: { create: [{ number: 1, title: 'One', content: '<p>Anna in chapter 1.</p>' }] },
      },
    });
    await prisma.bookSummary.create({
      data: { bookVersionId: version.id, summary: SAVED_FULL, hasText: true },
    });
    if (options.core !== false) {
      // Пять главных уже взяты; `KEY` - невзятый дополнительный: полному идут только дополнительные
      // (главные несёт «Очень кратко», `secondaryOnly`).
      const core = await prisma.seoCore.create({ data: { bookVersionId: version.id } });
      const checkedAt = new Date().toISOString();
      await prisma.seoKeyword.createMany({
        data: [
          ...['taken one', 'taken two', 'taken three', 'taken four', 'taken five'].map(
            (phrase, i) => ({
              phrase,
              volume: 200 - i,
              usage: { found: true, exact: 1, primary: true, checkedAt },
            }),
          ),
          {
            phrase: KEY,
            volume: 100,
            usage: { found: false, exact: 0, primary: false, checkedAt },
          },
        ].map((k) => ({
          ...k,
          coreId: core.id,
          normalized: k.phrase,
          target: 'summary' as const,
          intent: 'find' as const,
          origin: 'manual' as const,
        })),
      });
    }
    calls.length = 0;
    return version.id;
  };

  const drain = async () => {
    for (let i = 0; i < 120; i++) {
      await prisma.llmTask.updateMany({
        where: { status: 'pending', runAfter: { gt: new Date() } },
        data: { runAfter: new Date(Date.now() - 1000) },
      });
      await worker.runOnce();
      const left = await prisma.llmTask.count({
        where: { status: { in: ['pending', 'running'] }, operation: { status: 'active' } },
      });
      if (left === 0) return;
    }
    throw new Error('drain did not finish');
  };

  const FULL = { kind: 'summary', part: 'full' };
  const base = (versionId: string) => `/admin/versions/${versionId}/revisions`;
  const start = (versionId: string, body: object, who: 'admin' | 'cm' | 'user' = 'admin') =>
    auth(http().post(base(versionId)), who).send(body);

  interface Item {
    index: number;
    target: { kind: string; part?: string };
    operationId: string;
    outcome: string;
    verdict: string | null;
    failedReason: string | null;
    before: string;
    after: string | null;
    print: string | null;
    basePrint: string;
    coverageBefore: { keywords: Array<{ phrase: string; found: boolean }> } | null;
    coverageAfter: { keywords: Array<{ phrase: string; found: boolean }> } | null;
  }
  interface Run {
    id: string;
    status: string;
    items: Item[];
  }
  const runOf = async (versionId: string, id: string): Promise<Run> =>
    (await auth(http().get(`${base(versionId)}/${id}`)).expect(200)).body as Run;
  const accept = (run: Run, index: number, body: object, who: 'admin' | 'cm' = 'admin') =>
    auth(http().post(`/admin/content-drafts/${run.id}/items/${index}/accept`), who).send(body);
  const summaryOf = (versionId: string) =>
    prisma.bookSummary.findUniqueOrThrow({ where: { bookVersionId: versionId } });
  const marksOf = (versionId: string) =>
    prisma.bookVersion.findUniqueOrThrow({
      where: { id: versionId },
      select: { summaryAutoTextAt: true, summaryReadAt: true, summaryReadById: true },
    });

  /**
   * Сбой записи итога цели - последнего шага транзакции «Accept» (`done`), после записи текста;
   * шпион снимается сразу после вызова `run`.
   */
  const withFailingOutcome = async (run: () => Promise<void>) => {
    const revise = app.get<
      TextReviseService,
      { setOutcome: (...args: unknown[]) => Promise<void> }
    >(TextReviseService);
    const failing = jest
      .spyOn(revise, 'setOutcome')
      .mockRejectedValueOnce(new Error('the outcome could not be written'));
    try {
      await run();
      expect(failing).toHaveBeenCalledTimes(1);
    } finally {
      failing.mockRestore();
    }
  };

  const resetBudget = () =>
    prisma.llmBudget.update({
      where: { id: LLM_BUDGET_ID },
      data: { ceilingUsd: 100, reservedUsd: 0, spentUsd: 0, defaultRunLimitUsd: 10 },
    });

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    prisma = app.get(PrismaService);
    worker = app.get(LlmWorkerService);
    const emails = {
      admin: `f101-admin-${stamp}@test.com`,
      cm: `f101-cm-${stamp}@test.com`,
      user: `f101-user-${stamp}@test.com`,
    };
    for (const email of Object.values(emails)) {
      await http().post('/auth/register').send({ email, password: 'password123' }).expect(201);
    }
    await grantStaffRoles(app, emails.admin);
    await grantStaffRoles(app, emails.cm, [RoleName.content_manager]);
    for (const who of ['admin', 'cm', 'user'] as const) {
      const res = await http()
        .post('/auth/login')
        .send({ email: emails[who], password: 'password123' })
        .expect(200);
      tokens[who] = (res.body as { accessToken: string }).accessToken;
    }
    await resetBudget();
  });

  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = FAKE_KEY;
    calls.length = 0;
    answer = (name) => defaultAnswer(name);
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (urlOf(url).endsWith('/models')) return json(MODELS);
      if (urlOf(url).endsWith('/chat/completions')) {
        const body = JSON.parse((init as RequestInit).body as string) as ChatBody;
        const name = llmCallName(body);
        calls.push({ name, body });
        return json({
          model: body.model,
          provider: 'E2EProvider',
          choices: [{ message: { content: JSON.stringify(await answer(name, body)) } }],
          usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.0001 },
        });
      }
      throw new Error(`unexpected fetch ${urlOf(url)}`);
    });
  });

  afterEach(async () => {
    fetchSpy.mockRestore();
    jest.restoreAllMocks();
    process.env.OPENROUTER_API_KEY = '';
    await prisma.llmTask.updateMany({
      where: { status: { in: ['pending', 'running'] } },
      data: { status: 'cancelled' },
    });
    await resetBudget();
  });

  afterAll(async () => {
    for (const slug of slugs) await cleanupBookWithRights(prisma, slug);
    await app.close();
  });

  it('access: a content manager starts and reads, a reader gets 403; Accept is admin only', async () => {
    const versionId = await versionWithSummary();
    await auth(http().post(`${base(versionId)}/estimate`), 'user')
      .send({ targets: [FULL] })
      .expect(403);
    await start(versionId, { targets: [FULL] }, 'user').expect(403);
    await http()
      .post(base(versionId))
      .send({ targets: [FULL] })
      .expect(401);
    const estimate = await auth(http().post(`${base(versionId)}/estimate`), 'cm')
      .send({ targets: [FULL] })
      .expect(200);
    expect(estimate.body.targets).toEqual([
      expect.objectContaining({
        target: { kind: 'summary', part: 'full', number: null, block: null },
        keywords: 1,
      }),
    ]);
    const started = await start(versionId, { targets: [FULL] }, 'cm').expect(202);
    const run = started.body as Run;
    await auth(http().get(`${base(versionId)}/${run.id}`), 'user').expect(403);
    await drain();
    const ready = await runOf(versionId, run.id);
    expect(ready.items[0].outcome).toBe('proposed');
    await accept(ready, 0, {}, 'cm').expect(403);
  });

  it('the estimate is a POST with a body: a ru remark of 2000 characters passes, the body form bounds the targets (F10-1a п.7)', async () => {
    const versionId = await versionWithSummary();
    const estimate = (body: object) =>
      auth(http().post(`${base(versionId)}/estimate`), 'cm').send(body);
    // В GET это замечание в query (percent-encoding) упиралось в заголовки: 431/400 без кода.
    await estimate({ targets: [FULL], remark: 'Я'.repeat(2000) }).expect(200);
    await estimate({ targets: [FULL], remark: 'Я'.repeat(2001) }).expect(400);
    // Отказ формы тела - общий 400 без кода: пусто, больше 20, не массив, лишнее поле limitUsd.
    const sections = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ kind: 'summary', part: 'section', number: i + 1 }));
    for (const body of [
      { targets: [] },
      { targets: sections(21) },
      { targets: 'x' },
      { targets: [FULL], limitUsd: '1' },
    ]) {
      expect((await estimate(body).expect(400)).body.code).toBeUndefined();
    }
    // 20 целей форма пропускает: повтор последней цели отказывает уже разбор целей - кодом.
    const twenty = [...sections(19), { kind: 'summary', part: 'section', number: 1 }];
    expect((await estimate({ targets: twenty }).expect(400)).body.code).toBe(
      'TEXT_REVISE_TARGET_UNKNOWN',
    );
    // Цель не из списка хода - тот же код.
    expect(
      (await estimate({ targets: [{ kind: 'analysis', block: 'sources' }] }).expect(400)).body.code,
    ).toBe('TEXT_REVISE_TARGET_UNKNOWN');
  });

  it('the revision edits the saved text (not a proposal of the summary run); the version is untouched until Accept; Admin Accept writes the field and recounts coverage', async () => {
    const versionId = await versionWithSummary();
    // Предложение хода пересказа в его строке - вход правки его не видит (правится сохранённое).
    const op = await prisma.llmOperation.create({
      data: { kind: 'draft', limitUsd: 1, status: 'done' },
    });
    await prisma.contentDraft.create({
      data: {
        bookVersionId: versionId,
        kind: 'summary_write',
        status: 'ready',
        language: 'en',
        operationId: op.id,
        data: { items: [{ target: 'full', text: 'PROPOSAL OF THE SUMMARY RUN' }] },
      },
    });
    const started = await start(versionId, { targets: [FULL] }).expect(202);
    const run = started.body as Run;
    expect(run.status).toBe('ready');
    expect(run.items).toEqual([
      expect.objectContaining({ outcome: 'building', before: SAVED_FULL }),
    ]);
    await drain();
    const [author] = callsOf('text_revise_write');
    expect(textOf(author.body)).toContain('In winter the river freezes over.');
    expect(textOf(author.body)).not.toContain('PROPOSAL OF THE SUMMARY RUN');
    expect(textOf(author.body)).toContain(KEY);
    expect(callsOf('text_revise_review')).toHaveLength(1);
    const ready = await runOf(versionId, run.id);
    expect(ready.items[0]).toMatchObject({
      outcome: 'proposed',
      verdict: 'ok',
      after: REVISED_FULL,
    });
    const keyOf = (c: Item['coverageAfter']) => c?.keywords.find((k) => k.phrase === KEY);
    expect(keyOf(ready.items[0].coverageAfter)).toMatchObject({ found: true });
    expect(keyOf(ready.items[0].coverageBefore)).toMatchObject({ found: false });
    // До «Accept» поле версии прежнее.
    expect((await summaryOf(versionId)).summary).toBe(SAVED_FULL);
    // Цель ждёт решения: вторая правка того же текста - 409 и на старте, и в оценке (Q4).
    expect((await start(versionId, { targets: [FULL], remark: 'x' }).expect(409)).body.code).toBe(
      'TEXT_REVISE_TARGET_BUSY',
    );
    expect(
      (
        await auth(http().post(`${base(versionId)}/estimate`))
          .send({ targets: [FULL], remark: 'x' })
          .expect(409)
      ).body.code,
    ).toBe('TEXT_REVISE_TARGET_BUSY');
    expect((await runOf(versionId, run.id)).items).toHaveLength(1);

    const accepted = await accept(ready, 0, { expectedPrint: ready.items[0].print }).expect(200);
    expect(accepted.body.items[0].outcome).toBe('accepted');
    expect((await summaryOf(versionId)).summary).toBe(REVISED_FULL);
    // Неопубликованная версия: вклад модели отмечен, «прочитано» - нет (спросит публикация).
    const marks = await marksOf(versionId);
    expect(marks.summaryAutoTextAt).not.toBeNull();
    expect(marks.summaryReadAt).toBeNull();
    // Покрытие пересчитано: ключ взят.
    let usage: unknown = null;
    for (let i = 0; i < 50; i++) {
      const row = await prisma.seoKeyword.findFirstOrThrow({
        where: { core: { bookVersionId: versionId }, phrase: KEY },
      });
      usage = row.usage;
      if ((usage as { found?: boolean } | null)?.found === true) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(usage).toMatchObject({ found: true });
    // Второй раз - уже не предложение.
    expect((await accept(ready, 0, {}).expect(409)).body.code).toBe(
      'TEXT_REVISE_ITEM_NOT_PROPOSED',
    );
  });

  it('a published version: Accept without readConfirmed - 409, with it - the read mark; the field is untouched until then', async () => {
    const versionId = await versionWithSummary({ status: 'published' });
    const run = (await start(versionId, { targets: [FULL] }).expect(202)).body as Run;
    await drain();
    const ready = await runOf(versionId, run.id);
    const print = ready.items[0].print;
    for (const body of [{}, { readConfirmed: true }, { expectedPrint: print }]) {
      expect((await accept(ready, 0, body).expect(409)).body.code).toBe('AUTO_TEXT_READ_REQUIRED');
    }
    expect((await summaryOf(versionId)).summary).toBe(SAVED_FULL);
    await accept(ready, 0, { readConfirmed: true, expectedPrint: print }).expect(200);
    expect((await summaryOf(versionId)).summary).toBe(REVISED_FULL);
    const marks = await marksOf(versionId);
    expect(marks.summaryReadAt).not.toBeNull();
    expect(marks.summaryReadAt).toEqual(marks.summaryAutoTextAt);
    expect(marks.summaryReadById).not.toBeNull();
  });

  it('a manual edit after the start - Accept is 409 SUMMARY_FIELD_CHANGED with current, the revision becomes stale', async () => {
    const versionId = await versionWithSummary();
    const run = (await start(versionId, { targets: [FULL] }).expect(202)).body as Run;
    await drain();
    await auth(http().put(`/versions/${versionId}/summary`))
      .send({ summary: '<p>Editor wrote this.</p>' })
      .expect(200);
    const ready = await runOf(versionId, run.id);
    const refused = await accept(ready, 0, {}).expect(409);
    expect(refused.body).toMatchObject({ code: 'SUMMARY_FIELD_CHANGED' });
    expect(refused.body.current.text).toContain('Editor wrote this.');
    expect((await summaryOf(versionId)).summary).toContain('Editor wrote this.');
    expect((await runOf(versionId, run.id)).items[0].outcome).toBe('stale');
  });

  it('STYLE_POOR after the redo - the target fails with the reason, the text is untouched', async () => {
    const versionId = await versionWithSummary();
    answer = (name) => (name === 'text_revise_review' ? STYLE_POOR : defaultAnswer(name));
    const run = (await start(versionId, { targets: [FULL] }).expect(202)).body as Run;
    await drain();
    expect(callsOf('text_revise_write')).toHaveLength(2);
    expect(textOf(callsOf('text_revise_write')[1].body)).toContain('PREVIOUS_ANSWER');
    const done = await runOf(versionId, run.id);
    expect(done.items[0]).toMatchObject({ outcome: 'failed', failedReason: 'STYLE_POOR' });
    expect((await summaryOf(versionId)).summary).toBe(SAVED_FULL);
    expect((await accept(done, 0, {}).expect(409)).body.code).toBe('TEXT_REVISE_ITEM_NOT_PROPOSED');
  });

  it('two starts - one row with two targets, each with its own operation and its own proposal; the 201st target - 409; accept-all - 409', async () => {
    const versionId = await versionWithSummary();
    const brief = [0, 2, 4].map((i) => `<p>${FILLER[i]} ${FILLER[i + 1]}</p>`).join('');
    const revisedBrief = brief.replace('On day 1 she walks', 'On day 1 Anna walks');
    await prisma.bookSummary.update({
      where: { bookVersionId: versionId },
      data: { brief, briefHasText: true },
    });
    // Ответ автора - по тексту цели в запросе: у полного первая фраза своя.
    answer = (name, body) =>
      name === 'text_revise_write'
        ? { text: textOf(body).includes('old town') ? REVISED_FULL : revisedBrief }
        : defaultAnswer(name);
    const [a, b] = await Promise.all([
      start(versionId, { targets: [FULL] }),
      start(versionId, { targets: [{ kind: 'summary', part: 'brief' }] }),
    ]);
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(a.body.id).toBe(b.body.id);
    const rows = await prisma.contentDraft.findMany({
      where: { bookVersionId: versionId, kind: 'text_revise' },
      take: 5,
    });
    expect(rows).toHaveLength(1);
    const run = await runOf(versionId, rows[0].id);
    expect(run.items).toHaveLength(2);
    expect(new Set(run.items.map((i) => i.operationId)).size).toBe(2);
    expect(rows[0].operationId).toBe(run.items[0].operationId);
    // Шаг второй цели (index 1, не первая операция строки) находит свою цель и доводит её.
    await drain();
    const done = await runOf(versionId, run.id);
    expect(done.items.map((i) => i.outcome)).toEqual(['proposed', 'proposed']);
    for (const it of done.items) {
      expect(it.after).toBe(it.target.part === 'full' ? REVISED_FULL : revisedBrief);
    }
    expect(new Set(done.items.map((i) => i.target.part))).toEqual(new Set(['full', 'brief']));

    // Строка на 200 целей: ещё одна цель - 409, строка не меняется.
    const data = rows[0].data as { items: unknown[] };
    const full = Array.from({ length: 200 }, (_, i) => data.items[i % 2]);
    await prisma.contentDraft.update({
      where: { id: rows[0].id },
      data: { data: { items: full } as never },
    });
    const over = await start(versionId, { targets: [FULL] }).expect(409);
    expect(over.body.code).toBe('TEXT_REVISE_ROW_FULL');

    const all = await auth(http().post(`/admin/content-drafts/${run.id}/accept-all`))
      .send({})
      .expect(409);
    expect(all.body.code).toBe('TEXT_REVISE_ONE_BY_ONE');
    // «Regenerate» правки нет.
    await auth(http().post(`/admin/content-drafts/${run.id}/items/0/regenerate`))
      .send({})
      .expect(404);
  });

  it('400 TEXT_REVISE_NOTHING_TO_DO: a section without a remark, a version without a core; with a remark they go on; Accept writes that section only, its reader chapter kept', async () => {
    const versionId = await versionWithSummary({ core: false });
    await prisma.chapter.createMany({
      data: [2, 3].map((number) => ({
        bookVersionId: versionId,
        number,
        title: `Ch ${number}`,
        content: `<p>Anna in chapter ${number}.</p>`,
      })),
    });
    await prisma.bookSummarySection.createMany({
      data: [
        {
          bookVersionId: versionId,
          number: 1,
          title: 'One',
          text: '<p>First.</p>',
          readerChapter: 1,
        },
        {
          bookVersionId: versionId,
          number: 2,
          title: 'Two',
          text: '<p>Section.</p>',
          readerChapter: 3,
        },
      ],
    });
    const section = { kind: 'summary', part: 'section', number: 2 };
    const noKeys = await start(versionId, { targets: [section] }).expect(400);
    expect(noKeys.body).toMatchObject({
      code: 'TEXT_REVISE_NOTHING_TO_DO',
      reason: 'no_keys_for_target',
    });
    const noCore = await start(versionId, { targets: [FULL] }).expect(400);
    expect(noCore.body).toMatchObject({ reason: 'no_seo_core' });
    const unknown = await start(versionId, {
      targets: [{ kind: 'analysis', block: 'sources' }],
    }).expect(400);
    expect(unknown.body.code).toBe('TEXT_REVISE_TARGET_UNKNOWN');
    await start(versionId, {
      targets: [{ kind: 'summary', part: 'section', number: 5 }],
      remark: 'x',
    }).expect(409);
    answer = (name) =>
      name === 'text_revise_write' ? { text: '<p>Section, shorter.</p>' } : defaultAnswer(name);
    const run = (
      await start(versionId, { targets: [section], remark: 'Make it clearer' }).expect(202)
    ).body as Run;
    await drain();
    const [author] = callsOf('text_revise_write');
    expect(textOf(author.body)).toContain('Make it clearer');
    // Раздел ключей не получает никогда.
    expect(textOf(author.body)).not.toContain('SEO_KEYWORDS');
    const ready = await runOf(versionId, run.id);
    expect(ready.items[0].outcome).toBe('proposed');
    // «Accept» раздела - одна транзакция: сбой итога после записи раздела откатывает и раздел.
    await withFailingOutcome(async () => {
      await accept(ready, 0, { expectedPrint: ready.items[0].print }).expect(500);
    });
    const kept = await prisma.bookSummarySection.findUniqueOrThrow({
      where: { bookVersionId_number: { bookVersionId: versionId, number: 2 } },
    });
    expect(kept.text).toBe('<p>Section.</p>');
    expect((await runOf(versionId, run.id)).items[0].outcome).toBe('proposed');
    await accept(ready, 0, { expectedPrint: ready.items[0].print }).expect(200);
    const sections = await prisma.bookSummarySection.findMany({
      where: { bookVersionId: versionId },
      orderBy: { number: 'asc' },
      select: { number: true, title: true, text: true, readerChapter: true },
    });
    // Текст лёг в раздел 2; его заголовок и глава читалки прежние, раздел 1 не тронут.
    expect(sections).toEqual([
      { number: 1, title: 'One', text: '<p>First.</p>', readerChapter: 1 },
      { number: 2, title: 'Two', text: '<p>Section, shorter.</p>', readerChapter: 3 },
    ]);
    const summary = await summaryOf(versionId);
    expect([summary.summary, summary.brief]).toEqual([SAVED_FULL, null]);
  });

  it('«Very short»: Accept writes the brief field only; the full summary is untouched', async () => {
    const versionId = await versionWithSummary({ core: false });
    const para = (i: number) => `<p>${FILLER[i]} ${FILLER[i + 1]}</p>`;
    const brief = [0, 2, 4].map(para).join('');
    await prisma.bookSummary.update({
      where: { bookVersionId: versionId },
      data: { brief, briefHasText: true },
    });
    const revised = brief.replace('On day 1 she walks', 'On day 1 Anna walks');
    answer = (name) => (name === 'text_revise_write' ? { text: revised } : defaultAnswer(name));
    const run = (
      await start(versionId, {
        targets: [{ kind: 'summary', part: 'brief' }],
        remark: 'Name her',
      }).expect(202)
    ).body as Run;
    await drain();
    const ready = await runOf(versionId, run.id);
    expect(ready.items[0]).toMatchObject({ outcome: 'proposed', after: revised });
    // Полного с текстом не стало - «Очень кратко» не принимается: 409, поле и предложение прежние.
    await prisma.bookSummary.update({
      where: { bookVersionId: versionId },
      data: { hasText: false },
    });
    const unfinished = await accept(ready, 0, { expectedPrint: ready.items[0].print }).expect(409);
    expect(unfinished.body.code).toBe('SUMMARY_FULL_UNFINISHED');
    expect((await summaryOf(versionId)).brief).toBe(brief);
    expect((await runOf(versionId, run.id)).items[0].outcome).toBe('proposed');
    await prisma.bookSummary.update({
      where: { bookVersionId: versionId },
      data: { hasText: true },
    });
    await accept(ready, 0, { expectedPrint: ready.items[0].print }).expect(200);
    const summary = await summaryOf(versionId);
    expect(summary.brief).toBe(revised);
    expect(summary.summary).toBe(SAVED_FULL);
  });

  it('Accept is one transaction: a failure after the text is written leaves the field and the proposal as they were', async () => {
    const versionId = await versionWithSummary();
    const run = (await start(versionId, { targets: [FULL] }).expect(202)).body as Run;
    await drain();
    const ready = await runOf(versionId, run.id);
    await withFailingOutcome(async () => {
      await accept(ready, 0, { expectedPrint: ready.items[0].print }).expect(500);
    });
    expect((await summaryOf(versionId)).summary).toBe(SAVED_FULL);
    expect((await marksOf(versionId)).summaryAutoTextAt).toBeNull();
    expect((await runOf(versionId, run.id)).items[0].outcome).toBe('proposed');
    // Сбой прошёл - то же предложение принимается.
    await accept(ready, 0, { expectedPrint: ready.items[0].print }).expect(200);
    expect((await summaryOf(versionId)).summary).toBe(REVISED_FULL);
  });

  it('an analysis block: the proposal is written by saveGuarded on Accept; a change of the block after the start - 409 ANALYSIS_BLOCK_CHANGED', async () => {
    const versionId = await versionWithSummary();
    const core = await prisma.seoCore.findUniqueOrThrow({ where: { bookVersionId: versionId } });
    await prisma.seoKeyword.create({
      data: {
        coreId: core.id,
        phrase: 'river of memory',
        normalized: 'river of memory',
        target: 'analysis',
        intent: 'find',
        origin: 'manual',
        volume: 50,
        usage: { found: false, exact: 0, primary: true, checkedAt: new Date().toISOString() },
      },
    });
    const saved = ['The book is about loss.', ...FILLER, 'Only the river stays the same.'].join(
      ' ',
    );
    const revised = saved.replace(
      'Only the river stays the same.',
      'Only the river of memory stays the same.',
    );
    await prisma.bookAnalysis.create({ data: { bookVersionId: versionId, mainIdea: saved } });
    answer = (name) =>
      name === 'text_revise_write' ? { value: JSON.stringify(revised) } : defaultAnswer(name);
    const target = { kind: 'analysis', block: 'mainIdea' };
    // Повтор цели в одном запросе - 400 (Q4).
    const twice = await start(versionId, { targets: [target, target] }).expect(400);
    expect(twice.body.code).toBe('TEXT_REVISE_TARGET_UNKNOWN');
    const run = (await start(versionId, { targets: [target] }).expect(202)).body as Run;
    await drain();
    // Вторая правка того же блока о том же тексте - копией цели в строке (старт её не даёт, Q4).
    const row = await prisma.contentDraft.findUniqueOrThrow({ where: { id: run.id } });
    const [first] = (row.data as { items: unknown[] }).items;
    await prisma.contentDraft.update({
      where: { id: run.id },
      data: { data: { items: [first, first] } as never },
    });
    const ready = await runOf(versionId, run.id);
    expect(ready.items.map((i) => i.outcome)).toEqual(['proposed', 'proposed']);
    // Анализ отказал в записи (проверка ссылок - 400) - 409 ANALYSIS_WRITE_REFUSED с ошибками.
    const analyses = app.get(BookAnalysisService);
    const refusing = jest
      .spyOn(analyses, 'saveGuarded')
      .mockRejectedValueOnce(new BadRequestException({ message: ['a reference does not fit'] }));
    try {
      const refused = await accept(ready, 0, { expectedPrint: ready.items[0].print }).expect(409);
      expect(refused.body).toMatchObject({
        code: 'ANALYSIS_WRITE_REFUSED',
        errors: ['a reference does not fit'],
      });
    } finally {
      refusing.mockRestore();
    }
    // «Accept» анализа - одна транзакция: сбой итога после записи блока откатывает и блок.
    await withFailingOutcome(async () => {
      await accept(ready, 0, { expectedPrint: ready.items[0].print }).expect(500);
    });
    const untouched = await prisma.bookAnalysis.findUniqueOrThrow({
      where: { bookVersionId: versionId },
    });
    expect(untouched.mainIdea).toBe(saved);
    expect((await runOf(versionId, run.id)).items[0].outcome).toBe('proposed');
    await accept(ready, 0, { expectedPrint: ready.items[0].print }).expect(200);
    const analysis = await prisma.bookAnalysis.findUniqueOrThrow({
      where: { bookVersionId: versionId },
    });
    expect(analysis.mainIdea).toBe(revised);
    // Вторая правка того же блока - о тексте, которого уже нет.
    const second = await accept(ready, 1, {}).expect(409);
    expect(second.body).toMatchObject({ code: 'ANALYSIS_BLOCK_CHANGED', current: revised });
    expect((await runOf(versionId, run.id)).items[1].outcome).toBe('stale');
  });
});
