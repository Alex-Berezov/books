import { Injectable, Logger } from '@nestjs/common';
import { ContentDraft, LlmTask, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { utcTimestamp } from '../../../shared/prisma/utc-timestamp';
import { BOOK_ANALYSIS_SELECT, readStoredAnalysis } from '../../book-analysis/book-analysis-data';
import { LlmService } from '../../llm/llm.service';
import { EnqueueTaskInput, LlmTaskService } from '../../llm-worker/llm-task.service';
import { LlmTaskContext, LlmTaskHandler, LlmTaskStepResult } from '../../llm-worker/llm-task.types';
import {
  dataForSeoAffordable,
  DataForSeoClient,
  dataForSeoPhrases,
  dataForSeoBuildReserve,
  SEO_PROVIDER_CEILING_USD,
} from '../../seo-core/providers/dataforseo.client';
import { GscClient } from '../../seo-core/providers/gsc.client';
import {
  type SeoProviderCall,
  SeoProviderError,
  SeoProviderInterrupted,
} from '../../seo-core/providers/provider-http';
import { SeoProvidersConfig } from '../../seo-core/providers/seo-providers.config';
import { rankedGscHits } from '../../seo-core/seo-gsc';
import { normalizeSeoPhrase } from '../../seo-core/seo-normalize';
import { SeoCoreService, type SeoBuildInput } from '../../seo-core/seo-core.service';
import { ownsStepRun } from '../content-draft/step-run';
import { draftRowOf, runTaskInput } from '../draft-quality/run-regen';
import { failRun, finishRun, stepGone } from '../draft-quality/run-steps';
import { callShaped } from '../llm-shaped-call';
import { pauseOnFailure } from '../pause-by-failure';
import { SEO_CORE_MAX_KEYWORDS, SEO_GSC_PHRASES_MAX } from '../../seo-core/seo-core.limits';
import {
  SEO_CORE_CLASSIFY_STAGE,
  SEO_CORE_EXPAND_STAGE,
  SEO_CORE_WRITE_TASK_KIND,
  SEO_SUGGEST_CEILING_NOTE,
  SEO_SUGGEST_MAX,
  SEO_VOLUME_NONE_FIT_NOTE,
  SEO_VOLUME_PARTIAL_NOTE,
  SEO_VOLUME_PROVIDER_FAILED_NOTE,
  SEO_VOLUME_NO_REGION_NOTE,
  SEO_VOLUME_RECENT_NOTE,
  SEO_VOLUME_REGION_FAILED_NOTE,
  SEO_WRITE_INVALID_RESPONSE,
  SEO_WRITE_STEP_UNKNOWN,
} from './seo-core-write.constants';
import {
  addCost,
  addProviderCost,
  readSeoWriteData,
  SEO_WRITE_STEPS,
  seoStepName,
  seoWriteDataJson,
  SeoWriteData,
  withStepDone,
  hasFailedRegion,
  volumeSourceOf,
  withStepNote,
} from './seo-core-write.data';
import {
  SEO_CLASSIFY_SHAPE,
  SEO_EXPAND_SHAPE,
  seoClassifyRequest,
  seoExpandRequest,
} from './seo-core-write.prompts';
import {
  classifyBatches,
  classifyErrors,
  classifyInputOf,
  cleanRows,
  expandInputOf,
  seedRows,
  SeoClassifyItem,
  type SeoExpandedPhrase,
  suggestSeeds,
  uniqueSeoPhrases,
  withVerdicts,
} from './seo-core-write.steps';

const KIND = 'seo_core_write' as const;

/** Задача хода «Build SEO core»: перегенераций у хода нет — `index` не бывает. */
export const seoCoreWriteTaskInput = (
  row: Pick<ContentDraft, 'id' | 'bookVersionId' | 'language'>,
  operationId: string,
): EnqueueTaskInput => runTaskInput(SEO_CORE_WRITE_TASK_KIND, row, operationId, null);

/**
 * Данные хода — целиком, траты DataForSEO — прибавкой своей разницы к значению в базе (решение
 * `F09 | F09-4 круг 5` X2): прибавку прерванного шага другого исполнителя (`addSeoRunProviderCost`,
 * W1) запись не затирает при любом порядке. Разница — против данных строки, прочитанных задачей;
 * после записи они сдвигаются на записанное, чтобы вторая запись той же задачи не прибавила её снова.
 * Условие — ход строится этой операцией.
 */
export async function persistSeoRun(
  prisma: Pick<Prisma.TransactionClient, '$executeRaw'>,
  row: ContentDraft,
  data: SeoWriteData,
): Promise<boolean> {
  const read = new Prisma.Decimal(readSeoWriteData(row.data).providerCostUsd);
  const delta = new Prisma.Decimal(data.providerCostUsd).sub(read);
  const count = await prisma.$executeRaw`
    UPDATE "ContentDraft"
    SET "data" = ${JSON.stringify(seoWriteDataJson(data))}::jsonb || jsonb_build_object(
        'providerCostUsd',
        (COALESCE(("data"->>'providerCostUsd')::numeric, 0) + ${delta.toString()}::numeric)::text
      ),
      "updatedAt" = ${utcTimestamp(new Date())}
    WHERE "id" = ${row.id} AND "status" = 'building' AND "operationId" = ${row.operationId}`;
  if (count > 0) row.data = seoWriteDataJson(data) as Prisma.JsonValue;
  return count > 0;
}

/**
 * Оплаченное прерванного шага (W1) — одним атомарным `UPDATE`: прибавка к `providerCostUsd` в самой
 * базе, остальные данные хода не трогаются. Чтение и запись из кода давали гонку: старый
 * исполнитель после потери аренды откатывал шаг нового (ревью F09-4 круг 4). Условие — то же,
 * что у `persist`: ход строится этой операцией.
 */
export async function addSeoRunProviderCost(
  prisma: Pick<PrismaService, '$executeRaw'>,
  row: Pick<ContentDraft, 'id' | 'operationId'>,
  costUsd: Prisma.Decimal,
): Promise<void> {
  if (costUsd.isZero()) return;
  await prisma.$executeRaw`
    UPDATE "ContentDraft"
    SET "data" = jsonb_set(
        COALESCE("data", '{}'::jsonb),
        '{providerCostUsd}',
        to_jsonb((COALESCE(("data"->>'providerCostUsd')::numeric, 0) + ${costUsd.toString()}::numeric)::text)
      ),
      "updatedAt" = ${utcTimestamp(new Date())}
    WHERE "id" = ${row.id} AND "status" = 'building' AND "operationId" = ${row.operationId}`;
}

/**
 * Траты DataForSEO хода из базы — в транзакции записи ядра, после `ownsStepRun`: строка хода под
 * `FOR UPDATE`, и прибавка прерванного шага (W1), пришедшая после чтения задачи, попадает
 * и в `SeoCore.lastCostUsd` (решение `F09 | F09-8` о хвосте F09-4).
 */
async function storedProviderCost(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<Prisma.Decimal> {
  const row = await tx.contentDraft.findUniqueOrThrow({ where: { id }, select: { data: true } });
  return new Prisma.Decimal(readSeoWriteData(row.data).providerCostUsd);
}

/** Вход расширения: темы анализа и формы имён героев — только данные модели (решение `F09 | F09-3` Q6). */
export interface SeoExpandData {
  themes: string[];
}

/**
 * Шаги хода «Build SEO core» (`F09-3`; `features/F09-seo-core/tech.md` §4). Одна задача — один шаг,
 * продолжение — следующей задачей: затравка → расширение (модель, затем GSC и подсказки DataForSEO,
 * `F09-4`) → чистка → частота DataForSEO (провайдера нет — шаг пропущен, `tier` даёт разметка) →
 * разметка пакетами → запись ядра одной транзакцией под замком.
 * Пауза операции (потолок, лимит, деньги) ход не меняет; «Continue» продолжает с сохранённого шага.
 * Отказ провайдера при заданных ключах и потолок U6 — ошибка шага (пауза `STEP_FAILED`, решение
 * `F09 | F09-4` Q8, Q10): оплаченное записывается до отказа, «Continue» повторяет шаг.
 * Предложений редактору ход не пишет: ядро сразу видно на вкладке (правка обратима, на сайт не выходит).
 */
@Injectable()
export class SeoCoreWriteHandler {
  private readonly logger = new Logger(SeoCoreWriteHandler.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly tasks: LlmTaskService,
    private readonly seoCore: SeoCoreService,
    private readonly providers: SeoProvidersConfig,
    private readonly dataForSeo: DataForSeoClient,
    private readonly gsc: GscClient,
  ) {}

  readonly handler: LlmTaskHandler = {
    run: (task, ctx) => this.run(task, ctx),
    onFailed: (task, reason) => pauseOnFailure(this.tasks, task, reason),
  };

  private async run(task: LlmTask, ctx: LlmTaskContext): Promise<LlmTaskStepResult> {
    const row = await draftRowOf(this.prisma, task);
    // Строки нет, она не этого вида, ход отбросили или кончили, задача не его операции: делать нечего.
    if (
      !row ||
      row.kind !== KIND ||
      row.status !== 'building' ||
      row.operationId !== task.operationId
    ) {
      return stepGone(this.tasks, task.operationId);
    }
    const data = readSeoWriteData(row.data);
    // Ядро записано и шаг записи отмечен в одной транзакции, а конец хода — отдельной: обрыв между
    // ними повторяет задачу с шагом за последним — ход только закрывается (`finishRun` условной
    // записью идемпотентен), ядро второй раз не пишется (решение `F09 | F09-3 круг 3`).
    if (data.step === SEO_WRITE_STEPS.length + 1) return finishRun(this.tasks, row);
    const name = seoStepName(data.step);
    if (name === null) return failRun(this.tasks, row, SEO_WRITE_STEP_UNKNOWN);
    // Шагу записи вход сборки не нужен: правила он читает сам под замком ядра (хвост F09-3).
    if (name === 'write') return this.write(row, data);
    const input = await this.seoCore.buildInput(row.bookVersionId);
    switch (name) {
      case 'seed': {
        const rows = seedRows(input);
        return this.save(row, withStepDone(data, 'seed', 'done', rows.length, { rows }));
      }
      case 'expand':
        return this.expand(row, data, input, ctx);
      case 'clean':
        return this.clean(row, data, input);
      case 'volume':
        return this.volume(row, data, input, ctx);
      case 'classify':
        return this.classify(row, data, input, ctx);
    }
  }

  /**
   * Шаг 6. Запись ядра — только пока ход строится этой операцией: строка хода под замком в той же
   * транзакции, отмена хода ждёт её конца или опережает её (тогда ядро не трогается). Отметка шага —
   * в той же транзакции: обрыв между записью ядра и отметкой иначе давал повтор шага с «записано 0»
   * при уже записанном ядре (ревью F09-3 круг 2).
   */
  private async write(row: ContentDraft, data: SeoWriteData): Promise<LlmTaskStepResult> {
    const written = await this.seoCore.writeBuild(
      row.bookVersionId,
      data.rows,
      new Prisma.Decimal(data.costUsd),
      {
        owns: (tx) => ownsStepRun(tx, row),
        // Отметка шага — той же записью, что `persist` (X2): траты DataForSEO прибавкой разницы,
        // прибавка прерванного шага другого исполнителя не затирается (ревью круг 6). Владение
        // ходом уже проверено `owns` под замком ядра в этой транзакции.
        onWritten: async (tx, count) => {
          await persistSeoRun(tx, row, withStepDone(data, 'write', 'done', count));
        },
        providerCostUsd: (tx) => storedProviderCost(tx, row.id),
      },
      {
        volumes: data.volumes === null ? null : new Map(Object.entries(data.volumes)),
        volumeSource: volumeSourceOf(data),
        gsc: data.gsc,
        gscAt: data.gscAt === null ? row.createdAt : new Date(data.gscAt),
        hasFailedRegion: hasFailedRegion(data),
      },
    );
    if (written === null) return stepGone(this.tasks, row.operationId);
    return finishRun(this.tasks, row);
  }

  /**
   * Шаг 2 по частям, каждая — своей задачей (оплаченное сохраняется до следующей): модель, GSC
   * (бесплатно), подсказки DataForSEO. Выключенный источник закрывается без запроса (`expandNext`).
   */
  private async expand(
    row: ContentDraft,
    data: SeoWriteData,
    input: SeoBuildInput,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    if (data.expanded === null) return this.expandModel(row, data, input, ctx);
    if (!data.gscDone) {
      const next = await this.callProvider(row, data, 'expand', 'GSC', () =>
        this.expandGsc(data, input, ctx),
      );
      return this.expandNext(row, next);
    }
    if (data.suggested === null) return this.expandSuggest(row, data, input, ctx);
    return this.expandNext(row, data);
  }

  /**
   * Следующая часть шага 2 — следующей задачей; все части сделаны — шаг закрыт. `note` — пометка
   * закрытого шага (подсказки пропущены потолком): ставится после `withStepDone`, который пометки
   * паузы сбрасывает.
   */
  private expandNext(
    row: ContentDraft,
    data: SeoWriteData,
    note: string | null = null,
  ): Promise<LlmTaskStepResult> {
    let next = data;
    if (!next.gscDone && !this.providers.gsc()) next = { ...next, gscDone: true, gsc: null };
    // Без ключей подсказок нет; ключи есть — решает `expandSuggest` (язык без региона — с пометкой).
    if (next.suggested === null && !this.providers.dataForSeo()) next = { ...next, suggested: [] };
    // Часть шага удалась — пометка отказа прошлой попытки к нему больше не относится (ревью круг 2).
    if (!next.gscDone || next.suggested === null) {
      return this.save(row, withStepNote(next, 'expand', null));
    }
    const done = withStepDone(next, 'expand', 'done', expandedCount(next));
    return this.save(row, note === null ? done : withStepNote(done, 'expand', note));
  }

  /** Запросы GSC по страницам версии за 28 дней (`F09-4`): по убыванию показов. */
  private async expandGsc(
    data: SeoWriteData,
    input: SeoBuildInput,
    ctx: LlmTaskContext,
  ): Promise<SeoWriteData> {
    const credentials = this.providers.gsc();
    if (!credentials) return { ...data, gscDone: true, gsc: null };
    const gscAt = new Date().toISOString();
    const rows = await this.gsc.queriesForPages(credentials, input.bookPath, providerCall(ctx));
    return { ...data, gscDone: true, gsc: rankedGscHits(rows, input), gscAt };
  }

  /**
   * Подсказки DataForSEO (решение `F09 | F09-4` Q3): до трёх затравок с названием, первый регион.
   * До вызова резервируется замер частоты всего списка во всех регионах; не влезает в потолок U6 —
   * подсказки пропускаются пометкой шага, без паузы. Частоту мерили меньше 90 дней назад — подсказки
   * тоже не спрашиваются (решение `F09 | F09-8` Q4), пометку несёт шаг частоты.
   */
  private async expandSuggest(
    row: ContentDraft,
    data: SeoWriteData,
    input: SeoBuildInput,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    const credentials = this.providers.dataForSeoFor(input.language);
    if (!credentials) {
      // Ключи есть, а региона у языка нет — причина пропуска подсказок видна у шага.
      const note = this.providers.dataForSeo() ? SEO_VOLUME_NO_REGION_NOTE : null;
      return this.expandNext(row, { ...data, suggested: [] }, note);
    }
    if (await this.seoCore.isVolumeRecent(row.bookVersionId, row.createdAt)) {
      return this.expandNext(row, { ...data, suggested: [] });
    }
    const seeds = suggestSeeds(input);
    // Резерв на частоту — по уникальным нормализованным фразам сборки, расширения, GSC и ядра;
    // подсказки сверху без свода (решение `F09 | F09-4 круг 5` X5): на пересборке те же фразы
    // складывались дважды, и у es/pt подсказки терялись всегда.
    const core = await this.prisma.seoKeyword.findMany({
      where: { core: { bookVersionId: row.bookVersionId } },
      select: { normalized: true },
      take: SEO_CORE_MAX_KEYWORDS,
    });
    const unique = new Set([
      ...data.rows.map((r) => r.normalized),
      ...(data.expanded ?? []).map(normalizeSeoPhrase),
      // все запросы GSC: `cleanRows` после свода с ядром добирает и дальше двухсот (ревью круг 7)
      ...(data.gsc ?? []).map((hit) => hit.normalized),
      ...core.map((r) => r.normalized),
    ]);
    unique.delete('');
    const listSize = Math.min(SEO_CORE_MAX_KEYWORDS, unique.size + SEO_SUGGEST_MAX);
    const planned = new Prisma.Decimal(data.providerCostUsd).add(
      dataForSeoBuildReserve(listSize, seeds.length, input.language),
    );
    if (seeds.length === 0 || planned.gt(SEO_PROVIDER_CEILING_USD)) {
      return this.expandNext(
        row,
        { ...data, suggested: [] },
        seeds.length === 0 ? null : SEO_SUGGEST_CEILING_NOTE,
      );
    }
    const answer = await this.callProvider(row, data, 'expand', 'DataForSEO', () =>
      this.dataForSeo.suggestions(
        credentials,
        seeds,
        input.language,
        SEO_SUGGEST_MAX,
        providerCall(ctx),
      ),
    );
    return this.expandNext(row, {
      ...data,
      suggested: uniqueSeoPhrases(answer.phrases).slice(0, SEO_SUGGEST_MAX),
      providerCostUsd: addProviderCost(data, answer.costUsd),
    });
  }

  /**
   * Шаг 4: частота DataForSEO всех строк ядра — сборки и закреплённых (`product.md` §3). Провайдер
   * выключен — шаг пропущен, группу даёт разметка. Мерится столько, сколько влезает в потолок U6
   * с учётом уже потраченного (в том числе после «Continue»): затравка, затем закреплённые, затем
   * остальные; остаток — без числа, с оценкой модели и пометкой `volume_partial` (решение
   * `F09 | F09-4 круг 1` R4).
   */
  private async volume(
    row: ContentDraft,
    data: SeoWriteData,
    input: SeoBuildInput,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    if (!this.providers.dataForSeo()) {
      return this.save(row, withStepDone(data, 'volume', 'skipped', null));
    }
    const credentials = this.providers.dataForSeoFor(input.language);
    if (!credentials) {
      const skipped = withStepDone(data, 'volume', 'skipped', null);
      return this.save(row, withStepNote(skipped, 'volume', SEO_VOLUME_NO_REGION_NOTE));
    }
    // `done`, а не `skipped`: пропуск записал бы `volumeSource: estimate` поверх измеренного ядра.
    if (await this.seoCore.isVolumeRecent(row.bookVersionId, row.createdAt)) {
      const kept = withStepDone(data, 'volume', 'done', 0, { volumes: null });
      return this.save(row, withStepNote(kept, 'volume', SEO_VOLUME_RECENT_NOTE));
    }
    const locked = await this.prisma.seoKeyword.findMany({
      where: { core: { bookVersionId: row.bookVersionId }, editorLocked: true },
      select: { phrase: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: SEO_CORE_MAX_KEYWORDS,
    });
    const ordered = dataForSeoPhrases([
      ...data.rows.filter((r) => r.origin === 'template').map((r) => r.phrase),
      ...locked.map((r) => r.phrase),
      ...data.rows.filter((r) => r.origin !== 'template').map((r) => r.phrase),
    ]);
    const spent = new Prisma.Decimal(data.providerCostUsd);
    const phrases = ordered.slice(0, dataForSeoAffordable(spent, input.language));
    if (phrases.length === 0) {
      // Ни одной фразы не спросили — частоту ядра не трогаем (`volumes: null`, V1). Пометка
      // `volume_none_fit` — только если мерить было что, а не влез бюджет (ревью круги 3 и 6).
      const none = withStepDone(data, 'volume', 'done', 0, { volumes: null });
      return this.save(
        row,
        ordered.length > 0 ? withStepNote(none, 'volume', SEO_VOLUME_NONE_FIT_NOTE) : none,
      );
    }
    const answer = await this.callProvider(row, data, 'volume', 'DataForSEO', () =>
      this.dataForSeo.volumes(credentials, phrases, input.language, providerCall(ctx), spent),
    );
    const measured = [...answer.volumes.values()].filter((v) => v !== null).length;
    const done = withStepDone(data, 'volume', 'done', measured, {
      volumes: Object.fromEntries(answer.volumes),
      providerCostUsd: addProviderCost(data, answer.costUsd),
    });
    // Пометки через запятую: часть фраз не спросили (потолок по допущению или по факту, V3; отказ
    // позднего куска, W2), страна без данных (V2), отказ провайдера на позднем куске (W2).
    if (answer.failure !== null) {
      this.logger.warn(`SEO core run ${row.id}: volume provider failed later: ${answer.failure}`);
    }
    const notes = [
      // спрошено меньше, чем мерить было что, — а не «в карте меньше» (ревью круг 6)
      ...(answer.asked < ordered.length ? [SEO_VOLUME_PARTIAL_NOTE] : []),
      ...answer.failedRegions.map((country) => `${SEO_VOLUME_REGION_FAILED_NOTE}:${country}`),
      ...(answer.failure === null ? [] : [SEO_VOLUME_PROVIDER_FAILED_NOTE]),
    ];
    return this.save(
      row,
      notes.length === 0 ? done : withStepNote(done, 'volume', notes.join(',')),
    );
  }

  /**
   * Вызов провайдера: отказ (после части оплаченных задач тоже) записывает оплаченное в траты хода
   * и код пометкой шага, а ошибку шага отдаёт дальше (Q10) — «Continue» не теряет факт трат.
   */
  private async callProvider<T>(
    row: ContentDraft,
    data: SeoWriteData,
    step: 'expand' | 'volume',
    provider: 'GSC' | 'DataForSEO',
    call: () => Promise<T>,
  ): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof SeoProviderInterrupted) {
        // Остановка или потеря аренды (W1): оплаченное — к свежим данным строки, без пометки отказа;
        // дальше исходная ошибка — исполнитель решает по её типу.
        await addSeoRunProviderCost(this.prisma, row, error.costUsd);
        throw error.original;
      }
      if (error instanceof SeoProviderError) {
        // Причина отказа — в журнал (статус HTTP, код задачи, форма), без тела ответа и ключей:
        // на живой проверке 401 отличается от отказа региона (ревью F09-4 круг 1).
        this.logger.warn(`SEO core run ${row.id}: ${step} provider failed: ${error.detail}`);
        await this.persist(
          row,
          withStepNote(
            { ...data, providerCostUsd: addProviderCost(data, error.costUsd) },
            step,
            // Какой провайдер отказал — в пометке: на шаге расширения их два (ревью круг 5).
            `${error.code}:${provider}`,
          ),
        );
      }
      throw error;
    }
  }

  private async expandModel(
    row: ContentDraft,
    data: SeoWriteData,
    input: SeoBuildInput,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    const { themes } = await this.expandData(row.bookVersionId);
    const request = seoExpandRequest(
      expandInputOf(
        input,
        themes,
        data.rows.map((r) => r.phrase),
      ),
    );
    const answer = await callShaped(
      this.llm,
      row.operationId,
      SEO_CORE_EXPAND_STAGE,
      request,
      SEO_EXPAND_SHAPE,
      ctx,
      { remarks: 1 },
    );
    const costUsd = addCost(data, answer.costUsd);
    if (!answer.ok) {
      await this.persist(row, { ...data, costUsd });
      return failRun(this.tasks, row, SEO_WRITE_INVALID_RESPONSE);
    }
    const expanded = (answer.value as { queries: string[] }).queries;
    return this.expandNext(row, { ...data, expanded, costUsd });
  }

  private async clean(
    row: ContentDraft,
    data: SeoWriteData,
    input: SeoBuildInput,
  ): Promise<LlmTaskStepResult> {
    const unlocked = await this.prisma.seoKeyword.findMany({
      where: { core: { bookVersionId: row.bookVersionId }, editorLocked: false },
      select: { phrase: true, normalized: true, origin: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: SEO_CORE_MAX_KEYWORDS,
    });
    const expanded: SeoExpandedPhrase[] = [
      ...(data.expanded ?? []).map((phrase) => ({ phrase, origin: 'llm' as const })),
      ...(data.gsc ?? []).map((hit) => ({ phrase: hit.phrase, origin: 'gsc' as const })),
      ...(data.suggested ?? []).map((phrase) => ({ phrase, origin: 'dataforseo' as const })),
    ];
    const rows = cleanRows(data.rows, expanded, unlocked, input).slice(0, SEO_CORE_MAX_KEYWORDS);
    const batches = classifyBatches(rows).length;
    return this.save(
      row,
      withStepDone(data, 'clean', 'done', rows.filter((r) => r.classify).length, {
        rows,
        expanded: null,
        suggested: [],
        batches,
        batchesDone: 0,
      }),
    );
  }

  /** Один пакет разметки за шаг; последний пакет закрывает шаг. */
  private async classify(
    row: ContentDraft,
    data: SeoWriteData,
    input: SeoBuildInput,
    ctx: LlmTaskContext,
  ): Promise<LlmTaskStepResult> {
    const batches = classifyBatches(data.rows);
    const batch = batches[data.batchesDone];
    if (!batch) {
      const marked = data.rows.filter((r) => r.model !== null).length;
      return this.save(row, withStepDone(data, 'classify', 'done', marked));
    }
    // Подсказка GSC — во вход разметки (X1): раздел страницы с показами, выбирает модель.
    const gscBy = new Map((data.gsc ?? []).map((hit) => [hit.normalized, hit] as const));
    const request = seoClassifyRequest(
      classifyInputOf(
        input,
        batch.map((rowIndex, i) => ({
          n: i + 1,
          phrase: data.rows[rowIndex].phrase,
          check: data.rows[rowIndex].check,
          page: gscBy.get(data.rows[rowIndex].normalized)?.hint?.target ?? null,
        })),
      ),
    );
    const answer = await callShaped(
      this.llm,
      row.operationId,
      SEO_CORE_CLASSIFY_STAGE,
      request,
      SEO_CLASSIFY_SHAPE,
      ctx,
      { remarks: 1, extraErrors: (value) => classifyErrors(value, batch.length) },
    );
    const costUsd = addCost(data, answer.costUsd);
    if (!answer.ok) {
      await this.persist(row, { ...data, costUsd });
      return failRun(this.tasks, row, SEO_WRITE_INVALID_RESPONSE);
    }
    const entities = new Map(input.entities.map((e) => [e.key, e] as const));
    const items = (answer.value as { items: SeoClassifyItem[] }).items;
    const next: SeoWriteData = {
      ...data,
      rows: withVerdicts(data.rows, batch, items, entities),
      batchesDone: data.batchesDone + 1,
      costUsd,
    };
    return this.save(row, next);
  }

  /** Темы анализа версии (названия): данные расширения моделью, не шаблоны (Q6); их читает и оценка. */
  async expandData(versionId: string): Promise<SeoExpandData> {
    const analysisRow = await this.prisma.bookAnalysis.findUnique({
      where: { bookVersionId: versionId },
      select: BOOK_ANALYSIS_SELECT,
    });
    const analysis = analysisRow ? readStoredAnalysis(analysisRow) : null;
    return { themes: (analysis?.themes ?? []).map((t) => t.title) };
  }

  /** Данные шага в строку хода; строка уже не строится этой операцией — `false`. */
  private async persist(row: ContentDraft, data: SeoWriteData): Promise<boolean> {
    return persistSeoRun(this.prisma, row, data);
  }

  /** Шаг записан — следующий шаг следующей задачей; строка ушла — операция закрывается. */
  private async save(row: ContentDraft, data: SeoWriteData): Promise<LlmTaskStepResult> {
    return (await this.persist(row, data))
      ? { kind: 'continue' }
      : stepGone(this.tasks, row.operationId);
  }
}

/** Запрос провайдера от имени шага: аренда продлевается перед каждой попыткой, остановка прерывает. */
const providerCall = (ctx: LlmTaskContext): SeoProviderCall => ({
  beforeAttempt: ctx.renewLease,
  signal: ctx.signal,
});

/** Фраз GSC, которые дойдут до ядра: чистка берёт не больше `SEO_GSC_PHRASES_MAX`. */
const gscPhrases = (data: SeoWriteData): number =>
  Math.min(data.gsc?.length ?? 0, SEO_GSC_PHRASES_MAX);

/** Итог шага 2: фразы модели, подсказки и запросы GSC в пределах их потолков. */
const expandedCount = (data: SeoWriteData): number =>
  (data.expanded?.length ?? 0) + (data.suggested?.length ?? 0) + gscPhrases(data);
