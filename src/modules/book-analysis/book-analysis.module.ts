import { Module } from '@nestjs/common';
import { SeoCoreModule } from '../seo-core/seo-core.module';
import { BookAnalysisService } from './book-analysis.service';
import { BookAnalysisController } from './book-analysis.controller';

/**
 * `BookAnalysisService` экспортируется ради записи хода анализа `F07` (`saveGuarded`, решение
 * арбитра `F07 | F07-1`, В5): чтение `getByVersion` (черновик и анализ без ядра — только редактору) идёт только ручкой.
 */
@Module({
  // Отметка покрытия SEO-ядра после ручного сохранения анализа (`F09-5`).
  imports: [SeoCoreModule],
  controllers: [BookAnalysisController],
  providers: [BookAnalysisService],
  exports: [BookAnalysisService],
})
export class BookAnalysisModule {}
