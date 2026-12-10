import { AudioChapterService } from './audio-chapter.service';
import { PUBLIC_AUDIO_CHAPTER_SELECT } from '../../common/selects/public-audio-chapter.select';
import { RightsContentHashService } from '../rights-intake/rights-content-hash.service';
import {
  ClearanceLockFake,
  createClearanceLockFake,
} from '../../common/testing/clearance-lock-fake';
import { PrismaService } from '../../prisma/prisma.service';
import { GeoBlockRuleService } from '../geo-block/geo-block-rule.service';
import { AdminAuditService } from '../../shared/admin-audit/admin-audit.service';

const createPrismaStub = () => {
  const stub = {
    bookVersion: { findUnique: jest.fn().mockResolvedValue({ id: 'v1' }) },
    mediaAsset: { findUnique: jest.fn() },
    audioChapter: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: 'a1' }),
      update: jest.fn().mockResolvedValue({ id: 'a1' }),
      delete: jest.fn().mockResolvedValue({ id: 'a1' }),
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(stub),
  };
  return stub;
};

/**
 * `LEGACY-368`: запись аудиоглавы и пометка stale идут внутри транзакции под замком группы
 * клиренса. Запись мимо обёртки снова даёт 40P01 со встречной правкой соседней версии.
 */
describe('AudioChapterService clearance lock', () => {
  let prisma: ReturnType<typeof createPrismaStub>;
  let hash: { checkVersionStaleness: jest.Mock };
  let clearanceLock: ClearanceLockFake;
  let adminAudit: { record: jest.Mock };
  let seen: string[];
  let service: AudioChapterService;

  beforeEach(() => {
    prisma = createPrismaStub();
    clearanceLock = createClearanceLockFake(prisma);
    adminAudit = { record: jest.fn().mockResolvedValue(undefined) };
    seen = [];
    const track = (name: string, result: unknown) => (): Promise<unknown> => {
      seen.push(`${name}:${clearanceLock.isLocked() ? 'locked' : 'open'}`);
      return Promise.resolve(result);
    };
    prisma.audioChapter.create.mockImplementation(track('write', { id: 'a1' }));
    prisma.audioChapter.update.mockImplementation(track('write', { id: 'a1' }));
    prisma.audioChapter.delete.mockImplementation(track('write', { id: 'a1' }));
    hash = { checkVersionStaleness: jest.fn(track('stale', undefined)) };
    service = new AudioChapterService(
      prisma as unknown as PrismaService,
      hash as unknown as RightsContentHashService,
      { assertAccess: jest.fn() } as unknown as GeoBlockRuleService,
      clearanceLock.service,
      adminAudit as unknown as AdminAuditService,
    );
  });

  const allUnderOneLock = () => {
    expect(clearanceLock.lockedVersions).toEqual(['v1']);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((entry) => entry.endsWith(':locked'))).toBe(true);
    expect(seen[seen.length - 1]).toBe('stale:locked');
  };

  it('create', async () => {
    await service.create('v1', { number: 1, title: 'T', audioUrl: 'https://a/1.mp3', duration: 1 });

    allUnderOneLock();
  });

  it('update', async () => {
    prisma.audioChapter.findUnique.mockResolvedValue({ id: 'a1', bookVersionId: 'v1', number: 1 });

    await service.update('a1', { title: 'T2' });

    allUnderOneLock();
  });

  it('remove', async () => {
    prisma.audioChapter.findUnique.mockResolvedValue({ id: 'a1', bookVersionId: 'v1' });

    await service.remove('a1', 'admin-1');

    allUnderOneLock();
  });

  /**
   * `LEGACY-015`, пачка `T19`. Проверяется состав события и то, что удаление
   * по-прежнему идёт под замком группы.
   *
   * ⚠️ Момент вызова `adminAudit.record` в `seen` не отслеживается — туда попадают
   * только операции `prisma` (`write`) и пересчёт свежести (`stale`). Значит переезд
   * записи журнала за `checkVersionStaleness` этот тест не поймает; комментарий
   * уточнён по находке круга 2 ревью 20.09.2026, чтобы не обещать проверки,
   * которой здесь нет.
   */
  it('remove пишет AUDIO_CHAPTER_DELETED под замком группы', async () => {
    prisma.audioChapter.findUnique.mockResolvedValue({ id: 'a1', bookVersionId: 'v1' });

    await service.remove('a1', 'admin-1');

    allUnderOneLock();
    expect(adminAudit.record).toHaveBeenCalledTimes(1);
    expect(adminAudit.record.mock.calls[0][1]).toEqual({
      action: 'AUDIO_CHAPTER_DELETED',
      targetType: 'AUDIO_CHAPTER',
      targetId: 'a1',
      actorUserId: 'admin-1',
      payload: { bookVersionId: 'v1' },
    });
  });

  it('reorder', async () => {
    prisma.audioChapter.findMany
      .mockResolvedValueOnce([{ id: 'a1' }, { id: 'a2' }])
      .mockResolvedValueOnce([{ id: 'a2' }, { id: 'a1' }]);

    await service.reorder('v1', ['a2', 'a1']);

    allUnderOneLock();
  });
});

