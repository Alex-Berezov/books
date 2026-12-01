import { Module } from '@nestjs/common';
import { SeoCoreController } from './seo-core.controller';
import { SeoCoreService } from './seo-core.service';

/**
 * SEO-ядро версии (F09): данные, ручки вкладки «SEO», затравка, запись сборки и правила распределения.
 */
@Module({
  controllers: [SeoCoreController],
  providers: [SeoCoreService],
  // Запись сборки — ход «Build SEO core» (`F09-3`) в модуле перевода.
  exports: [SeoCoreService],
})
export class SeoCoreModule {}
