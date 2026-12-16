import { PrismaService } from '../../prisma/prisma.service';
import { MEDIA_URL_COLUMNS } from './media-url-columns';

/** Все значения `contains` в условии `where`, на любой глубине. */
const containsValues = (node: unknown): string[] => {
  if (Array.isArray(node)) return node.flatMap(containsValues);
  if (node && typeof node === 'object') {
    return Object.entries(node).flatMap(([key, value]) =>
      key === 'contains' && typeof value === 'string' ? [value] : containsValues(value),
    );
  }
  return [];
};

/** Клиент, у которого любая модель отдаёт пусто и запоминает условия своих `findMany`. */
const recordingPrisma = (): { prisma: PrismaService; wheres: unknown[] } => {
  const wheres: unknown[] = [];
  const model = {
    findMany: jest.fn((args: { where: unknown }) => {
      wheres.push(args.where);
      return Promise.resolve([]);
    }),
  };
  const prisma = new Proxy({}, { get: () => model }) as unknown as PrismaService;
  return { prisma, wheres };
};

describe('MEDIA_URL_COLUMNS: ключ в поиске — символы, а не подстановки (LEGACY-471, T222)', () => {
  it.each(MEDIA_URL_COLUMNS.map((column) => [column.field, column] as const))(
    '%s экранирует %%, _ и обратную косую в ключе',
    async (_field, column) => {
      const { prisma, wheres } = recordingPrisma();

      await column.find(prisma, ['covers/a_b%c\\d.png'], 1);

      expect(containsValues(wheres)).toEqual(['covers/a\\_b\\%c\\\\d.png']);
    },
  );
});
