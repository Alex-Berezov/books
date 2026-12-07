import { Module } from '@nestjs/common';
import { BookVersionService } from './book-version.service';
import { BookVersionController } from './book-version.controller';
import { PublicationGateService } from './publication-gate.service';
import { RightsIntakeModule } from '../rights-intake/rights-intake.module';
import { GeoBlockModule } from '../geo-block/geo-block.module';
import { RightsLicensesModule } from '../rights-licenses/rights-licenses.module';
import { RightsClaimsModule } from '../rights-claims/rights-claims.module';
import { RightsClearanceModule } from '../rights-clearance/rights-clearance.module';
import { RightsRecheckModule } from '../rights-recheck/rights-recheck.module';
import { RightsLawyerModule } from '../rights-lawyer/rights-lawyer.module';
import { TaxonomyIndexabilityModule } from '../seo/indexability/taxonomy-indexability.module';
import { AdminAuditModule } from '../../shared/admin-audit/admin-audit.module';
import { AuthorModule } from '../author/author.module';
import { SeoCoreModule } from '../seo-core/seo-core.module';

@Module({
  imports: [
    TaxonomyIndexabilityModule,
    RightsIntakeModule,
    GeoBlockModule,
    RightsLicensesModule,
    RightsClaimsModule,
    RightsClearanceModule,
    RightsRecheckModule,
    RightsLawyerModule,
    AdminAuditModule,
    // LEGACY-006: резолвинг authorId по имени живёт в AuthorService — модуль-лист,
    // поэтому кольца с RightsIntakeModule не возникает.
    AuthorModule,
    // F09-5 (S9): пересчёт покрытия ключей описания. Модуль-лист: импортирует только
    // реестр фоновых механизмов (F09-8), кольца нет.
    SeoCoreModule,
  ],
  controllers: [BookVersionController],
  providers: [BookVersionService, PublicationGateService],
  exports: [BookVersionService],
})
export class BookVersionModule {}
