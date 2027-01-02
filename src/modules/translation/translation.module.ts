import { Module, OnModuleInit } from '@nestjs/common';
import { BookVersionModule } from '../book-version/book-version.module';
import { ChapterModule } from '../chapter/chapter.module';
import { LlmModule } from '../llm/llm.module';
import { StorageModule } from '../../shared/storage/storage.module';
import { WorldImageController } from './world-image/world-image.controller';
import { WorldImageHandler } from './world-image/world-image.handler';
import { WorldImageService } from './world-image/world-image.service';
import { WORLD_IMAGE_TASK_KIND } from './world-image/world-image.constants';
import { LlmStageRegistry } from '../llm/llm-stages.registry';
import { LlmOperationKindRegistry } from '../llm-worker/llm-operation-kind.registry';
import { LlmTaskHandlerRegistry } from '../llm-worker/llm-task-handler.registry';
import { LlmWorkerModule } from '../llm-worker/llm-worker.module';
import {
  ANALYSIS_AUTOSTART_TASK_KIND,
  WORLD_AUTOSTART_TASK_KIND,
  CONTENT_AUTOSTART_TASK_KIND,
  SEO_CORE_AUTOSTART_TASK_KIND,
} from './autostart/content-autostart.constants';
import { ContentAutostartHandler } from './autostart/content-autostart.handler';
import { COMPARE_TASK_KIND } from './compare/compare.constants';
import { TranslationCompareService } from './compare/compare.service';
import { CompareTasksHandler } from './compare/compare-tasks.handler';
import {
  DOSSIER_STAGE_DEFINITIONS,
  DOSSIER_TASK_KIND,
  GLOSSARY_TASK_KIND,
} from './dossier/dossier.constants';
import { DossierBuilderService } from './dossier/dossier-builder.service';
import { DossierDemandService } from './dossier/dossier-demand.service';
import { DossierEstimatesService } from './dossier/dossier-estimates.service';
import { DossierService } from './dossier/dossier.service';
import { DossierTasksHandler } from './dossier/dossier-tasks.handler';
import { TranslationDraftService } from './draft/translation-draft.service';
import { TRANSLATION_RETRY_KIND } from './retry/chunk-retry';
import { ChunkRetryHandler } from './retry/chunk-retry.handler';
import { ChunkRetryService } from './retry/chunk-retry.service';
import { ChunkRewriteService } from './retry/chunk-rewrite.service';
import { AssemblyRunStepsService } from './run/assembly-run-steps.service';
import { ChunkRunStepsService } from './run/chunk-run-steps.service';
import { ContextRunStepsService } from './run/context-run-steps.service';
import { FinalCheckRunStepsService } from './run/final-check-run-steps.service';
import { MetadataDraftRunStepsService } from './run/metadata-draft-run-steps.service';
import { RunStepSupportService } from './run/run-step-support.service';
import { TRANSLATION_RUN_TASK_KIND } from './run/translation-run.constants';
import { TranslationRunReportService } from './run/translation-run-report.service';
import { TranslationRunService } from './run/translation-run.service';
import { TranslationRunTasksHandler } from './run/translation-run-tasks.handler';
import { CONTENT_DRAFT_TASK_KIND } from './content-draft/content-draft.constants';
import { TranslationCompareController } from './compare/compare.controller';
import { ContentDraftController } from './content-draft/content-draft.controller';
import { DossierController } from './dossier/dossier.controller';
import { TranslationChunksController } from './retry/translation-chunks.controller';
import { TranslationRunController } from './run/translation-run.controller';
import { AutoTextReadService } from './content-draft/auto-text-read.service';
import { ContentDraftService } from './content-draft/content-draft.service';
import { ContentDraftTasksHandler } from './content-draft/content-draft-tasks.handler';
import { TranslationSourceService } from './translation-source.service';
import { TRANSLATE_STAGE_DEFINITIONS } from './translate/translate.constants';
import { CHECK_STAGE_DEFINITIONS } from './check/check.constants';
import { METADATA_STAGE_DEFINITIONS } from './metadata/metadata.constants';
import { FINAL_CHECK_STAGE_DEFINITIONS } from './final-check/final-check.constants';
import {
  registerSummaryWriteStages,
  SUMMARY_WRITE_TASK_KIND,
} from './summary-write/summary-write.constants';
import { SummaryWriteFields } from './summary-write/summary-write.fields';
import { SummaryWriteHandler } from './summary-write/summary-write.handler';
import { SummaryWriteService } from './summary-write/summary-write.service';
import {
  registerTextReviseStages,
  TEXT_REVISE_TASK_KIND,
} from './text-revise/text-revise.constants';
import { TextReviseController } from './text-revise/text-revise.controller';
import { TextReviseHandler } from './text-revise/text-revise.handler';
import { TextReviseService } from './text-revise/text-revise.service';
import { BookSummaryModule } from '../book-summary/book-summary.module';
import { BookAnalysisModule } from '../book-analysis/book-analysis.module';
import { SourceFetchModule } from '../source-fetch/source-fetch.module';
import {
  ANALYSIS_WRITE_TASK_KIND,
  registerAnalysisWriteStages,
} from './analysis-write/analysis-write.constants';
import { AnalysisWriteFields } from './analysis-write/analysis-write.fields';
import { AnalysisWriteHandler } from './analysis-write/analysis-write.handler';
import { AnalysisWriteService } from './analysis-write/analysis-write.service';
import { BookWorldModule } from '../book-world/book-world.module';
import {
  registerWorldWriteStages,
  WORLD_WRITE_TASK_KIND,
} from './world-write/world-write.constants';
import { WorldWriteFields } from './world-write/world-write.fields';
import { WorldWriteHandler } from './world-write/world-write.handler';
import { WorldWriteService } from './world-write/world-write.service';
import { SeoCoreModule } from '../seo-core/seo-core.module';
import {
  registerSeoCoreWriteStages,
  SEO_CORE_WRITE_TASK_KIND,
} from './seo-core-write/seo-core-write.constants';
import { SeoCoreWriteHandler } from './seo-core-write/seo-core-write.handler';
import { SeoCoreWriteService } from './seo-core-write/seo-core-write.service';
import {
  registerSeoMetaWriteStages,
  SEO_META_WRITE_TASK_KIND,
} from './seo-meta-write/seo-meta-write.constants';
import { SeoMetaWriteHandler } from './seo-meta-write/seo-meta-write.handler';
import { SeoMetaWriteService } from './seo-meta-write/seo-meta-write.service';
import { FAQ_WRITE_TASK_KIND, registerFaqWriteStages } from './faq-write/faq-write.constants';
import { FaqWriteHandler } from './faq-write/faq-write.handler';
import { FaqWriteService } from './faq-write/faq-write.service';

