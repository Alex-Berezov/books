import type { PrismaService } from '../../../prisma/prisma.service';
import type { LlmBudgetService } from '../../llm/llm-budget.service';
import type { LlmService } from '../../llm/llm.service';
import type { LlmTaskService } from '../../llm-worker/llm-task.service';
import type { SeoCoverage } from '../../seo-core/seo-coverage';
import type { ContentDraftService } from '../content-draft/content-draft.service';
import type { SummaryWriteFields } from './summary-write.fields';
import type { SummaryWriteHandler } from './summary-write.handler';
import { SummaryWriteService } from './summary-write.service';

// Ответ операции собирается своим маппером; здесь проверяется поле сводки, а не поля операции.
jest.mock('../../llm-worker/llm-operation.mapper', () => ({ toOperationDto: () => null }));

/**
 * Сводка покрытия хода пересказа в ответе (`F09-6`, решения `F09 | F09-5 круг 2` B и `F09 | F09-6`
 * Q7): есть в данных хода — в ответе со всеми полями предупреждений; нет — поля в ответе нет.
 */
describe('SummaryWriteService: the SEO coverage in the run answer (F09-6)', () => {
  const coverage: SeoCoverage = {
    primaryUsed: 1,
    primaryTotal: 2,
    keywords: [{ id: 'k1', phrase: 'oblomov summary', primary: true, found: true, exact: 2 }],
    warnings: [{ kind: 'primary_missing', phrase: 'oblomov plot' }],
  };

  function setup(data: object) {
    const row = {
      id: 'd1',
      kind: 'summary_write',
      status: 'failed',
      bookVersionId: 'v1',
      language: 'en',
      failedReason: null,
      operationId: 'op-1',
      operation: { id: 'op-1', status: 'failed' },
      data,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const prisma = {
      contentDraft: { findUnique: jest.fn().mockResolvedValue(row) },
      llmOperation: { findMany: jest.fn().mockResolvedValue([]) },
      llmTask: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
    };
    return new SummaryWriteService(
      prisma as unknown as PrismaService,
      {} as LlmService,
      {} as LlmBudgetService,
      {} as LlmTaskService,
      {} as ContentDraftService,
      { chapterChanges: jest.fn().mockResolvedValue([]) } as unknown as SummaryWriteFields,
      {} as SummaryWriteHandler,
    );
  }

  it('the coverage of the run data comes with every warning field', async () => {
    const dto = await setup({ items: [], seoCoverage: coverage }).get('d1');
    expect(dto.seoCoverage).toEqual({
      primaryUsed: 1,
      primaryTotal: 2,
      keywords: coverage.keywords,
      warnings: [
        { kind: 'primary_missing', phrase: 'oblomov plot', exact: null, page: null, share: null },
      ],
    });
  });

  it('no coverage in the run data — no field in the answer', async () => {
    expect(await setup({ items: [] }).get('d1')).not.toHaveProperty('seoCoverage');
  });
});
