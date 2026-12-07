import { PrismaService } from '../../src/prisma/prisma.service';
import {
  SEO_CORE_EXPAND_STAGE,
  SEO_CORE_WRITE_STAGE_DEFINITIONS,
} from '../../src/modules/translation/seo-core-write/seo-core-write.constants';

/**
 * Этап расширения хода «Build SEO core» выключен: автосборка ядра перед разделами (`F09-8`) отказывает
 * на старте без вызовов и трат, и спеки автозапуска разделов считают только свои вызовы.
 */
export async function disableSeoCoreStage(prisma: PrismaService): Promise<void> {
  const definition = SEO_CORE_WRITE_STAGE_DEFINITIONS.find(
    (d) => d.stage === SEO_CORE_EXPAND_STAGE,
  );
  if (!definition) throw new Error('SEO core expand stage is not defined');
  await prisma.llmStageSetting.upsert({
    where: { stage: SEO_CORE_EXPAND_STAGE },
    create: { stage: SEO_CORE_EXPAND_STAGE, model: definition.model, enabled: false },
    update: { enabled: false },
  });
}

export async function resetSeoCoreStage(prisma: PrismaService): Promise<void> {
  await prisma.llmStageSetting.deleteMany({ where: { stage: SEO_CORE_EXPAND_STAGE } });
}
