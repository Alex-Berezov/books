import { Module } from '@nestjs/common';
import { SeoCoreController } from './seo-core.controller';
import { SeoCoreService } from './seo-core.service';

/**
 * SEO-ядро версии (F09): данные, ручки вкладки «SEO», затравка и правила распределения.
 */
@Module({
  controllers: [SeoCoreController],
  providers: [SeoCoreService],
})
export class SeoCoreModule {}
