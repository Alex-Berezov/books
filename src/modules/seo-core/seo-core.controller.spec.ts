import { GUARDS_METADATA } from '@nestjs/common/constants';
import type { Response } from 'express';
import { Role, ROLES_KEY } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { SeoCoreController } from './seo-core.controller';
import type { SeoCoreService } from './seo-core.service';

/**
 * Контроллер вкладки «SEO» (хвост F09-1, ревью круга 5: без юнит-спеки): права `admin` +
 * `content_manager` через `RolesGuard`, ручки только передают id и тело сервису (по одному вызову),
 * выгрузка — приватным файлом с именем от сервиса.
 */
describe('SeoCoreController (F09-1)', () => {
  function setup() {
    const service = {
      get: jest.fn().mockResolvedValue({ versionId: 'v1' }),
      add: jest.fn().mockResolvedValue({ id: 'k1' }),
      bulk: jest.fn().mockResolvedValue({ updated: 2 }),
      update: jest.fn().mockResolvedValue({ id: 'k1' }),
      exportCsv: jest.fn().mockResolvedValue({ fileName: 'seo-core-en-v1.csv', csv: 'a,b\r\n' }),
    };
    return { controller: new SeoCoreController(service as unknown as SeoCoreService), service };
  }

  it('is guarded by JWT and roles: admin and content manager', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, SeoCoreController)).toEqual([
      JwtAuthGuard,
      RolesGuard,
    ]);
    expect(Reflect.getMetadata(ROLES_KEY, SeoCoreController)).toEqual([
      Role.Admin,
      Role.ContentManager,
    ]);
  });

  it('passes the id and the body to the service once each', async () => {
    const { controller, service } = setup();
    await expect(controller.getCore('v1')).resolves.toEqual({ versionId: 'v1' });
    expect(service.get).toHaveBeenCalledTimes(1);
    expect(service.get).toHaveBeenCalledWith('v1');

    const add = { phrase: 'oblomov sofa', target: 'main_faq' as const };
    await expect(controller.addKeyword('v1', add)).resolves.toEqual({ id: 'k1' });
    expect(service.add).toHaveBeenCalledTimes(1);
    expect(service.add).toHaveBeenCalledWith('v1', add);

    const bulk = { ids: ['k1', 'k2'], target: 'summary' as const };
    await expect(controller.moveKeywords('v1', bulk)).resolves.toEqual({ updated: 2 });
    expect(service.bulk).toHaveBeenCalledTimes(1);
    expect(service.bulk).toHaveBeenCalledWith('v1', bulk);

    const update = { target: 'excluded' as const, excludeReason: 'dup' };
    await expect(controller.updateKeyword('k1', update)).resolves.toEqual({ id: 'k1' });
    expect(service.update).toHaveBeenCalledTimes(1);
    expect(service.update).toHaveBeenCalledWith('k1', update);
  });

  it('exports the CSV as a private attachment with the file name of the service', async () => {
    const { controller, service } = setup();
    const headers = new Map<string, string>();
    const res = {
      setHeader: jest.fn((name: string, value: string) => headers.set(name, value)),
      vary: jest.fn(),
      end: jest.fn(),
    };
    await controller.exportCsv('v1', res as unknown as Response);
    expect(service.exportCsv).toHaveBeenCalledTimes(1);
    expect(service.exportCsv).toHaveBeenCalledWith('v1');
    expect(Object.fromEntries(headers)).toEqual({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Length': '5',
      'Content-Disposition': 'attachment; filename="seo-core-en-v1.csv"',
      'Cache-Control': 'private, no-store',
    });
    expect(res.vary).toHaveBeenCalledTimes(1);
    expect(res.vary).toHaveBeenCalledWith('Authorization');
    expect(res.end).toHaveBeenCalledTimes(1);
    expect((res.end.mock.calls[0] as [Buffer])[0].toString('utf8')).toBe('a,b\r\n');
  });
});
