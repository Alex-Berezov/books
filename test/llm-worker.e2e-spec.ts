import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ServiceUnavailableException } from '@nestjs/common';
import { LlmTask, Prisma } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { LLM_BUDGET_ID, LlmBudgetService } from '../src/modules/llm/llm-budget.service';
import { LlmError } from '../src/modules/llm/llm.errors';
import { OpenRouterClient } from '../src/modules/llm/openrouter.client';
import { LlmTaskHandlerRegistry } from '../src/modules/llm-worker/llm-task-handler.registry';
import { LlmTaskService, pairKeyOf } from '../src/modules/llm-worker/llm-task.service';
import {
  LlmTaskContext,
  LlmTaskStepResult,
  TRANSLATION_RETRY_KIND,
} from '../src/modules/llm-worker/llm-task.types';
import { LlmWorkerService } from '../src/modules/llm-worker/llm-worker.service';
import { utcTimestamp } from '../src/shared/prisma/utc-timestamp';
import { SUMMARY_WRITE_TASK_KIND } from '../src/modules/translation/summary-write/summary-write.constants';

/**
 * F05-1w: фоновый исполнитель на Postgres. Захват, аренда, токен владельца и переходы операции
 * проверяются на настоящей базе: гонки двух захватов и условие по токену на моках не видны.
 * Таймер исполнителя в e2e не заведён (ключа нет - `DISABLED`, Р25), проходы зовутся руками.
 * Время аренды - время JS, поэтому подделывается только `Date`, а не таймеры пула `pg`.
 */
