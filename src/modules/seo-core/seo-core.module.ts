import { Module } from '@nestjs/common';
import { SeoCoreController } from './seo-core.controller';
import { SeoCoreService } from './seo-core.service';
import { SeoUsageService } from './seo-usage.service';
import { DataForSeoClient } from './providers/dataforseo.client';
import { GscClient } from './providers/gsc.client';
import { SeoProviderHttp } from './providers/provider-http';
import { SeoProvidersConfig } from './providers/seo-providers.config';

/**
 * SEO-ядро версии (F09): данные, ручки вкладки «SEO», затравка, запись сборки и правила распределения;
 * провайдеры частоты и GSC (`F09-4`) — клиенты для хода сборки; покрытие ключами (`F09-5`).
 * Модуль-лист: `imports` нет и не будет — его импортируют `BookSummaryModule`, `BookAnalysisModule`,
 * `BookWorldModule`, `BookVersionModule` и `TranslationModule`; импорт любого из них сюда замкнёт
 * кольцо модулей. Файлы других модулей (`book-world-data.ts`, DTO-пределы) берутся напрямую.
 */
@Module({
  controllers: [SeoCoreController],
  providers: [
    SeoCoreService,
    SeoUsageService,
    SeoProvidersConfig,
    SeoProviderHttp,
    DataForSeoClient,
    GscClient,
  ],
  // Запись сборки и провайдеры — ход «Build SEO core» (`F09-3`, `F09-4`) в модуле перевода;
  // `SeoUsageService` — ключи и покрытие ходов пересказа, анализа и мира и ручных правок (`F09-5`).
  exports: [SeoCoreService, SeoUsageService, SeoProvidersConfig, DataForSeoClient, GscClient],
})
export class SeoCoreModule {}