/** LEGACY-515: сверка `expectedUpdatedAt` с аудиоглавой до замка и под ним. */
describe('AudioChapterService update: expectedUpdatedAt', () => {
  const seen = '2026-12-09T10:00:00.000Z';
  const stored = (updatedAt: string, number = 1) => ({
    id: 'a1',
    bookVersionId: 'v1',
    number,
    updatedAt: new Date(updatedAt),
  });
  let prisma: ReturnType<typeof createPrismaStub>;
  let clearanceLock: ClearanceLockFake;
  let service: AudioChapterService;

  beforeEach(() => {
    prisma = createPrismaStub();
    clearanceLock = createClearanceLockFake(prisma);
    service = new AudioChapterService(
      prisma as unknown as PrismaService,
      { checkVersionStaleness: jest.fn() } as unknown as RightsContentHashService,
      { assertAccess: jest.fn() } as unknown as GeoBlockRuleService,
      clearanceLock.service,
      {} as AdminAuditService,
    );
  });

  it('изменили после чтения до замка — 409 RECORD_CHANGED, записи нет', async () => {
    const reads: string[] = [];
    const reply = (row: unknown) => (): Promise<unknown> => {
      reads.push(clearanceLock.isLocked() ? 'locked' : 'open');
      return Promise.resolve(row);
    };
    prisma.audioChapter.findUnique
      .mockImplementationOnce(reply(stored(seen)))
      .mockImplementationOnce(reply(stored('2026-12-09T10:00:00.001Z')));
    await expect(
      service.update('a1', { transcript: 'T', expectedUpdatedAt: seen }),
    ).rejects.toMatchObject({ status: 409, response: { code: 'RECORD_CHANGED' } });
    expect(prisma.audioChapter.update).not.toHaveBeenCalled();
    // Сверка от гонки — только та, что под замком, и по своей строке.
    expect(reads).toEqual(['open', 'locked']);
    expect(prisma.audioChapter.findUnique.mock.calls[1]).toEqual([
      { where: { id: 'a1' }, select: { updatedAt: true } },
    ]);
  });

  it('изменили до открытия запроса — 409 до замка', async () => {
    prisma.audioChapter.findUnique.mockResolvedValue(stored('2026-12-09T11:00:00.000Z'));
    await expect(
      service.update('a1', { description: 'D', expectedUpdatedAt: seen }),
    ).rejects.toMatchObject({ status: 409, response: { code: 'RECORD_CHANGED' } });
    expect(prisma.audioChapter.update).not.toHaveBeenCalled();
    expect(clearanceLock.lockedVersions).toEqual([]);
  });

  it('совпало — запись идёт, поле сверки в неё не попадает', async () => {
    prisma.audioChapter.findUnique.mockResolvedValue(stored(seen));
    await service.update('a1', { transcript: 'T', expectedUpdatedAt: seen });
    expect(prisma.audioChapter.update.mock.calls).toEqual([
      [{ where: { id: 'a1' }, data: { transcript: 'T' } }],
    ]);
  });

  it('главу переставили, её прежний номер занят — 409, а не «номер занят»', async () => {
    prisma.audioChapter.findUnique.mockResolvedValue(stored('2026-12-09T11:00:00.000Z', 3));
    prisma.audioChapter.findFirst.mockResolvedValue({ id: 'a2' });
    await expect(
      service.update('a1', { number: 1, expectedUpdatedAt: seen }),
    ).rejects.toMatchObject({ status: 409, response: { code: 'RECORD_CHANGED' } });
  });

  it('глава пропала до замка — 404', async () => {
    prisma.audioChapter.findUnique.mockResolvedValueOnce(stored(seen)).mockResolvedValueOnce(null);
    await expect(
      service.update('a1', { title: 'T', expectedUpdatedAt: seen }),
    ).rejects.toMatchObject({ status: 404 });
    expect(prisma.audioChapter.update).not.toHaveBeenCalled();
  });

  it('без поля сверки нет — прежний бандл сохраняет', async () => {
    prisma.audioChapter.findUnique.mockResolvedValue(stored('2026-12-09T11:00:00.000Z'));
    await service.update('a1', { title: 'T' });
    expect(prisma.audioChapter.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.audioChapter.update).toHaveBeenCalledTimes(1);
  });
});