describe('LLM worker (e2e)', () => {
  const KIND = 'e2e_worker_kind';
  const FAKE_KEY = 'sk-or-e2e-fake-key';

  let app: INestApplication;
  let prisma: PrismaService;
  let tasks: LlmTaskService;
  let worker: LlmWorkerService;
  let budget: LlmBudgetService;
  let client: OpenRouterClient;

  let step: (task: LlmTask, ctx: LlmTaskContext) => Promise<LlmTaskStepResult>;
  const onFailed = jest.fn<Promise<void>, [LlmTask, string]>(() => Promise.resolve());

  const fakeDateOnly = () =>
    jest.useFakeTimers({
      doNotFake: [
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'queueMicrotask',
        'hrtime',
        'performance',
      ],
    });
  const advance = (ms: number) => jest.setSystemTime(Date.now() + ms);

  const operation = (status: 'active' | 'paused' = 'active') =>
    prisma.llmOperation.create({
      data: { kind: 'translation_run', limitUsd: new Prisma.Decimal(10), status },
    });

  const enqueue = (operationId: string, over: { kind?: string; pairKey?: string | null } = {}) =>
    tasks.enqueue({ kind: over.kind ?? KIND, operationId, pairKey: over.pairKey ?? null });

  const taskOf = (id: string) => prisma.llmTask.findUniqueOrThrow({ where: { id } });

  const created = async (operationId: string, pairKey: string | null = null) => {
    const result = await enqueue(operationId, { pairKey });
    if (!result.created) throw new Error('expected a new task');
    return result.task;
  };

  beforeAll(async () => {
    process.env.OPENROUTER_API_KEY = '';
    process.env.TRANSLATION_WORKER_POLL_MS = '50';
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    tasks = app.get(LlmTaskService);
    worker = app.get(LlmWorkerService);
    budget = app.get(LlmBudgetService);
    client = app.get(OpenRouterClient, { strict: false });
    app.get(LlmTaskHandlerRegistry).register(KIND, {
      run: (task, ctx) => step(task, ctx),
      onFailed: (task, reason) => onFailed(task, reason),
    });
  });

  beforeEach(() => {
    step = () => Promise.resolve({ kind: 'done' });
    onFailed.mockClear();
  });

  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    process.env.OPENROUTER_API_KEY = '';
    // Хвосты теста не должны достаться захвату следующего.
    await prisma.llmTask.updateMany({
      where: { status: { in: ['pending', 'running'] } },
      data: { status: 'cancelled' },
    });
  });

  afterAll(async () => {
    await prisma.llmBudget.update({
      where: { id: LLM_BUDGET_ID },
      data: { ceilingUsd: 100, reservedUsd: 0, spentUsd: 0 },
    });
    delete process.env.TRANSLATION_WORKER_POLL_MS;
    await app.close();
  });

  describe('claim and lease', () => {
    // Аренда по виду задачи одним UPDATE с `CASE` (решения арбитра `F06 | F06-1`, В3, В4): задача
    // хода пересказа - от своих этапов (600 с у полного → 1200 с), прочие - от ничьих (420 с → 840 с).
    it('one claim over two kinds writes the lease of each task by its kind', async () => {
      fakeDateOnly();
      const op = await operation();
      const summary = await enqueue(op.id, { kind: SUMMARY_WRITE_TASK_KIND });
      const other = await enqueue(op.id);
      if (!summary.created || !other.created) throw new Error('expected new tasks');
      const now = Date.now();
      const first = await tasks.claim([KIND, SUMMARY_WRITE_TASK_KIND], 'owner-a');
      const second = await tasks.claim([KIND, SUMMARY_WRITE_TASK_KIND], 'owner-b');
      expect([first?.id, second?.id].sort()).toEqual([summary.task.id, other.task.id].sort());
      const leaseOf = async (id: string) => (await taskOf(id)).leaseUntil!.getTime() - now;
      expect(tasks.leaseMs(SUMMARY_WRITE_TASK_KIND)).toBe(1_200_000);
      expect(tasks.leaseMs(KIND)).toBe(840_000);
      expect(await leaseOf(summary.task.id)).toBe(1_200_000);
      expect(await leaseOf(other.task.id)).toBe(840_000);
    });

    it('two workers racing for one task: exactly one claims it', async () => {
      const op = await operation();
      const ids = await Promise.all(Array.from({ length: 5 }, () => created(op.id)));

      const claims = await Promise.all(
        Array.from({ length: 12 }, (_, i) => tasks.claim([KIND], `owner-${i}`)),
      );
      const won = claims.filter((t): t is LlmTask => t !== null).map((t) => t.id);

      // Ни одна задача не досталась двоим. Сколько захватов выиграли - зависит от того, чей
      // кандидат успел уйти конкуренту (`SKIP LOCKED`): проигравший вернёт `null` и опросит снова.
      expect(new Set(won).size).toBe(won.length);
      expect(won.length).toBeGreaterThan(0);
      const rows = await prisma.llmTask.findMany({ where: { operationId: op.id } });
      const running = rows.filter((r) => r.status === 'running');
      expect(running.map((r) => r.id).sort()).toEqual([...won].sort());
      expect(running.every((r) => r.attempt === 1)).toBe(true);
      expect(new Set(running.map((r) => r.ownerToken)).size).toBe(running.length);
      expect(ids).toHaveLength(5);
    });

    it('an expired lease goes to the second worker, and the first one can no longer write', async () => {
      fakeDateOnly();
      const op = await operation();
      const task = await created(op.id);

      const first = await tasks.claim([KIND], 'first');
      expect(first?.id).toBe(task.id);
      expect(await tasks.claim([KIND], 'second')).toBeNull();

      advance(tasks.leaseMs(KIND) + 1);
      const second = await tasks.claim([KIND], 'second');
      expect(second?.id).toBe(task.id);

      expect(await tasks.finish(first as LlmTask, 'first', { kind: 'done' })).toBe(false);
      await expect(tasks.renewLease(task.id, KIND, 'first')).rejects.toThrow(/lease lost/);
      const row = await taskOf(task.id);
      expect(row).toMatchObject({ status: 'running', ownerToken: 'second', attempt: 2 });
    });

    it('a three-attempt call longer than two timeouts keeps the task: the lease is renewed before each attempt', async () => {
      fakeDateOnly();
      process.env.OPENROUTER_API_KEY = FAKE_KEY;
      const op = await operation();
      const task = await created(op.id);
      const claimed = (await tasks.claim([KIND], 'owner')) as LlmTask;
      const timeout = tasks.leaseMs(KIND) / 2;
      const competitor: Array<LlmTask | null> = [];
      let n = 0;

      jest.spyOn(client as unknown as { sleep: () => Promise<void> }, 'sleep').mockResolvedValue();
      jest.spyOn(global, 'fetch').mockImplementation(async () => {
        // Каждая попытка «длится» почти таймаут: за три попытки проходит больше двух таймаутов.
        advance(timeout - 1);
        competitor.push(await tasks.claim([KIND], `competitor-${n}`));
        n += 1;
        if (n < 3) return new Response('{}', { status: 500 });
        return new Response(
          JSON.stringify({
            model: 'a/priced',
            choices: [{ message: { content: 'ok' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.000001 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      await client.chat({
        operationId: op.id,
        stage: 'e2e_worker_stage',
        models: [
          {
            id: 'a/priced',
            inputPrice: new Prisma.Decimal('0.000001'),
            outputPrice: new Prisma.Decimal('0.000001'),
            structuredOutputs: false,
          },
        ],
        messages: [{ role: 'user', content: 'x' }],
        temperature: null,
        maxTokens: 10,
        beforeAttempt: () => tasks.renewLease(task.id, KIND, 'owner'),
        taskId: task.id,
      });

      expect(n).toBe(3);
      expect(competitor).toEqual([null, null, null]);
      expect(await tasks.finish(claimed, 'owner', { kind: 'done' })).toBe(true);
      // Каждая попытка записана со ссылкой на задачу.
      expect(await prisma.llmCall.count({ where: { taskId: task.id } })).toBe(3);
    });

    it('a sixth claim in a row after lost leases fails the task with TOO_MANY_ATTEMPTS and tells the handler once', async () => {
      fakeDateOnly();
      const op = await operation();
      const task = await created(op.id);
      const run = jest.fn(() => Promise.resolve<LlmTaskStepResult>({ kind: 'done' }));
      step = run;

      for (let i = 0; i < 5; i++) {
        expect((await tasks.claim([KIND], `lost-${i}`))?.id).toBe(task.id);
        advance(tasks.leaseMs(KIND) + 1);
      }
      await worker.runOnce();

      expect(run).not.toHaveBeenCalled();
      expect(onFailed).toHaveBeenCalledTimes(1);
      expect(onFailed).toHaveBeenCalledWith(
        expect.objectContaining({ id: task.id }),
        'TOO_MANY_ATTEMPTS',
      );
      expect(await taskOf(task.id)).toMatchObject({
        status: 'failed',
        lastError: 'TOO_MANY_ATTEMPTS',
      });
    });

    it('the fifth claim in a row still runs the step: the limit is "more than five"', async () => {
      fakeDateOnly();
      const op = await operation();
      const task = await created(op.id);
      const run = jest.fn(() => Promise.resolve<LlmTaskStepResult>({ kind: 'done' }));
      step = run;

      for (let i = 0; i < 4; i++) {
        await tasks.claim([KIND], `lost-${i}`);
        advance(tasks.leaseMs(KIND) + 1);
      }
      await worker.runOnce();

      expect(run).toHaveBeenCalledTimes(1);
      expect((await taskOf(task.id)).status).toBe('done');
    });

    it('forty steps through continue do not hit the attempt limit', async () => {
      const op = await operation();
      const task = await created(op.id, pairKeyOf(op.id, 'ru'));
      let steps = 0;
      step = () => {
        steps += 1;
        return Promise.resolve(steps < 40 ? { kind: 'continue' } : { kind: 'done' });
      };

      for (let i = 0; i < 40; i++) await worker.runOnce();

      expect(steps).toBe(40);
      expect(onFailed).not.toHaveBeenCalled();
      expect(await taskOf(task.id)).toMatchObject({ status: 'done', attempt: 0 });
      // `continue` - та же строка: на пару одна задача за всё время.
      expect(await prisma.llmTask.count({ where: { operationId: op.id } })).toBe(1);
    });

    it('no registered kinds: nothing is claimed and no query is broken', async () => {
      const op = await operation();
      const task = await created(op.id);
      expect(await tasks.claim([], 'owner')).toBeNull();
      expect((await taskOf(task.id)).status).toBe('pending');
      expect(await tasks.countUnknownKinds([])).toBeGreaterThan(0);
    });

    it('wait re-checks its condition on the next claim and passes once it holds', async () => {
      fakeDateOnly();
      const op = await operation();
      const task = await created(op.id);
      let ready = false;
      const run = jest.fn(() =>
        Promise.resolve<LlmTaskStepResult>(
          ready ? { kind: 'done' } : { kind: 'wait', reason: 'dossier' },
        ),
      );
      step = run;

      await worker.runOnce();
      // Причина ожидания видна в строке задачи.
      expect(await taskOf(task.id)).toMatchObject({
        status: 'pending',
        attempt: 0,
        lastError: 'dossier',
      });
      expect(await tasks.claim([KIND], 'too-early')).toBeNull();

      ready = true;
      advance(10_001);
      await worker.runOnce();

      expect(run).toHaveBeenCalledTimes(2);
      expect((await taskOf(task.id)).status).toBe('done');
    });

    it('a task of a kind without a handler stays pending and untouched', async () => {
      const op = await operation();
      const result = await enqueue(op.id, { kind: 'e2e_unknown_kind' });

      await worker.runOnce();

      const row = await taskOf(result.created ? result.task.id : result.holder.id);
      expect(row).toMatchObject({ status: 'pending', attempt: 0, ownerToken: null });
      expect(
        await tasks.countUnknownKinds(app.get(LlmTaskHandlerRegistry).kinds()),
      ).toBeGreaterThan(0);
    });
  });

  describe('one unfinished task per pair (Р1)', () => {
    it('a second unfinished task on the same pair is not created', async () => {
      const op = await operation();
      const pairKey = pairKeyOf(op.id, 'fr');
      const first = await created(op.id, pairKey);
      await tasks.claim([KIND], 'owner');

      const second = await enqueue(op.id, { pairKey });

      expect(second).toMatchObject({ created: false, holder: { id: first.id, status: 'running' } });
      expect(await prisma.llmTask.count({ where: { pairKey } })).toBe(1);
    });

    it('once the pair task is finished, the pair takes a new one', async () => {
      const op = await operation();
      const pairKey = pairKeyOf(op.id, 'es');
      await created(op.id, pairKey);
      await worker.runOnce();

      expect((await enqueue(op.id, { pairKey })).created).toBe(true);
    });
  });

  describe('pause, cancel, resume (Р19)', () => {
    it('a task of a paused operation is not claimed', async () => {
      const op = await operation('paused');
      await created(op.id);
      expect(await tasks.claim([KIND], 'owner')).toBeNull();
    });

    it('pause cancels pending tasks in the same transaction', async () => {
      const op = await operation();
      const task = await created(op.id);

      expect(await tasks.pauseOperation(op.id, 'LIMIT_REACHED')).toBe(true);

      expect((await taskOf(task.id)).status).toBe('cancelled');
      expect(await prisma.llmOperation.findUnique({ where: { id: op.id } })).toMatchObject({
        status: 'paused',
        pauseReason: 'LIMIT_REACHED',
      });
    });

    it('cancel cancels pending tasks too', async () => {
      const op = await operation();
      const task = await created(op.id);
      expect(await tasks.cancelOperation(op.id)).toBe(true);
      expect((await taskOf(task.id)).status).toBe('cancelled');
    });

    it('a running step finishes as cancelled when its operation is no longer active', async () => {
      const op = await operation();
      const task = await created(op.id, pairKeyOf(op.id, 'pt'));
      const claimed = (await tasks.claim([KIND], 'owner')) as LlmTask;

      await tasks.pauseOperation(op.id, 'STEP_FAILED');
      expect((await taskOf(task.id)).status).toBe('running');

      expect(await tasks.finish(claimed, 'owner', { kind: 'continue' })).toBe(true);
      expect((await taskOf(task.id)).status).toBe('cancelled');
    });

    it('resume right after pause while the step is running: success without a second task', async () => {
      const op = await operation();
      const pairKey = pairKeyOf(op.id, 'en');
      const task = await created(op.id, pairKey);
      const claimed = (await tasks.claim([KIND], 'owner')) as LlmTask;
      await tasks.pauseOperation(op.id, 'LIMIT_REACHED');

      const [resumed] = await tasks.resumeOperation(op.id, [
        {
          kind: KIND,
          operationId: op.id,
          pairKey,
        },
      ]);

      expect(resumed).toMatchObject({ created: false, holder: { id: task.id } });
      expect(await prisma.llmTask.count({ where: { pairKey } })).toBe(1);
      expect((await prisma.llmOperation.findUniqueOrThrow({ where: { id: op.id } })).status).toBe(
        'active',
      );
      // Шаг доделан при активной операции - следующий шаг той же строкой.
      await tasks.finish(claimed, 'owner', { kind: 'continue' });
      expect((await taskOf(task.id)).status).toBe('pending');
    });

    it('a step finishing while resume is in flight waits for it: the pair keeps its task (L-019)', async () => {
      const op = await operation();
      const pairKey = pairKeyOf(op.id, 'en');
      const task = await created(op.id, pairKey);
      const claimed = (await tasks.claim([KIND], 'owner')) as LlmTask;
      await tasks.pauseOperation(op.id, 'LIMIT_REACHED');

      // «Продолжить» держит строку операции незакоммиченной, пока шаг пытается завершиться.
      const finishing: { done?: Promise<boolean> } = {};
      let settledEarly = false;
      await prisma.$transaction(
        async (tx) => {
          await tx.llmOperation.update({ where: { id: op.id }, data: { status: 'active' } });
          finishing.done = tasks.finish(claimed, 'owner', { kind: 'continue' });
          void finishing.done.then(() => (settledEarly = true));
          await new Promise((resolve) => setTimeout(resolve, 300));
        },
        { timeout: 10_000, maxWait: 5_000 },
      );

      expect(settledEarly).toBe(false);
      expect(await finishing.done).toBe(true);
      expect((await taskOf(task.id)).status).toBe('pending');
    });

    it('the orphan cleanup waits for an in-flight resume and keeps the task it took as holder', async () => {
      fakeDateOnly();
      const op = await operation();
      const pairKey = pairKeyOf(op.id, 'fr');
      const task = await created(op.id, pairKey);
      await tasks.claim([KIND], 'dead-owner');
      await tasks.pauseOperation(op.id, 'LIMIT_REACHED');
      advance(tasks.leaseMs(KIND) + 1);

      const cleaning: { done?: Promise<number> } = {};
      await prisma.$transaction(
        async (tx) => {
          await tx.llmOperation.update({ where: { id: op.id }, data: { status: 'active' } });
          cleaning.done = tasks.cancelOrphanedTasks();
          await new Promise((resolve) => setTimeout(resolve, 300));
        },
        { timeout: 10_000, maxWait: 5_000 },
      );

      expect(await cleaning.done).toBe(0);
      expect((await taskOf(task.id)).status).toBe('running');
    });

    it('resume after the step was cancelled inserts the pair task again', async () => {
      const op = await operation();
      const pairKey = pairKeyOf(op.id, 'ru');
      await created(op.id, pairKey);
      await tasks.pauseOperation(op.id, 'LIMIT_REACHED');

      const [resumed] = await tasks.resumeOperation(op.id, [
        {
          kind: KIND,
          operationId: op.id,
          pairKey,
        },
      ]);

      expect(resumed.created).toBe(true);
      expect(await prisma.llmTask.count({ where: { pairKey, status: 'pending' } })).toBe(1);
    });

    it('resume while a chunk retry holds the pair: 409 RETRY_IN_PROGRESS, the operation stays paused', async () => {
      const op = await operation('paused');
      const pairKey = pairKeyOf(op.id, 'fr');
      await enqueue(op.id, { kind: TRANSLATION_RETRY_KIND, pairKey });

      await expect(
        tasks.resumeOperation(op.id, [{ kind: KIND, operationId: op.id, pairKey }]),
      ).rejects.toMatchObject({ status: 409, response: { code: 'RETRY_IN_PROGRESS' } });
      expect((await prisma.llmOperation.findUniqueOrThrow({ where: { id: op.id } })).status).toBe(
        'paused',
      );
    });

    it('resume of several pairs is one transaction: a retry on the second pair leaves no task for the first', async () => {
      const op = await operation('paused');
      const first = pairKeyOf(op.id, 'es');
      const second = pairKeyOf(op.id, 'fr');
      await enqueue(op.id, { kind: TRANSLATION_RETRY_KIND, pairKey: second });

      await expect(
        tasks.resumeOperation(op.id, [
          { kind: KIND, operationId: op.id, pairKey: first },
          { kind: KIND, operationId: op.id, pairKey: second },
        ]),
      ).rejects.toMatchObject({ status: 409, response: { code: 'RETRY_IN_PROGRESS' } });
      expect(await prisma.llmTask.count({ where: { pairKey: first } })).toBe(0);
      expect((await prisma.llmOperation.findUniqueOrThrow({ where: { id: op.id } })).status).toBe(
        'paused',
      );
    });

    it('resume refuses a pause reason of the kind in the same write: no task, the pause stays', async () => {
      const op = await operation('paused');
      await prisma.llmOperation.update({
        where: { id: op.id },
        data: { pauseReason: 'DOSSIER_STALE' },
      });
      const pairKey = pairKeyOf(op.id, 'es');

      await expect(
        tasks.resumeOperation(
          op.id,
          [{ kind: KIND, operationId: op.id, pairKey }],
          undefined,
          undefined,
          ['DOSSIER_STALE'],
        ),
      ).rejects.toMatchObject({ status: 409, response: { code: 'LLM_OPERATION_NOT_RESUMABLE' } });
      await expect(
        tasks.resumeOperation(
          op.id,
          [{ kind: KIND, operationId: op.id, pairKey }],
          new Prisma.Decimal(10),
          undefined,
          ['DOSSIER_STALE'],
        ),
      ).rejects.toMatchObject({ status: 409 });
      expect(await prisma.llmOperation.findUniqueOrThrow({ where: { id: op.id } })).toMatchObject({
        status: 'paused',
        pauseReason: 'DOSSIER_STALE',
      });
      expect(await prisma.llmTask.count({ where: { pairKey } })).toBe(0);
    });

    it('a stop found by a step: pauses an active operation, re-reasons a paused one except kept reasons, writes nothing to a cancelled one', async () => {
      const writes: string[] = [];
      const write = (tag: string) => () => {
        writes.push(tag);
        return Promise.resolve();
      };
      const active = await operation();
      await enqueue(active.id);
      expect(await tasks.stopOrRepause(active.id, 'STEP_FAILED', write('active'))).toBe(true);
      expect(
        await prisma.llmOperation.findUniqueOrThrow({ where: { id: active.id } }),
      ).toMatchObject({
        status: 'paused',
        pauseReason: 'STEP_FAILED',
      });
      expect(
        await prisma.llmTask.count({ where: { operationId: active.id, status: 'pending' } }),
      ).toBe(0);

      const stale = await operation('paused');
      await prisma.llmOperation.update({
        where: { id: stale.id },
        data: { pauseReason: 'DOSSIER_STALE' },
      });
      expect(
        await tasks.stopOrRepause(stale.id, 'NO_COMPLIANT_PROVIDER', write('stale'), [
          'DOSSIER_STALE',
        ]),
      ).toBe(false);
      expect(
        (await prisma.llmOperation.findUniqueOrThrow({ where: { id: stale.id } })).pauseReason,
      ).toBe('DOSSIER_STALE');

      const button = await operation('paused');
      expect(await tasks.stopOrRepause(button.id, 'NO_COMPLIANT_PROVIDER', write('button'))).toBe(
        true,
      );
      expect(
        (await prisma.llmOperation.findUniqueOrThrow({ where: { id: button.id } })).pauseReason,
      ).toBe('NO_COMPLIANT_PROVIDER');

      const cancelled = await operation();
      await tasks.cancelOperation(cancelled.id);
      expect(await tasks.stopOrRepause(cancelled.id, 'DOSSIER_STALE', write('cancelled'))).toBe(
        false,
      );
      expect(writes).toEqual(['active', 'button']);
    });

    it('a stop with a gate: the gate decides under the operation row lock, false keeps the operation running', async () => {
      const writes: string[] = [];
      const write = () => {
        writes.push('write');
        return Promise.resolve();
      };
      const held = await operation();
      expect(
        await tasks.stopOrRepause(held.id, 'DOSSIER_STALE', write, [], () =>
          Promise.resolve(false),
        ),
      ).toBe(false);
      expect((await prisma.llmOperation.findUniqueOrThrow({ where: { id: held.id } })).status).toBe(
        'active',
      );
      const passed = await operation();
      expect(
        await tasks.stopOrRepause(passed.id, 'DOSSIER_STALE', write, [], () =>
          Promise.resolve(true),
        ),
      ).toBe(true);
      expect(
        await prisma.llmOperation.findUniqueOrThrow({ where: { id: passed.id } }),
      ).toMatchObject({ status: 'paused', pauseReason: 'DOSSIER_STALE' });
      expect(writes).toEqual(['write']);
    });

    it('the gate runs only after the operation row lock is taken', async () => {
      const op = await operation();
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered: () => void = () => undefined;
      const inside = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "LlmOperation" WHERE id = ${op.id} FOR UPDATE`;
          entered();
          await held;
        },
        { timeout: 30_000, maxWait: 10_000 },
      );
      await inside;
      let gateRan = false;
      const stopping = tasks.stopOrRepause(
        op.id,
        'DOSSIER_STALE',
        () => Promise.resolve(),
        [],
        () => {
          gateRan = true;
          return Promise.resolve(false);
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      // Пока замок у держателя, решение не принимается: иначе оно не видело бы его коммита.
      expect(gateRan).toBe(false);
      release();
      await holder;
      expect(await stopping).toBe(false);
      expect(gateRan).toBe(true);
    });

    it('a pair held by a task of another operation is an invariant breach, not a success', async () => {
      const other = await operation();
      const op = await operation('paused');
      const pairKey = pairKeyOf(op.id, 'es');
      await created(other.id, pairKey);

      await expect(
        tasks.resumeOperation(op.id, [{ kind: KIND, operationId: op.id, pairKey }]),
      ).rejects.toMatchObject({ status: 500 });
      expect((await prisma.llmOperation.findUniqueOrThrow({ where: { id: op.id } })).status).toBe(
        'paused',
      );
    });

    it('a step stopped mid-call by a pause ends cancelled, not failed (Р19)', async () => {
      process.env.OPENROUTER_API_KEY = FAKE_KEY;
      const op = await operation();
      const task = await created(op.id, pairKeyOf(op.id, 'ru'));
      step = async () => {
        await tasks.pauseOperation(op.id, 'LIMIT_REACHED');
        // Резерв следующего вызова видит операцию не `active`.
        await budget.reserve({
          operationId: op.id,
          stage: 'e2e_worker_stage',
          requestedModel: 'a/priced',
          attempt: 1,
          estimateUsd: new Prisma.Decimal('0.01'),
        });
        return { kind: 'done' };
      };

      await worker.runOnce();

      expect((await taskOf(task.id)).status).toBe('cancelled');
      expect(onFailed).not.toHaveBeenCalled();
    });

    it('release hands a task back as pending without counting the claim', async () => {
      const op = await operation();
      const task = await created(op.id);
      const claimed = (await tasks.claim([KIND], 'owner')) as LlmTask;

      expect(await tasks.release(claimed, 'owner')).toBe(true);
      expect(await taskOf(task.id)).toMatchObject({
        status: 'pending',
        attempt: 0,
        ownerToken: null,
      });
      expect(await tasks.release(claimed, 'owner')).toBe(false); // уже не наша
    });

    it('release does not count the interrupted claim, but keeps the earlier ones', async () => {
      fakeDateOnly();
      const op = await operation();
      const task = await created(op.id);
      await tasks.claim([KIND], 'lost');
      advance(tasks.leaseMs(KIND) + 1);
      const claimed = (await tasks.claim([KIND], 'owner')) as LlmTask;
      expect(claimed.attempt).toBe(2);

      await tasks.release(claimed, 'owner');
      expect((await taskOf(task.id)).attempt).toBe(1);
    });

    it('release of a task of a stopped operation closes it cancelled, freeing the pair', async () => {
      const op = await operation();
      const pairKey = pairKeyOf(op.id, 'es');
      const task = await created(op.id, pairKey);
      const claimed = (await tasks.claim([KIND], 'owner')) as LlmTask;
      await tasks.pauseOperation(op.id, 'LIMIT_REACHED');

      expect(await tasks.release(claimed, 'owner')).toBe(true);
      expect((await taskOf(task.id)).status).toBe('cancelled');
      expect((await tasks.enqueue({ kind: KIND, operationId: op.id, pairKey })).created).toBe(true);
    });

    it('a claim racing a pause takes no lock on the operation: no deadlock (L-019)', async () => {
      const op = await operation();
      const task = await created(op.id);

      // Пауза: строка операции заперта первой, задачи - вторыми (`stopOperation`).
      let claimed: Promise<LlmTask | null> | undefined;
      await prisma.$transaction(
        async (tx) => {
          await tx.llmOperation.update({ where: { id: op.id }, data: { status: 'paused' } });
          claimed = tasks.claim([KIND], 'racer');
          await new Promise((resolve) => setTimeout(resolve, 300));
          await tx.llmTask.updateMany({
            where: { operationId: op.id, status: 'pending' },
            data: { status: 'cancelled' },
          });
        },
        { timeout: 10_000, maxWait: 5_000 },
      );

      // Захват прочитал операцию снимком (ещё `active`) и взял задачу - шаг её доделает
      // и закроет `cancelled` (Р19); главное - обе стороны завершились без 40P01.
      const won = await claimed;
      expect(won?.id).toBe(task.id);
      expect((await taskOf(task.id)).status).toBe('running');
    });

    it('a running task with an expired lease of a stopped operation is closed by the cleanup', async () => {
      fakeDateOnly();
      const op = await operation();
      const pairKey = pairKeyOf(op.id, 'pt');
      const task = await created(op.id, pairKey);
      await tasks.claim([KIND], 'dead-owner');
      await tasks.cancelOperation(op.id);
      expect(await tasks.cancelOrphanedTasks()).toBe(0); // аренда ещё жива

      advance(tasks.leaseMs(KIND) + 1);
      expect(await tasks.cancelOrphanedTasks()).toBe(1);
      expect(await taskOf(task.id)).toMatchObject({ status: 'cancelled', ownerToken: null });
      // Ключ пары свободен.
      const again = await tasks.enqueue({ kind: KIND, operationId: op.id, pairKey });
      expect(again.created).toBe(true);
    });

    it('a cancelled operation cannot be resumed', async () => {
      const op = await operation();
      await tasks.cancelOperation(op.id);
      await expect(
        tasks.resumeOperation(op.id, [{ kind: KIND, operationId: op.id }]),
      ).rejects.toMatchObject({ status: 409, response: { code: 'LLM_OPERATION_NOT_RESUMABLE' } });
    });
  });

  describe('step results', () => {
    it('fail returned by the handler: failed with its reason, onFailed is not called', async () => {
      const op = await operation();
      const task = await created(op.id);
      step = () => Promise.resolve({ kind: 'fail', reason: 'SOURCE_MISSING' });

      await worker.runOnce();

      expect(await taskOf(task.id)).toMatchObject({
        status: 'failed',
        lastError: 'SOURCE_MISSING',
      });
      expect(onFailed).not.toHaveBeenCalled();
    });

    it('wait on an operation that is no longer active ends cancelled', async () => {
      const op = await operation();
      const task = await created(op.id);
      const claimed = (await tasks.claim([KIND], 'owner')) as LlmTask;
      await tasks.cancelOperation(op.id);

      expect(await tasks.finish(claimed, 'owner', { kind: 'wait', reason: 'dossier' })).toBe(true);
      expect((await taskOf(task.id)).status).toBe('cancelled');
    });
  });

  describe('step failures (Р-Ж)', () => {
    it.each<[string, () => Error, string]>([
      ['an LlmError', () => new LlmError('LLM_UNAVAILABLE', 'down'), 'LLM_UNAVAILABLE'],
      [
        'a 503 of the LLM module',
        () => new ServiceUnavailableException({ statusCode: 503, code: 'LLM_DISABLED' }),
        'LLM_DISABLED',
      ],
      ['an unrecognised exception', () => new TypeError('boom'), 'STEP_ERROR'],
    ])('%s fails the step with its code and tells the handler', async (_name, error, code) => {
      const op = await operation();
      const task = await created(op.id);
      step = () => Promise.reject(error());

      await worker.runOnce();

      expect(await taskOf(task.id)).toMatchObject({ status: 'failed', lastError: code });
      expect(onFailed).toHaveBeenCalledTimes(1);
    });

    it('a lost lease inside the step writes nothing', async () => {
      fakeDateOnly();
      const op = await operation();
      const task = await created(op.id);
      step = async (_task, ctx) => {
        advance(tasks.leaseMs(KIND) + 1);
        await tasks.claim([KIND], 'thief');
        await ctx.renewLease();
        return { kind: 'done' };
      };

      await worker.runOnce();

      expect(await taskOf(task.id)).toMatchObject({ status: 'running', ownerToken: 'thief' });
      expect(onFailed).not.toHaveBeenCalled();
    });
  });

  describe('dates in raw SQL', () => {
    it('a session time zone other than UTC does not shift utcTimestamp', async () => {
      const at = new Date('2026-10-21T10:00:00.000Z');
      const [row] = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL TIME ZONE 'Europe/Moscow'`;
        return tx.$queryRaw<Array<{ utc: string }>>`
          SELECT to_char(${utcTimestamp(at)}, 'YYYY-MM-DD"T"HH24:MI:SS') AS "utc"`;
      });
      // Значение - `timestamp` без пояса в UTC, как колонки, которые пишет Prisma.
      expect(row.utc).toBe('2026-10-21T10:00:00');
    });
  });

  describe('stale call cleanup (Р21)', () => {
    // Наборы идут в базе воркера друг за другом: открытая LlmCall, оставленная прошлым набором,
    // попадает в чистку и сдвигает её счёт и бюджет (LEGACY-521). До теста её закрывает та же
    // чистка - с учётом через settle. Строки старше 30 с сначала старятся за порог: иначе строка
    // возрастом чуть меньше 61 с пересекла бы его посреди теста. Строки моложе 30 с за время теста
    // порога не достигнут, и живые вызовы соседа по общей базе такого возраста не трогаются.
    // При базе на воркер (`E2E_WORKERS` >= `maxWorkers`, как в CI) проверки ниже точные; при общей
    // базе (раскладка по кругу) сосед пишет между снимками, и тест нестабилен, как до правки.
    beforeEach(async () => {
      await prisma.llmCall.updateMany({
        where: {
          reserveReleasedAt: null,
          batchId: null,
          startedAt: { lt: new Date(Date.now() - 30_000) },
        },
        data: { startedAt: new Date(Date.now() - 3600 * 1000) },
      });
      await budget.releaseStaleCalls(1_000);
    });

    it('a call stuck for a month is closed too: its age does not overflow durationMs', async () => {
      const op = await operation();
      const { callId } = await budget.reserve({
        operationId: op.id,
        stage: 'e2e_worker_stage',
        requestedModel: 'a/priced',
        attempt: 1,
        estimateUsd: new Prisma.Decimal('0.01'),
      });
      await prisma.llmCall.update({
        where: { id: callId },
        data: { startedAt: new Date(Date.now() - 30 * 24 * 3600 * 1000) },
      });

      expect(await budget.releaseStaleCalls(1_000)).toBeGreaterThanOrEqual(1);
      const call = await prisma.llmCall.findUniqueOrThrow({ where: { id: callId } });
      expect(call).toMatchObject({ errorClass: 'stale', durationMs: 2_147_483_647 });
    });

    // Так же, как пишет Prisma: `Date` процесса, `timestamp` без пояса в UTC.
    const backdate = (callId: string, seconds: number) =>
      prisma.llmCall.update({
        where: { id: callId },
        data: { startedAt: new Date(Date.now() - seconds * 1000) },
      });

    it('does not touch a call before timeout + 60 s, then books fact = reserve', async () => {
      const op = await operation();
      const before = await prisma.llmBudget.findUniqueOrThrow({ where: { id: LLM_BUDGET_ID } });
      const { callId } = await budget.reserve({
        operationId: op.id,
        stage: 'e2e_worker_stage',
        requestedModel: 'a/priced',
        attempt: 1,
        estimateUsd: new Prisma.Decimal('0.25'),
      });

      await backdate(callId, 1 + 55);
      expect(await budget.releaseStaleCalls(1_000)).toBe(0);
      expect(
        (await prisma.llmCall.findUniqueOrThrow({ where: { id: callId } })).reserveReleasedAt,
      ).toBeNull();

      await backdate(callId, 1 + 65);
      expect(await budget.releaseStaleCalls(1_000)).toBe(1);

      const call = await prisma.llmCall.findUniqueOrThrow({ where: { id: callId } });
      expect(call.costUsd?.toString()).toBe('0.25');
      expect(call).toMatchObject({ costEstimated: true, errorClass: 'stale' });
      const after = await prisma.llmBudget.findUniqueOrThrow({ where: { id: LLM_BUDGET_ID } });
      expect(after.spentUsd.sub(before.spentUsd).toString()).toBe('0.25');
      expect(after.reservedUsd.equals(before.reservedUsd)).toBe(true);
      const opRow = await prisma.llmOperation.findUniqueOrThrow({ where: { id: op.id } });
      expect(opRow.spentUsd.toString()).toBe('0.25');
      expect(opRow.reservedUsd.isZero()).toBe(true);
      // Поздний факт живого процесса после чистки не пишет ничего (Р21).
      expect(
        await budget.settle(callId, {
          costUsd: new Prisma.Decimal('0.01'),
          costEstimated: false,
          durationMs: 1,
        }),
      ).toBe(false);
    });

    it('a keyed batch row whose id never got written is closed by the stale cleanup (then: fallback)', async () => {
      const op = await operation();
      const { callId } = await budget.reserve({
        operationId: op.id,
        stage: 'e2e_worker_stage',
        requestedModel: 'a/priced:batch',
        attempt: 1,
        estimateUsd: new Prisma.Decimal('0.25'),
        batchKey: 'key-lost-id',
      });
      await backdate(callId, 24 * 3600);

      expect(await budget.releaseStaleCalls(1_000)).toBeGreaterThanOrEqual(1);
      const call = await prisma.llmCall.findUniqueOrThrow({ where: { id: callId } });
      expect(call).toMatchObject({ errorClass: 'stale', batchId: null, batchKey: 'key-lost-id' });
      expect(call.reserveReleasedAt).not.toBeNull();
      // Повтор шага найдёт закрытую строку по ключу - и пойдёт к запасной, а не ждать.
      expect(await budget.findBatchCall(op.id, 'key-lost-id')).toMatchObject({
        id: callId,
        errorClass: 'stale',
      });
    });

    it('the stale cleanup does not close a row that got its batch id between its SELECT and its write', async () => {
      const op = await operation();
      const { callId } = await budget.reserve({
        operationId: op.id,
        stage: 'e2e_worker_stage',
        requestedModel: 'a/priced:batch',
        attempt: 1,
        estimateUsd: new Prisma.Decimal('0.01'),
        batchKey: 'k-race',
      });
      await backdate(callId, 24 * 3600);
      // Порядок гонки: чистка выбрала строку (id ещё нет) -> отправка записала id -> чистка пишет.
      const [picked] = await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "LlmCall"
        WHERE "id" = ${callId} AND "reserveReleasedAt" IS NULL AND "batchId" IS NULL`;
      expect(picked?.id).toBe(callId);
      expect(
        await budget.markBatchSubmitted(callId, { batchId: 'b-race', status: 'validating' }),
      ).toBe(true);
      expect(
        await budget.settle(callId, {
          costUsd: new Prisma.Decimal('0.01'),
          costEstimated: true,
          durationMs: 1,
          errorClass: 'stale',
          onlyWithoutBatch: true,
        }),
      ).toBe(false);
      expect(await prisma.llmCall.findUniqueOrThrow({ where: { id: callId } })).toMatchObject({
        reserveReleasedAt: null,
        batchId: 'b-race',
        errorClass: null,
      });
      // И через сам releaseStaleCalls строку с батчем он не закрывает.
      await budget.releaseStaleCalls(1_000);
      expect(
        (await prisma.llmCall.findUniqueOrThrow({ where: { id: callId } })).reserveReleasedAt,
      ).toBeNull();
    });

    it('a batch id is written only into an open row: a row closed by the cleanup stays closed', async () => {
      const op = await operation();
      const { callId } = await budget.reserve({
        operationId: op.id,
        stage: 'e2e_worker_stage',
        requestedModel: 'a/priced:batch',
        attempt: 1,
        estimateUsd: new Prisma.Decimal('0.01'),
        batchKey: 'k-orphan',
      });
      await budget.settle(callId, {
        costUsd: new Prisma.Decimal('0.01'),
        costEstimated: true,
        durationMs: 1,
        errorClass: 'stale',
      });

      expect(
        await budget.markBatchSubmitted(callId, { batchId: 'b-orphan', status: 'validating' }),
      ).toBe(false);
      expect(await prisma.llmCall.findUniqueOrThrow({ where: { id: callId } })).toMatchObject({
        batchId: null,
        errorClass: 'stale',
      });
    });

    it('never polled open batches come first, and a closed row is not touched by a late poll', async () => {
      const op = await operation();
      const reserve = (batchKey: string) =>
        budget.reserve({
          operationId: op.id,
          stage: 'e2e_worker_stage',
          requestedModel: 'a/priced:batch',
          attempt: 1,
          estimateUsd: new Prisma.Decimal('0.01'),
          batchKey,
        });
      const polled = await reserve('k-polled');
      const fresh = await reserve('k-fresh');
      await budget.markBatchSubmitted(polled.callId, {
        batchId: 'b-polled',
        status: 'in_progress',
      });
      await budget.markBatchSubmitted(fresh.callId, { batchId: 'b-fresh', status: 'validating' });
      await prisma.llmCall.update({
        where: { id: polled.callId },
        data: { batchPolledAt: new Date(Date.now() - 3600 * 1000) },
      });
      await prisma.llmCall.update({ where: { id: fresh.callId }, data: { batchPolledAt: null } });

      const ids = (await budget.openBatchCalls(new Date(), 100)).map((r) => r.id);
      expect(ids.indexOf(fresh.callId)).toBeGreaterThanOrEqual(0);
      expect(ids.indexOf(fresh.callId)).toBeLessThan(ids.indexOf(polled.callId));

      await budget.settle(polled.callId, {
        costUsd: new Prisma.Decimal('0.001'),
        costEstimated: false,
        durationMs: 1,
        batchStatus: 'completed',
      });
      await budget.markBatchTaken(polled.callId, 'consumed');
      expect(await budget.touchBatch(polled.callId, 'in_progress')).toBe(false);
      expect(
        (await prisma.llmCall.findUniqueOrThrow({ where: { id: polled.callId } })).batchStatus,
      ).toBe('consumed');
      expect(await budget.touchBatch(fresh.callId, null)).toBe(true);
      expect(
        (await prisma.llmCall.findUniqueOrThrow({ where: { id: fresh.callId } })).batchStatus,
      ).toBe('validating');
    });

    // Причина отказа батча - в строке вызова, а не только в журнале сервера, который пропадает
    // при выкате (`T247`, `LEGACY-509`); закрытие без неё оставляет столбец пустым.
    it('the settle of a failed batch keeps the provider reason in the call row (T247)', async () => {
      const op = await operation();
      const reserve = (batchKey: string) =>
        budget.reserve({
          operationId: op.id,
          stage: 'e2e_worker_stage',
          requestedModel: 'a/priced:batch',
          attempt: 1,
          estimateUsd: new Prisma.Decimal('0.01'),
          batchKey,
        });
      const failed = await reserve('k-failed');
      const answered = await reserve('k-answered');
      await budget.settle(failed.callId, {
        costUsd: new Prisma.Decimal(0),
        costEstimated: false,
        durationMs: 1,
        errorClass: 'batch_failed',
        batchStatus: 'failed',
        batchFailure: 'code=token_limit_exceeded; message="Enqueued token limit reached"',
      });
      await budget.settle(answered.callId, {
        costUsd: new Prisma.Decimal('0.001'),
        costEstimated: false,
        durationMs: 1,
        batchStatus: 'completed',
      });
      const row = (id: string) => prisma.llmCall.findUniqueOrThrow({ where: { id } });
      expect((await row(failed.callId)).batchFailure).toBe(
        'code=token_limit_exceeded; message="Enqueued token limit reached"',
      );
      expect((await row(answered.callId)).batchFailure).toBeNull();
    });

    it('an open batch call is never stale, while a sync call of the same age in the same pass is', async () => {
      const op = await operation();
      const reserve = (requestedModel: string, batchKey?: string) =>
        budget.reserve({
          operationId: op.id,
          stage: 'e2e_worker_stage',
          requestedModel,
          attempt: 1,
          estimateUsd: new Prisma.Decimal('0.25'),
          batchKey,
        });
      const batch = await reserve('a/priced:batch', 'key-e2e');
      const sync = await reserve('a/priced');
      // Отпечаток пишет сам резерв - до отправки батча.
      expect(
        (await prisma.llmCall.findUniqueOrThrow({ where: { id: batch.callId } })).batchKey,
      ).toBe('key-e2e');
      // Строка с отпечатком, но без id батча (id не записался) находится по ключу.
      expect(await budget.findBatchCall(op.id, 'key-e2e')).toMatchObject({
        id: batch.callId,
        batchId: null,
      });
      await budget.markBatchSubmitted(batch.callId, { batchId: 'batch-e2e', status: 'validating' });
      // Сутки: синхронный вызов уходит в «stale» с фактом = резерв, батч - нет.
      await backdate(batch.callId, 24 * 3600);
      await backdate(sync.callId, 24 * 3600);
      await prisma.llmCall.update({
        where: { id: batch.callId },
        data: { batchPolledAt: new Date(Date.now() - 3600 * 1000) },
      });

      expect(await budget.releaseStaleCalls(1_000)).toBeGreaterThanOrEqual(1);
      expect(await prisma.llmCall.findUniqueOrThrow({ where: { id: sync.callId } })).toMatchObject({
        errorClass: 'stale',
      });
      expect(await prisma.llmCall.findUniqueOrThrow({ where: { id: batch.callId } })).toMatchObject(
        {
          reserveReleasedAt: null,
          batchStatus: 'validating',
        },
      );

      expect(await budget.findBatchCall(op.id, 'key-e2e')).toMatchObject({
        id: batch.callId,
        batchId: 'batch-e2e',
      });
      expect(await budget.findBatchCall(op.id, 'other-key')).toBeNull();
      // Повторная отправка того же запроса: находится последняя строка.
      const again = await reserve('a/priced:batch', 'key-e2e');
      expect((await budget.findBatchCall(op.id, 'key-e2e'))?.id).toBe(again.callId);
      await budget.settle(again.callId, {
        costUsd: new Prisma.Decimal(0),
        costEstimated: false,
        durationMs: 1,
      });

      const stalePoll = () => budget.openBatchCalls(new Date(Date.now() - 600 * 1000), 100);
      expect((await stalePoll()).map((r) => r.id)).toContain(batch.callId);
      await budget.touchBatch(batch.callId, 'in_progress');
      expect((await stalePoll()).map((r) => r.id)).not.toContain(batch.callId);

      // Факт и статус батча - одним UPDATE; закрытая строка опросу больше не нужна.
      expect(
        await budget.settle(batch.callId, {
          costUsd: new Prisma.Decimal('0.0004'),
          costEstimated: false,
          durationMs: 1,
          batchStatus: 'completed',
        }),
      ).toBe(true);
      const closed = await prisma.llmCall.findUniqueOrThrow({ where: { id: batch.callId } });
      expect(closed.batchStatus).toBe('completed');
      await prisma.llmCall.update({ where: { id: batch.callId }, data: { batchPolledAt: null } });
      expect((await stalePoll()).map((r) => r.id)).not.toContain(batch.callId);
      const opRow = await prisma.llmOperation.findUniqueOrThrow({ where: { id: op.id } });
      expect(opRow.spentUsd.toString()).toBe('0.2504');
      expect(opRow.reservedUsd.isZero()).toBe(true);
    });
  });

  it('the worker timer is not running without a key: tasks are not taken (Р25)', async () => {
    const op = await operation();
    const task = await created(op.id);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await taskOf(task.id)).status).toBe('pending');
  });
});
