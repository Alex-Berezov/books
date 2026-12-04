import type { SeoCoverage } from '../../seo-core/seo-coverage';
import { emptyWorldData, worldDataJson } from './world-write.data';
import { WorldWriteService } from './world-write.service';

// Ответ операции собирается своим маппером; здесь проверяется поле сводки, а не поля операции.
jest.mock('../../llm-worker/llm-operation.mapper', () => ({ toOperationDto: () => null }));

/**
 * Сводка покрытия хода мира в ответе (`F09-6`, решение `F09 | F09-6` Q7): по сводке на страницу
 * сущности — списком с ключом сущности; нет сводки в данных — поля в ответе нет.
 */
describe('WorldWriteService: the SEO coverage of the entities in the run answer (F09-6)', () => {
  const coverage = (phrase: string): SeoCoverage => ({
    primaryUsed: 0,
    primaryTotal: 1,
    keywords: [{ id: 'k1', phrase, primary: true, found: false, exact: 0 }],
    warnings: [],
  });

  function setup(data: object) {
    const row = {
      id: 'd1',
      kind: 'world_write',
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
    return new WorldWriteService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  }

  it('one coverage per entity page, listed by entity key', async () => {
    const data = {
      ...(worldDataJson(emptyWorldData()) as object),
      seoCoverage: { stolz: coverage('stolz'), olga: coverage('olga') },
    };
    const dto = await setup(data).get('d1');
    expect(dto.seoCoverage?.map((e) => [e.entityKey, e.keywords[0].phrase])).toEqual([
      ['stolz', 'stolz'],
      ['olga', 'olga'],
    ]);
  });

  it('no coverage in the run data — no field in the answer', async () => {
    const dto = await setup(worldDataJson(emptyWorldData()) as object).get('d1');
    expect(dto).not.toHaveProperty('seoCoverage');
  });
});
