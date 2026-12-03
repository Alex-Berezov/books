import { Module } from '@nestjs/common';
import { GeoBlockModule } from '../geo-block/geo-block.module';
import { SeoCoreModule } from '../seo-core/seo-core.module';
import { BookSummaryService } from './book-summary.service';
import { BookSummarySectionsService } from './book-summary-sections.service';
import { BookSummaryController } from './book-summary.controller';

@Module({
  // `GeoBlockModule` — за `GeoBlockRuleService` (претензия на разделах); `SeoCoreModule` — за
  // `SeoUsageService` (пересчёт `usage` ключей после ручного сохранения текста, `F09-5`).
  imports: [GeoBlockModule, SeoCoreModule],
  controllers: [BookSummaryController],
  providers: [BookSummaryService, BookSummarySectionsService],
  exports: [BookSummaryService, BookSummarySectionsService],
})
export class BookSummaryModule {}