/**
 * Автоперевод книги (F05): исходник по D8, блоки главы, отпечаток текста, досье и глоссарий
 * (`F05-2`), нарезка, перевод куска и сравнение моделей на главе (`F05-3`), шаги запуска
 * перевода по языкам (`F05-4`), повтор и правка куска (`F05-7v`), заготовки Summary (`F05-10`).
 * Этапы, виды задач и виды операций `dossier`, `compare`, `translation_run`, `translation_retry`
 * и `draft` регистрируются здесь: исполнитель стартует в `onApplicationBootstrap`,
 * после этого `onModuleInit`.
 */
@Module({
  // `BookSummaryModule` - запись хода пересказа `F06-2` теми же сервисами, что ручки Summary;
  // `BookAnalysisModule` - запись хода анализа `F07` тем же путём, что импорт `F03` (`saveGuarded`).
  imports: [
    LlmModule,
    LlmWorkerModule,
    BookVersionModule,
    ChapterModule,
    BookSummaryModule,
    BookAnalysisModule,
    // Исходящие запросы к адресам из ответа модели - только через него (`F07-2a`, `tech.md` §4).
    SourceFetchModule,
    // Запись хода мира `F08-4a` - импортом мира `BookWorldService.saveEntity`, как ручка PUT сущности.
    BookWorldModule,
    // Загрузка файла иллюстрации героя (`F08-11d-3`): файл кладёт `WorldImageService`.
    StorageModule,
    // Запись хода «Build SEO core» `F09-3` - `SeoCoreService.writeBuild` под замком ядра;
    // покрытие `main_faq` хода «Write FAQ» `F09-7a` - `SeoUsageService`.
    SeoCoreModule,
  ],
  controllers: [
    DossierController,
    TranslationCompareController,
    TranslationRunController,
    TranslationChunksController,
    ContentDraftController,
    TextReviseController,
    WorldImageController,
  ],
  providers: [
    TranslationSourceService,
    DossierEstimatesService,
    DossierBuilderService,
    DossierDemandService,
    DossierService,
    DossierTasksHandler,
    TranslationCompareService,
    CompareTasksHandler,
    TranslationRunService,
    TranslationRunReportService,
    RunStepSupportService,
    ContextRunStepsService,
    ChunkRunStepsService,
    AssemblyRunStepsService,
    FinalCheckRunStepsService,
    MetadataDraftRunStepsService,
    TranslationRunTasksHandler,
    TranslationDraftService,
    ChunkRewriteService,
    ChunkRetryService,
    ChunkRetryHandler,
    ContentDraftService,
    AutoTextReadService,
    ContentDraftTasksHandler,
    SummaryWriteFields,
    SummaryWriteHandler,
    SummaryWriteService,
    AnalysisWriteFields,
    AnalysisWriteHandler,
    AnalysisWriteService,
    WorldWriteFields,
    WorldWriteHandler,
    WorldWriteService,
    SeoCoreWriteHandler,
    SeoCoreWriteService,
    SeoMetaWriteHandler,
    SeoMetaWriteService,
    FaqWriteHandler,
    FaqWriteService,
    TextReviseHandler,
    TextReviseService,
    ContentAutostartHandler,
    WorldImageService,
    WorldImageHandler,
  ],
})
export class TranslationModule implements OnModuleInit {
  constructor(
    private readonly stages: LlmStageRegistry,
    private readonly handlers: LlmTaskHandlerRegistry,
    private readonly kinds: LlmOperationKindRegistry,
    private readonly dossierTasks: DossierTasksHandler,
    private readonly compareTasks: CompareTasksHandler,
    private readonly runTasks: TranslationRunTasksHandler,
    private readonly retryTasks: ChunkRetryHandler,
    private readonly draftTasks: ContentDraftTasksHandler,
    private readonly summaryWriteTasks: SummaryWriteHandler,
    private readonly analysisWriteTasks: AnalysisWriteHandler,
    private readonly worldWriteTasks: WorldWriteHandler,
    private readonly seoCoreWriteTasks: SeoCoreWriteHandler,
    private readonly seoMetaWriteTasks: SeoMetaWriteHandler,
    private readonly faqWriteTasks: FaqWriteHandler,
    private readonly textReviseTasks: TextReviseHandler,
    private readonly autostartTasks: ContentAutostartHandler,
    private readonly worldImageTasks: WorldImageHandler,
  ) {}

