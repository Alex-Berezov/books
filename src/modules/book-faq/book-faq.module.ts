import { Module } from '@nestjs/common';
import { SeoCoreModule } from '../seo-core/seo-core.module';
import { BookFaqController } from './book-faq.controller';
import { BookFaqService } from './book-faq.service';

/**
 * Пары блока «Вопросы о книге» версии (`F09-7a`): ручки админки и правила записи. Предел пар и ключей
 * пары — `shared/constants/faq.ts`, замок пар версии — `book-faq.lock.ts`, запись пар модели —
 * `book-faq.write.ts`. Ход `faq_write` живёт в модуле перевода и берёт замок и запись этими файлами,
 * а не модулем: сервис наружу не отдаётся.
 */
@Module({
  imports: [SeoCoreModule],
  controllers: [BookFaqController],
  providers: [BookFaqService],
})
export class BookFaqModule {}