/** `T82` (`LEGACY-016`): исключение из `totalPagesOf`, причина — у `totalPages` в сервисе. */
describe('AudioChapterService totalPages', () => {
  const build = (total: number) => {
    const stub = {
      bookVersion: { findUnique: jest.fn().mockResolvedValue({ id: 'v1', status: 'published' }) },
      audioChapter: {
        findMany: jest.fn().mockReturnValue('findMany'),
        count: jest.fn().mockReturnValue('count'),
      },
      $transaction: jest.fn().mockResolvedValue([[], total]),
    };
    const service = new AudioChapterService(
      stub as unknown as PrismaService,
      {} as RightsContentHashService,
      { assertAccess: jest.fn() } as unknown as GeoBlockRuleService,
      createClearanceLockFake(stub).service,
      {} as AdminAuditService,
    );
    return { service, stub };
  };

  it('пустой список — одна страница', async () => {
    const { service, stub } = build(0);
    const res = await service.listAdmin('v1', 1, 50);
    expect(stub.$transaction).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ total: 0, page: 1, limit: 50, totalPages: 1 });
  });

  /** `LEGACY-518`: публичный список без расшифровки, админский — полный. */
  it('публичный список просит у базы без transcript, админский — целиком', async () => {
    const { service, stub } = build(1);
    await service.listPublic('v1', 1, 50);
    expect(stub.audioChapter.findMany).toHaveBeenCalledTimes(1);
    expect(stub.audioChapter.findMany).toHaveBeenCalledWith({
      where: { bookVersionId: 'v1' },
      orderBy: { number: 'asc' },
      skip: 0,
      take: 50,
      select: PUBLIC_AUDIO_CHAPTER_SELECT,
    });
    expect(Object.keys(PUBLIC_AUDIO_CHAPTER_SELECT).sort()).toEqual([
      'audioUrl',
      'bookVersionId',
      'createdAt',
      'description',
      'duration',
      'id',
      'mediaId',
      'number',
      'title',
      'updatedAt',
    ]);

    stub.audioChapter.findMany.mockClear();
    await service.listAdmin('v1', 1, 50);
    expect(stub.audioChapter.findMany).toHaveBeenCalledTimes(1);
    expect(stub.audioChapter.findMany).toHaveBeenCalledWith({
      where: { bookVersionId: 'v1' },
      orderBy: { number: 'asc' },
      skip: 0,
      take: 50,
      select: undefined,
    });
  });

  it('непустой список считает страницы по limit', async () => {
    const { service } = build(101);
    const res = await service.listAdmin('v1', 1, 50);
    expect(res.totalPages).toBe(3);
  });
});