  onModuleInit(): void {
    for (const definition of DOSSIER_STAGE_DEFINITIONS) this.stages.register(definition);
    this.handlers.register(DOSSIER_TASK_KIND, this.dossierTasks.dossierHandler);
    this.handlers.register(GLOSSARY_TASK_KIND, this.dossierTasks.glossaryHandler);
    this.kinds.register('dossier', this.dossierTasks);
    for (const definition of TRANSLATE_STAGE_DEFINITIONS) this.stages.register(definition);
    for (const definition of CHECK_STAGE_DEFINITIONS) this.stages.register(definition);
    for (const definition of METADATA_STAGE_DEFINITIONS) this.stages.register(definition);
    for (const definition of FINAL_CHECK_STAGE_DEFINITIONS) this.stages.register(definition);
    this.handlers.register(COMPARE_TASK_KIND, this.compareTasks.handler);
    this.kinds.register('compare', this.compareTasks);
    this.handlers.register(TRANSLATION_RUN_TASK_KIND, this.runTasks.handler);
    this.kinds.register('translation_run', this.runTasks);
    this.handlers.register(TRANSLATION_RETRY_KIND, this.retryTasks.handler);
    this.kinds.register('translation_retry', this.retryTasks);
    this.handlers.register(CONTENT_DRAFT_TASK_KIND, this.draftTasks.handler);
    this.kinds.register('draft', this.draftTasks);
    registerSummaryWriteStages(this.stages);
    // Ход пересказа (`F06-2`): операция вида `draft` - «Continue» и отмена идут через `draftTasks`.
    this.handlers.register(SUMMARY_WRITE_TASK_KIND, this.summaryWriteTasks.handler);
    registerAnalysisWriteStages(this.stages);
    // Ход анализа (`F07-1a`): операция вида `draft` - отмена идёт через `draftTasks`; «Continue» - `F07-1b`.
    this.handlers.register(ANALYSIS_WRITE_TASK_KIND, this.analysisWriteTasks.handler);
    registerWorldWriteStages(this.stages);
    // Ход мира (`F08-4a`): операция вида `draft` - «Continue» и отмена идут через `draftTasks`.
    this.handlers.register(WORLD_WRITE_TASK_KIND, this.worldWriteTasks.handler);
    registerSeoCoreWriteStages(this.stages);
    // Ход «Build SEO core» (`F09-3`): операция вида `draft` - «Continue» и отмена идут через `draftTasks`.
    this.handlers.register(SEO_CORE_WRITE_TASK_KIND, this.seoCoreWriteTasks.handler);
    registerSeoMetaWriteStages(this.stages);
    // Ход «Generate meta from core» (`F09-6`): операция вида `draft` - «Continue» и отмена через `draftTasks`.
    this.handlers.register(SEO_META_WRITE_TASK_KIND, this.seoMetaWriteTasks.handler);
    registerFaqWriteStages(this.stages);
    // Ход «Write FAQ» (`F09-7a`): операция вида `draft` - «Continue» и отмена через `draftTasks`.
    this.handlers.register(FAQ_WRITE_TASK_KIND, this.faqWriteTasks.handler);
    registerTextReviseStages(this.stages);
    // Ход «Revise» (`F10-1`): операция цели вида `draft` - «Continue» и отмена через `draftTasks`.
    this.handlers.register(TEXT_REVISE_TASK_KIND, this.textReviseTasks.handler);
    // Автозапуск раздела по `done` языка (`F06-5`): операция вида `draft` - «Continue» и отмена
    // идут через `draftTasks` (решение арбитра `F06 | F06-5`, Р4).
    this.handlers.register(CONTENT_AUTOSTART_TASK_KIND, this.autostartTasks.handler);
    // Автозапуск анализа (`F07-3b`) - тот же обработчик своим видом задачи: прежний образ её не
    // забирает (решение арбитра `F07 | F07-3b`, /qa круг 1).
    this.handlers.register(ANALYSIS_AUTOSTART_TASK_KIND, this.autostartTasks.handler);
    // Автозапуск мира (`F08-9b`) - тот же обработчик своим видом задачи (как `F07-3b`).
    this.handlers.register(WORLD_AUTOSTART_TASK_KIND, this.autostartTasks.handler);
    // Автозапуск сборки SEO-ядра перед разделами (`F09-8`) - тот же обработчик своим видом задачи.
    this.handlers.register(SEO_CORE_AUTOSTART_TASK_KIND, this.autostartTasks.handler);
    // Генерация иллюстрации снята (`F08-11d-1`): этапа `world_image` в реестре нет, задачи вида,
    // оставшиеся от прежней генерации, закрывает сливной обработчик - `failed` без вызова модели.
    this.handlers.register(WORLD_IMAGE_TASK_KIND, this.worldImageTasks.handler);
  }
}
