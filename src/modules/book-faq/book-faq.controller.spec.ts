import { HttpStatus } from '@nestjs/common';
import { GUARDS_METADATA, HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { Role, ROLES_KEY } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { BookFaqController } from './book-faq.controller';
import type { BookFaqService } from './book-faq.service';

/**
 * Ручки пар FAQ (`F09-7a`, решение арбитра Q4): права `admin` + `content_manager` через
 * `RolesGuard` на весь контроллер, удаление — 204, отметка «прочитано» — 200; ручки только
 * передают id и тело сервису, по одному вызову.
 */
describe('BookFaqController (F09-7a)', () => {
  function setup() {
    const service = {
      list: jest.fn().mockResolvedValue([{ id: 'f1' }]),
      create: jest.fn().mockResolvedValue({ id: 'f1' }),
      reorder: jest.fn().mockResolvedValue([{ id: 'f2' }, { id: 'f1' }]),
      update: jest.fn().mockResolvedValue({ id: 'f1' }),
      remove: jest.fn().mockResolvedValue(undefined),
      markRead: jest.fn().mockResolvedValue({ id: 'f1', status: 'read' }),
    };
    return { controller: new BookFaqController(service as unknown as BookFaqService), service };
  }

  it('is guarded by JWT and roles: admin and content manager', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, BookFaqController)).toEqual([
      JwtAuthGuard,
      RolesGuard,
    ]);
    expect(Reflect.getMetadata(ROLES_KEY, BookFaqController)).toEqual([
      Role.Admin,
      Role.ContentManager,
    ]);
  });

  it('DELETE answers 204, POST read answers 200', () => {
    const handler = (name: 'remove' | 'markRead') =>
      Object.getOwnPropertyDescriptor(BookFaqController.prototype, name)?.value as object;
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler('remove'))).toBe(HttpStatus.NO_CONTENT);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler('markRead'))).toBe(HttpStatus.OK);
  });

  it('passes the id and the body to the service once each', async () => {
    const { controller, service } = setup();
    await expect(controller.list('v1')).resolves.toEqual([{ id: 'f1' }]);
    expect(service.list).toHaveBeenCalledWith('v1');

    const create = { question: 'Q?', answer: 'A.' };
    await expect(controller.create('v1', create)).resolves.toEqual({ id: 'f1' });
    expect(service.create).toHaveBeenCalledWith('v1', create);

    const order = { ids: ['f2', 'f1'] };
    await expect(controller.reorder('v1', order)).resolves.toEqual([{ id: 'f2' }, { id: 'f1' }]);
    expect(service.reorder).toHaveBeenCalledWith('v1', order);

    const update = { isSpoiler: true };
    const seen = { expectedUpdatedAt: '2026-12-30T10:00:00.000Z' };
    await expect(controller.update('f1', seen, update)).resolves.toEqual({ id: 'f1' });
    expect(service.update).toHaveBeenCalledWith('f1', update, seen);

    await expect(controller.remove('f1')).resolves.toBeUndefined();
    expect(service.remove).toHaveBeenCalledWith('f1');

    await expect(controller.markRead('f1')).resolves.toEqual({ id: 'f1', status: 'read' });
    expect(service.markRead).toHaveBeenCalledWith('f1');

    for (const fn of Object.values(service)) expect(fn).toHaveBeenCalledTimes(1);
  });
});
