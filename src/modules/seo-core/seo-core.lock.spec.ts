import type { Prisma } from '@prisma/client';
import { lockExistingSeoCore, lockSeoCore, SEO_CORE_TX } from './seo-core.lock';

/**
 * Замок ядра (L-019): писатели ядра создают его и берут `FOR UPDATE`, пересчёт покрытия только
 * берёт замок существующего ядра и не создаёт его (ревью `F09-5` круг 3, tests).
 */
describe('seo-core.lock', () => {
  function txMock(core: { id: string } | null) {
    const order: string[] = [];
    const tx = {
      seoCore: {
        upsert: jest.fn().mockImplementation(() => {
          order.push('upsert');
          return Promise.resolve({ id: 'core-new' });
        }),
        findUnique: jest.fn().mockImplementation(() => {
          order.push('find');
          return Promise.resolve(core);
        }),
      },
      $queryRaw: jest.fn().mockImplementation(() => {
        order.push('lock');
        return Promise.resolve([]);
      }),
    };
    return { tx, order, client: tx as unknown as Prisma.TransactionClient };
  }

  const lockSql = (call: unknown[]) => (call[0] as TemplateStringsArray).join('?');

  it('the transaction options of every core writer (L-020)', () => {
    expect(SEO_CORE_TX).toEqual({ timeout: 30_000, maxWait: 10_000 });
  });

  it('lockSeoCore: creates the core, then locks its row by id', async () => {
    const { tx, order, client } = txMock(null);
    await expect(lockSeoCore(client, 'v1')).resolves.toEqual({ id: 'core-new' });
    expect(order).toEqual(['upsert', 'lock']);
    expect(tx.seoCore.upsert).toHaveBeenCalledWith({
      where: { bookVersionId: 'v1' },
      create: { bookVersionId: 'v1' },
      update: {},
      select: { id: true },
    });
    expect(lockSql(tx.$queryRaw.mock.calls[0] as unknown[])).toBe(
      'SELECT "id" FROM "SeoCore" WHERE "id" = ? FOR UPDATE',
    );
    expect((tx.$queryRaw.mock.calls[0] as unknown[])[1]).toBe('core-new');
  });

  it('lockExistingSeoCore: locks the existing core row by its id, never creates', async () => {
    const { tx, order, client } = txMock({ id: 'core1' });
    await expect(lockExistingSeoCore(client, 'v1')).resolves.toEqual({ id: 'core1' });
    expect(order).toEqual(['find', 'lock']);
    expect(tx.seoCore.findUnique).toHaveBeenCalledWith({
      where: { bookVersionId: 'v1' },
      select: { id: true },
    });
    expect(tx.seoCore.findUnique).toHaveBeenCalledTimes(1);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.seoCore.upsert).toHaveBeenCalledTimes(0);
    expect(lockSql(tx.$queryRaw.mock.calls[0] as unknown[])).toBe(
      'SELECT "id" FROM "SeoCore" WHERE "id" = ? FOR UPDATE',
    );
    expect((tx.$queryRaw.mock.calls[0] as unknown[])[1]).toBe('core1');
  });

  it('lockExistingSeoCore: no core - null, no lock and no create', async () => {
    const { tx, client } = txMock(null);
    await expect(lockExistingSeoCore(client, 'v1')).resolves.toBeNull();
    expect(tx.$queryRaw).toHaveBeenCalledTimes(0);
    expect(tx.seoCore.upsert).toHaveBeenCalledTimes(0);
  });
});
