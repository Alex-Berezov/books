import type { Response } from 'express';
import { createResponseStub } from '../testing/response-stub';
import { PRIVATE_NO_STORE, sendPrivateDownload } from './cache-control';

/**
 * `LEGACY-108`: общая отдача приватного файла `@Res()`-обработчиком (выгрузки прав и SEO-ядра,
 * F09-1). Ответ заканчивается до `PrivateVaryInterceptor`, поэтому оба рубежа кэша — здесь.
 * Заглушка ответа — общая (`response-stub.ts`, `LEGACY-101`): `vary` в ней настоящий.
 */
describe('sendPrivateDownload', () => {
  function stub(initial: Record<string, string> = {}) {
    const res = { ...createResponseStub(initial), end: jest.fn() };
    return res;
  }

  it('sets private no-store, Vary: Authorization, type, length and attachment name', () => {
    const res = stub();
    const buffer = Buffer.from('a,b\r\n', 'utf8');
    sendPrivateDownload(res as unknown as Response, {
      buffer,
      fileName: 'seo"core.csv',
      contentType: 'text/csv; charset=utf-8',
    });
    expect(res.headers).toEqual({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Length': String(buffer.length),
      'Content-Disposition': 'attachment; filename="seocore.csv"',
      'Cache-Control': PRIVATE_NO_STORE,
      Vary: 'Authorization',
    });
    expect(res.vary).toHaveBeenCalledTimes(1);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(res.end).toHaveBeenCalledWith(buffer);
  });

  it('keeps Vary: Origin set by CORS and appends Authorization', () => {
    const res = stub({ Vary: 'Origin' });
    sendPrivateDownload(res as unknown as Response, {
      buffer: Buffer.from('x'),
      fileName: 'f.csv',
      contentType: 'text/csv',
    });
    expect(res.headers.Vary).toBe('Origin, Authorization');
  });
});
