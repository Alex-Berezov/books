import { AuthorService } from './author.service';
import { PrismaService } from '../../prisma/prisma.service';
import { SlugRedirectService } from '../slug-redirect/slug-redirect.service';
import { SLUG_MAX_LENGTH_MESSAGE } from '../../shared/validators/slug';
import { AdminAuditService } from '../../shared/admin-audit/admin-audit.service';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { AdminAuditAction, AdminAuditTargetType, Language, Prisma } from '@prisma/client';

interface PrismaStub {
  author: {
    findUnique: jest.Mock;
    findUniqueOrThrow: jest.Mock;
    findFirst: jest.Mock;
    create: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
    count: jest.Mock;
    findMany: jest.Mock;
  };
  authorTranslation: {
    deleteMany: jest.Mock;
    createMany: jest.Mock;
    findMany: jest.Mock;
    create: jest.Mock;
    findFirst: jest.Mock;
  };
  adminAuditEvent: {
    create: jest.Mock;
  };
  seo: {
    deleteMany: jest.Mock;
  };
  bookVersion: {
    findMany: jest.Mock;
    findFirst: jest.Mock;
    count: jest.Mock;
  };
  bookRating: {
    aggregate: jest.Mock;
    groupBy: jest.Mock;
  };
  $transaction: jest.Mock;
  // Тип аргументов назван: без него `mock.calls` приходит как `any[]`, и разбор сырого SQL
  // в тестах ниже читает шаблон через `any`.
  $queryRaw: jest.Mock<Promise<unknown>, [unknown]>;
}

const createPrismaStub = (): PrismaStub => {
  const stub = {
    author: {
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
      findMany: jest.fn(),
    },
    authorTranslation: {
      deleteMany: jest.fn(),
      createMany: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      findFirst: jest.fn(),
    },
    adminAuditEvent: {
      create: jest.fn(),
    },
    seo: {
      deleteMany: jest.fn(),
    },
    bookVersion: {
      findMany: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
    },
    bookRating: {
      aggregate: jest.fn(),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    $transaction: jest.fn(),
    // Замок строки автора в `update` (`LEGACY-320`) по умолчанию находит строку:
    // существование автора стенды задают через `author.findUnique` до транзакции.
    // Замок строки в `delete` (`FOR UPDATE`, `T55b`) — это и чтение существования: отвечает
    // той же фикстурой `author.findUnique`, что задают стенды удаления.
    $queryRaw: jest.fn<Promise<unknown>, [unknown]>(async (strings: unknown) => {
      const sql = Array.isArray(strings) ? strings.join('?') : '';
      if (sql.includes('FOR NO KEY UPDATE')) return [{ id: 'locked' }];
      if (sql.includes('"Author"') && sql.includes('FOR UPDATE')) {
        const row: unknown = await stub.author.findUnique({ where: { id: 'auth1' } });
        return row ? [row] : [];
      }
      return [];
    }),
  };

  stub.$transaction.mockImplementation(async (callback: unknown) => {
    if (typeof callback === 'function') {
      const fn = callback as (tx: Omit<PrismaStub, '$transaction'>) => Promise<unknown>;
      return fn(stub);
    }
    return callback;
  });

  return stub;
};

const createSlugRedirectStub = () => ({
  record: jest.fn().mockResolvedValue(undefined),
  recordBaseSlugChange: jest.fn().mockResolvedValue(undefined),
  resolve: jest.fn().mockResolvedValue(null),
});

describe('AuthorService', () => {
  let service: AuthorService;
  let prisma: PrismaStub;
  let slugRedirects: ReturnType<typeof createSlugRedirectStub>;

  beforeEach(() => {
    prisma = createPrismaStub();
    slugRedirects = createSlugRedirectStub();
    // Писатель журнала — **настоящий**, а не мок: он и есть проверяемое поведение
    // (`LEGACY-015`). Мок подтвердил бы только то, что его позвали, а вопрос здесь
    // другой — каким клиентом ушла запись (`LEGACY-036`).
    service = new AuthorService(
      prisma as unknown as PrismaService,
      slugRedirects as unknown as SlugRedirectService,
      new AdminAuditService(),
    );
  });

  /**
   * LEGACY-006. Вывод ключа автора из имени — общий для всех писателей версий:
   * формы админки (`BookVersionService`) и приёмки прав (`RightsBookCreationService`).
   * До 19.09.2026 он был приватным методом первого, и второй писал версии с пустым
   * `authorId` при заполненной строке имени — книга не попадала в выдачу автора по ключу.
   *
   * Метод работает на переданном `tx`: оба писателя зовут его внутри своей транзакции,
   * и собственной он не открывает.
   */
  describe('resolveAuthorIdByName (LEGACY-006)', () => {
    /** Транзакционный клиент подменён целиком: метод обязан ходить в него, а не в `this.prisma`. */
    const txStub = () => ({
      authorTranslation: { findFirst: jest.fn() },
    });

    it('resolves the key from the name within the requested language', async () => {
      const tx = txStub();
      tx.authorTranslation.findFirst.mockResolvedValue({ authorId: 'author-1' });

      const resolved = await service.resolveAuthorIdByName(
        tx as unknown as Prisma.TransactionClient,
        Language.en,
        'Sun Tzu',
      );

      expect(resolved).toBe('author-1');
      expect(tx.authorTranslation.findFirst).toHaveBeenCalledTimes(1);
      expect(tx.authorTranslation.findFirst).toHaveBeenCalledWith({
        where: { language: Language.en, name: 'Sun Tzu' },
        select: { authorId: true },
      });
      // Запрос идёт в переданную транзакцию, а не мимо неё: иначе запись версии
      // и чтение автора разъехались бы по разным соединениям.
      expect(prisma.authorTranslation.findFirst).not.toHaveBeenCalled();
    });

    // Автора может не быть в справочнике вовсе — это не сбой. Пустой ключ честнее
    // выдуманного, фолбэк по строке имени продолжает работать.
    it('returns null when the name matches no author', async () => {
      const tx = txStub();
      tx.authorTranslation.findFirst.mockResolvedValue(null);

      const resolved = await service.resolveAuthorIdByName(
        tx as unknown as Prisma.TransactionClient,
        Language.ru,
        'Nobody In The Catalogue',
      );

      expect(resolved).toBeNull();
      expect(tx.authorTranslation.findFirst).toHaveBeenCalledTimes(1);
    });

    // У человека может быть причина связать версию с автором, чьё имя записано иначе.
    // Явный ключ вывод не переспоривает и в базу за ним не ходит вовсе.
    it('keeps an explicit authorId without querying the catalogue', async () => {
      const tx = txStub();
      tx.authorTranslation.findFirst.mockResolvedValue({ authorId: 'guessed' });

      const resolved = await service.resolveAuthorIdByName(
        tx as unknown as Prisma.TransactionClient,
        Language.en,
        'Sun Tzu',
        'chosen-by-hand',
      );

      expect(resolved).toBe('chosen-by-hand');
      expect(tx.authorTranslation.findFirst).not.toHaveBeenCalled();
    });

    // Имени нет вовсе — выводить не из чего, и запрос не нужен. Возвращается то же,
    // что пришло, чтобы вызывающий отличил «не резолвили» от «не нашли».
    it('does not query when there is no name to resolve from', async () => {
      const tx = txStub();

      const resolved = await service.resolveAuthorIdByName(
        tx as unknown as Prisma.TransactionClient,
        Language.en,
        undefined,
      );

      expect(resolved).toBeUndefined();
      expect(tx.authorTranslation.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    // `LEGACY-401`, `T75`: вложенный `seo` пишется общим маппером `seoDtoToData`, а не девятью
    // полями: `ogType`, `ogUrl`, `twitter*` и `event*` раньше принимались и терялись.
    it('пишет вложенный seo всеми колонками UpdateSeoDto', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(null);
      prisma.author.create.mockResolvedValue({ id: 'auth1', translations: [] });

      await service.create({
        translations: [
          {
            language: Language.en,
            name: 'Oscar Wilde',
            slug: 'oscar-wilde',
            seo: {
              ogType: 'profile',
              ogUrl: 'https://bibliaris.com/en/author/oscar-wilde',
              twitterSite: '@bibliaris',
              eventStartDate: '2026-10-01T00:00:00.000Z',
            },
          },
        ],
      });

      const args = prisma.author.create.mock.calls[0][0] as {
        data: { translations: { create: Array<{ seo: { create: Record<string, unknown> } }> } };
      };
      expect(args.data.translations.create[0].seo.create).toMatchObject({
        ogType: 'profile',
        ogUrl: 'https://bibliaris.com/en/author/oscar-wilde',
        twitterSite: '@bibliaris',
        eventStartDate: new Date('2026-10-01T00:00:00.000Z'),
      });
    });

    it('creates author successfully', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(null);
      prisma.author.create.mockResolvedValue({ id: 'auth1', translations: [] });

      const dto = {
        translations: [{ language: Language.en, name: 'Oscar Wilde', slug: 'oscar-wilde' }],
      };

      const result = await service.create(dto);
      expect(prisma.authorTranslation.findFirst).toHaveBeenCalledWith({
        where: { language: Language.en, slug: 'oscar-wilde' },
      });
      expect(prisma.author.create).toHaveBeenCalled();
      expect(result).toBeDefined();
    });

    it('слаг перевода длиннее предела — 400 без записи (LEGACY-437, T220)', async () => {
      const dto = {
        translations: [{ language: Language.en, name: 'Oscar Wilde', slug: 'a'.repeat(101) }],
      };

      await expect(service.create(dto)).rejects.toThrow(SLUG_MAX_LENGTH_MESSAGE);
      expect(prisma.author.create).not.toHaveBeenCalled();

      prisma.authorTranslation.findFirst.mockResolvedValue(null);
      prisma.author.create.mockResolvedValue({ id: 'auth1', translations: [] });
      dto.translations[0].slug = 'a'.repeat(100);
      await service.create(dto);
      expect(prisma.author.create).toHaveBeenCalledTimes(1);
    });

    it('throws BadRequestException if translation slug exists', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue({ id: 'trans1', slug: 'oscar-wilde' });

      const dto = {
        translations: [{ language: Language.en, name: 'Oscar Wilde', slug: 'oscar-wilde' }],
      };

      await expect(service.create(dto)).rejects.toThrow(BadRequestException);
    });

    /**
     * `LEGACY-196`. Отказ базы отдавался как **400** с текстом драйвера,
     * приклеенным к `message`: разведданные о схеме уходили сотруднику,
     * а падение базы выглядело в мониторинге потоком ошибок валидации
     * и не поднимало ни одного алерта — `SentryExceptionFilter` шлёт
     * в Sentry только 5xx.
     *
     * ⚠️ Проверяется `toEqual`, а не `toContain`: `toContain` прошёл бы
     * и на теле, где рядом с фразой лежит лишнее поле с тем же текстом.
     */
    it('отказ базы — 500 без текста драйвера, текст в лог и в cause', async () => {
      const driverText =
        'Invalid `prisma.author.create()` invocation: column "birth_date" does not exist';
      const original = new Error(driverText);
      prisma.authorTranslation.findFirst.mockResolvedValue(null);
      prisma.author.create.mockRejectedValue(original);
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      const dto = {
        translations: [{ language: Language.en, name: 'Oscar Wilde', slug: 'oscar-wilde' }],
      };

      try {
        await service.create(dto);
        throw new Error('create was expected to reject');
      } catch (err) {
        expect(err).toBeInstanceOf(HttpException);
        const failure = err as HttpException;
        expect(failure.getStatus()).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
        expect(failure.getResponse()).toEqual({ message: 'Failed to create author' });
        expect(JSON.stringify(failure.getResponse())).not.toContain('birth_date');
        expect(failure.cause).toBe(original);
      }

      expect(String(logged.mock.calls[0][0])).toContain(driverText);
      logged.mockRestore();
    });

    /** Отказ не-`Error` объектом иначе превращается в `[object Object]`. */
    it('отказ не-Error объектом всё равно оставляет след в логе', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(null);
      prisma.author.create.mockRejectedValue({ code: 'P2024' });
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      const dto = {
        translations: [{ language: Language.en, name: 'Oscar Wilde', slug: 'oscar-wilde' }],
      };

      await expect(service.create(dto)).rejects.toBeInstanceOf(HttpException);
      expect(String(logged.mock.calls[0][0])).toContain('P2024');
      logged.mockRestore();
    });

    /**
     * Проверка занятого слага стоит **выше** `try` и обязана остаться 400:
     * заворачивание её в 500 было бы «починкой», которая ломает контракт.
     */
    it('занятый слаг остаётся 400, а не превращается в 500', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue({ id: 'trans1', slug: 'oscar-wilde' });

      const dto = {
        translations: [{ language: Language.en, name: 'Oscar Wilde', slug: 'oscar-wilde' }],
      };

      await expect(service.create(dto)).rejects.toBeInstanceOf(BadRequestException);
    });

    /**
     * `P2002` — ошибка ввода, а не сбой сервера. Предпроверка слага выше
     * по методу ловит `@@unique([language, slug])`, но не
     * `@@unique([authorId, language])`: два перевода одного языка в одном теле
     * доходят до базы. 500 здесь был бы той же подменой статуса, ради снятия
     * которой `LEGACY-196` и заводилась, — только в другую сторону
     * (`STYLE_GUIDE.md` §8: `P2002` → 409).
     */
    it('нарушенное уникальное ограничение — 409, а не 500', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(null);
      prisma.author.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError(
          'Unique constraint failed on the fields: (`authorId`,`language`)',
          { code: 'P2002', clientVersion: '7.0.0' },
        ),
      );

      const dto = {
        translations: [
          { language: Language.en, name: 'Oscar Wilde', slug: 'oscar-wilde' },
          { language: Language.en, name: 'Oscar Wilde', slug: 'oscar-wilde-2' },
        ],
      };

      const err = await service.create(dto).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      // Текст драйвера не уходит наружу и на этом пути тоже.
      expect(JSON.stringify((err as ConflictException).getResponse())).not.toContain(
        'Unique constraint failed',
      );
    });
  });

  describe('update', () => {
    it('пишет вложенный seo всеми колонками UpdateSeoDto (LEGACY-401, T75)', async () => {
      prisma.author.findUnique.mockResolvedValue({ id: 'auth1', translations: [] });
      prisma.authorTranslation.findFirst.mockResolvedValue(null);
      prisma.author.update.mockResolvedValue({ id: 'auth1' });
      prisma.authorTranslation.findMany.mockResolvedValue([]);

      await service.update('auth1', {
        translations: [
          {
            language: Language.en,
            name: 'Oscar Wilde',
            slug: 'oscar-wilde',
            seo: {
              ogType: 'profile',
              ogUrl: 'https://bibliaris.com/en/author/oscar-wilde',
              twitterSite: '@bibliaris',
              eventStartDate: '2026-10-01T00:00:00.000Z',
            },
          },
        ],
      });

      const args = prisma.authorTranslation.create.mock.calls[0][0] as {
        data: { seo: { create: Record<string, unknown> } };
      };
      expect(args.data.seo.create).toMatchObject({
        ogType: 'profile',
        ogUrl: 'https://bibliaris.com/en/author/oscar-wilde',
        twitterSite: '@bibliaris',
        eventStartDate: new Date('2026-10-01T00:00:00.000Z'),
      });
    });

    it('updates author successfully', async () => {
      prisma.author.findUnique.mockResolvedValue({ id: 'auth1', translations: [] }); // findUnique check in service
      prisma.authorTranslation.findFirst.mockResolvedValue(null);
      prisma.author.update.mockResolvedValue({ id: 'auth1' });
      prisma.authorTranslation.findMany.mockResolvedValue([]);

      const dto = {
        translations: [{ language: Language.en, name: 'Oscar Wilde', slug: 'oscar-wilde' }],
      };

      const result = await service.update('auth1', dto);
      expect(result).toBeDefined();
    });

    /**
     * `LEGACY-320`. Строка автора запирается первым оператором транзакции, до чтения
     * старых слагов; транзакция — с явными границами (`L-020`), замок ждёт соседа.
     */
    it('запирает строку автора первым оператором, транзакция с явными границами', async () => {
      prisma.author.findUnique.mockResolvedValue({ id: 'auth1', translations: [] });
      prisma.authorTranslation.findFirst.mockResolvedValue(null);
      prisma.authorTranslation.findMany.mockResolvedValue([]);
      const order: string[] = [];
      prisma.$queryRaw.mockImplementationOnce(() => {
        order.push('lock');
        return Promise.resolve([{ id: 'auth1' }]);
      });
      prisma.author.update.mockImplementationOnce(() => {
        order.push('author.update');
        return Promise.resolve({ id: 'auth1' });
      });

      await service.update('auth1', {
        translations: [{ language: Language.en, name: 'N', slug: 'n' }],
      });

      expect(order.slice(0, 2)).toEqual(['lock', 'author.update']);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.$transaction.mock.calls[0][1]).toEqual({ timeout: 30_000, maxWait: 10_000 });
    });

    it('правка: изменённый слаг длиннее предела — 400 без записи переводов, неизменный длинный слаг проходит (LEGACY-437, T220)', async () => {
      const longSlug = 'a'.repeat(101);
      prisma.author.findUnique.mockResolvedValue({ id: 'auth1', translations: [] });
      prisma.authorTranslation.findMany.mockResolvedValue([
        { language: Language.en, slug: longSlug, seoId: null, photoUrl: null, seo: null },
      ]);
      prisma.authorTranslation.findFirst.mockResolvedValue(null);
      prisma.$queryRaw.mockResolvedValue([{ id: 'auth1' }]);

      await expect(
        service.update('auth1', {
          translations: [{ language: Language.en, name: 'N', slug: 'b'.repeat(101) }],
        }),
      ).rejects.toThrow(SLUG_MAX_LENGTH_MESSAGE);
      expect(prisma.authorTranslation.deleteMany).not.toHaveBeenCalled();
      expect(prisma.authorTranslation.create).not.toHaveBeenCalled();
      expect(slugRedirects.record).not.toHaveBeenCalled();

      await service.update('auth1', {
        translations: [{ language: Language.en, name: 'N', slug: longSlug }],
      });
      expect(prisma.authorTranslation.create).toHaveBeenCalledTimes(1);
    });

    it('автор удалён в окне до замка — 404 без записи и без редиректа', async () => {
      prisma.author.findUnique.mockResolvedValue({ id: 'auth1', translations: [] });
      prisma.authorTranslation.findFirst.mockResolvedValue(null);
      prisma.$queryRaw.mockResolvedValueOnce([]);

      await expect(
        service.update('auth1', {
          translations: [{ language: Language.en, name: 'N', slug: 'n' }],
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.author.update).not.toHaveBeenCalled();
      expect(prisma.authorTranslation.deleteMany).not.toHaveBeenCalled();
      expect(slugRedirects.record).not.toHaveBeenCalled();
    });

    /**
     * `LEGACY-085`, утверждающий тест — третья сущность класса, рядом с категорией
     * и тегом.
     *
     * Язык, выпавший из `dto.translations`, теряет адрес: его перевод сносит общий
     * `deleteMany`, а `record()` по нему не зовётся — цикл идёт по `dto.translations`,
     * где этого языка уже нет. Переименование при этом редирект пишет: два языка
     * в одном вызове ведут себя по-разному, и тест проверяет обе половины сразу,
     * иначе «не позвали» ничего не доказывает.
     *
     * Владелец 15.09.2026 выбрал вариант D: редирект на родителя там, где родитель
     * есть, и 404 там, где его нет. У `Author` родителя нет **по построению схемы**
     * (`prisma/schema.prisma`, `model Author` — есть только `personId`, это другая
     * сущность), поэтому 404 здесь — исполненное решение, а не отложенная починка.
     * Красное означает, что редирект автора завели в обход решения.
     */
    it('LEGACY-085: выпавший из dto язык не получает редиректа, переименованный получает', async () => {
      prisma.author.findUnique.mockResolvedValue({ id: 'auth1', translations: [] });
      prisma.authorTranslation.findFirst.mockResolvedValue(null);
      prisma.author.update.mockResolvedValue({ id: 'auth1' });
      prisma.authorTranslation.findMany.mockResolvedValue([
        { seoId: null, photoUrl: null, language: Language.en, slug: 'oscar-wilde' },
        { seoId: null, photoUrl: null, language: Language.ru, slug: 'oskar-uaild' },
      ]);

      // `ru` в dto нет вовсе — его адрес умирает. `en` переименован — у него преемник есть.
      const dto = {
        translations: [{ language: Language.en, name: 'Oscar Wilde', slug: 'wilde' }],
      };

      await service.update('auth1', dto);

      expect(slugRedirects.record).toHaveBeenCalledTimes(1);
      expect(slugRedirects.record).toHaveBeenCalledWith(
        expect.objectContaining({
          entityType: 'author',
          language: Language.en,
          oldSlug: 'oscar-wilde',
          newSlug: 'wilde',
        }),
        expect.anything(),
      );
      expect(slugRedirects.record).not.toHaveBeenCalledWith(
        expect.objectContaining({ language: Language.ru }),
        expect.anything(),
      );
    });

    /**
     * `LEGACY-196`, вторая точка. `update` заворачивал отказ `$transaction`
     * в тот же 400 с текстом драйвера. Проверка нужна отдельно от `create`:
     * это разные блоки `catch`, и починка одного оставила бы второй как был.
     */
    it('отказ транзакции — 500 без текста драйвера', async () => {
      const driverText =
        'Invalid `prisma.authorTranslation.create()` invocation: Unique constraint failed on the fields: (`slug`)';
      const original = new Error(driverText);
      prisma.author.findUnique.mockResolvedValue({ id: 'auth1', translations: [] });
      prisma.authorTranslation.findFirst.mockResolvedValue(null);
      prisma.$transaction.mockRejectedValueOnce(original);
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      const dto = {
        translations: [{ language: Language.en, name: 'Oscar Wilde', slug: 'oscar-wilde' }],
      };

      try {
        await service.update('auth1', dto);
        throw new Error('update was expected to reject');
      } catch (err) {
        expect(err).toBeInstanceOf(HttpException);
        const failure = err as HttpException;
        expect(failure.getStatus()).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
        expect(failure.getResponse()).toEqual({ message: 'Failed to update author' });
        expect(JSON.stringify(failure.getResponse())).not.toContain('Unique constraint');
        expect(failure.cause).toBe(original);
      }

      expect(String(logged.mock.calls[0][0])).toContain(driverText);
      logged.mockRestore();
    });

    it('throws NotFoundException if author does not exist', async () => {
      prisma.author.findUnique.mockResolvedValue(null);

      await expect(service.update('auth1', { translations: [] })).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('delete', () => {
    it('deletes author successfully', async () => {
      prisma.author.findUnique.mockResolvedValue({ id: 'auth1' });
      prisma.authorTranslation.findMany.mockResolvedValue([]);
      prisma.author.delete.mockResolvedValue({ id: 'auth1' });

      await service.delete('auth1', 'admin-1');
      expect(prisma.author.delete).toHaveBeenCalledWith({ where: { id: 'auth1' } });
    });

    it('throws NotFoundException on delete if not found', async () => {
      prisma.author.findUnique.mockResolvedValue(null);

      await expect(service.delete('auth1', 'admin-1')).rejects.toThrow(NotFoundException);
    });

    /**
     * `LEGACY-015`, пачка `T21`. Список умирающих адресов проверяется `toEqual`,
     * а не `toMatchObject`: лишнее поле в журнале так же неверно, как потерянное —
     * имя и биография того же перевода в журнал попасть не должны вовсе.
     */
    it('пишет AUTHOR_DELETED со списком умерших адресов и актёром из аргумента', async () => {
      prisma.author.findUnique.mockResolvedValue({ id: 'auth1' });
      prisma.authorTranslation.findMany.mockResolvedValue([
        { language: 'en', slug: 'oscar-wilde' },
        { language: 'ru', slug: 'oskar-uayld' },
      ]);
      prisma.author.delete.mockResolvedValue({ id: 'auth1' });

      await service.delete('auth1', 'admin-1');

      expect(prisma.adminAuditEvent.create).toHaveBeenCalledTimes(1);
      const [call] = prisma.adminAuditEvent.create.mock.calls as Array<[{ data: unknown }]>;
      expect(call[0].data).toEqual({
        actorUserId: 'admin-1',
        action: AdminAuditAction.AUTHOR_DELETED,
        targetType: AdminAuditTargetType.AUTHOR,
        targetId: 'auth1',
        payload: {
          translations: [
            { language: 'en', slug: 'oscar-wilde' },
            { language: 'ru', slug: 'oskar-uayld' },
          ],
        },
      });
    });

    it('не пишет события, когда автора нет: удаления не было', async () => {
      prisma.author.findUnique.mockResolvedValue(null);

      await expect(service.delete('auth1', 'admin-1')).rejects.toThrow(NotFoundException);

      expect(prisma.adminAuditEvent.create).not.toHaveBeenCalled();
    });

    /**
     * Посадка на `LEGACY-036`: запись обязана уйти **клиентом транзакции**, а не
     * корневым, иначе она переживает откат своей операции.
     *
     * ⚠️ Стенд собран отдельно намеренно. Общий `$transaction` этого файла отдаёт
     * колбэку **сам** `stub` (`fn(stub)`), то есть `tx === root`, и любая сверка
     * первого аргумента была бы истинна при любом аргументе — ровно та тавтология,
     * которую поймало ревью пачки `T20`. Здесь `tx` и корневой клиент различимы:
     * запись на корневом клиенте роняет тест.
     */
    it('пишет событие тем же tx, что и удаление, а не корневым клиентом', async () => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 'auth1' }]),
        author: {
          delete: jest.fn().mockResolvedValue({ id: 'auth1' }),
        },
        authorTranslation: { findMany: jest.fn().mockResolvedValue([]) },
        adminAuditEvent: { create: jest.fn() },
      };
      prisma.$transaction.mockImplementation(async (callback: unknown) =>
        (callback as (client: unknown) => Promise<unknown>)(tx),
      );

      await service.delete('auth1', 'admin-1');

      expect(tx.adminAuditEvent.create).toHaveBeenCalledTimes(1);
      expect(prisma.adminAuditEvent.create).not.toHaveBeenCalled();
    });

    // 🔴 `T55b`: строка автора запирается `FOR UPDATE` до чтения переводов — иначе встречная
    // правка пересоздаёт переводы с новым `Seo`, а уборка работает по старым `seoId`.
    it('запирает строку автора FOR UPDATE до чтения переводов', async () => {
      prisma.author.findUnique.mockResolvedValue({ id: 'auth1' });
      prisma.authorTranslation.findMany.mockResolvedValue([]);
      prisma.author.delete.mockResolvedValue({ id: 'auth1' });

      await service.delete('auth1', 'admin-1');

      const lockCall = prisma.$queryRaw.mock.calls.findIndex((call) =>
        (call[0] as string[]).join('?').includes('FOR UPDATE'),
      );
      expect(lockCall).toBeGreaterThanOrEqual(0);
      expect((prisma.$queryRaw.mock.calls[lockCall][0] as string[]).join('?')).toContain(
        '"Author"',
      );
      expect(prisma.$queryRaw.mock.invocationCallOrder[lockCall]).toBeLessThan(
        prisma.authorTranslation.findMany.mock.invocationCallOrder[0],
      );
    });

    it('открывает транзакцию с явными границами', async () => {
      prisma.author.findUnique.mockResolvedValue({ id: 'auth1' });
      prisma.authorTranslation.findMany.mockResolvedValue([]);
      prisma.author.delete.mockResolvedValue({ id: 'auth1' });

      await service.delete('auth1', 'admin-1');

      const [, options] = prisma.$transaction.mock.calls[0] as [unknown, unknown];
      expect(options).toEqual({ timeout: 30_000, maxWait: 10_000 });
    });
  });

  /**
   * `LEGACY-396` (решение арбитра 29.09.2026). Мост `Author.personId` снимается отдельной
   * ручкой, а не полем `UpdateAuthorDto`: пишется ровно `personId: null`, подменить мост на
   * другую персону ручка не может по построению.
   */
  describe('unlinkPerson (LEGACY-396)', () => {
    const withTranslations = { include: { translations: { include: { seo: true } } } };
    const unlinked = { id: 'auth1', personId: null, translations: [] };
    const lockedRow = (personId: string | null) =>
      prisma.$queryRaw.mockResolvedValueOnce([{ id: 'auth1', personId }]);

    it('запирает строку первым оператором транзакции, обнуляет personId и отдаёт автора', async () => {
      const order: string[] = [];
      let lockSql = '';
      prisma.$queryRaw.mockImplementationOnce((strings: unknown) => {
        order.push('lock');
        lockSql = Array.isArray(strings) ? strings.join('?') : '';
        return Promise.resolve([{ id: 'auth1', personId: 'person-1' }]);
      });
      prisma.author.update.mockImplementationOnce(() => {
        order.push('author.update');
        return Promise.resolve(unlinked);
      });

      const result = await service.unlinkPerson('auth1');

      // Текст замка сверяется здесь, а не внутри мока: отказ `expect` внутри `$queryRaw`
      // уходил бы в `internalFailure` и выглядел бы как 500 без причины.
      expect(lockSql).toContain('FOR NO KEY UPDATE');
      expect(lockSql).toContain('"personId"');
      expect(lockSql).toContain('"Author"');
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['lock', 'author.update']);
      expect(prisma.author.update).toHaveBeenCalledTimes(1);
      expect(prisma.author.update).toHaveBeenCalledWith({
        where: { id: 'auth1' },
        data: { personId: null },
        ...withTranslations,
      });
      // Ответ — из самой записи, второго чтения под замком нет.
      expect(prisma.author.findUniqueOrThrow).not.toHaveBeenCalled();
      expect(result).toEqual(unlinked);
    });

    it('на уже снятом мосту ничего не пишет и отдаёт автора как есть', async () => {
      lockedRow(null);
      prisma.author.findUniqueOrThrow.mockResolvedValue(unlinked);

      const result = await service.unlinkPerson('auth1');

      expect(prisma.author.update).not.toHaveBeenCalled();
      expect(prisma.author.findUniqueOrThrow).toHaveBeenCalledTimes(1);
      expect(prisma.author.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: 'auth1' },
        ...withTranslations,
      });
      expect(result).toEqual(unlinked);
    });

    it('отвечает 404, когда автора нет, и не пишет', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]);

      await expect(service.unlinkPerson('missing')).rejects.toThrow(NotFoundException);
      expect(prisma.author.update).not.toHaveBeenCalled();
      expect(prisma.author.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it('пишет только personId: другие поля автора ручке недоступны', async () => {
      lockedRow('person-1');
      prisma.author.update.mockResolvedValue(unlinked);

      await service.unlinkPerson('auth1');

      const [call] = prisma.author.update.mock.calls as Array<[{ data: Record<string, unknown> }]>;
      expect(Object.keys(call[0].data)).toEqual(['personId']);
    });

    it('отказ базы после замка уходит через internalFailure, а не голым 500', async () => {
      lockedRow('person-1');
      prisma.author.update.mockRejectedValue(new Error('pool timeout'));

      await expect(service.unlinkPerson('auth1')).rejects.toMatchObject({
        status: HttpStatus.INTERNAL_SERVER_ERROR,
      });
    });

    it('не пишет события журнала: правка автора его тоже не пишет', async () => {
      lockedRow('person-1');
      prisma.author.update.mockResolvedValue(unlinked);

      await service.unlinkPerson('auth1');

      expect(prisma.adminAuditEvent.create).not.toHaveBeenCalled();
    });
  });

  describe('checkSlugExists (LEGACY-215)', () => {
    it('filters by language — a slug taken in ru is free in en', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(null);

      const result = await service.checkSlugExists('leo-tolstoy', 'en' as Language);

      // L-005: с одним `toHaveBeenCalledWith` спека осталась бы зелёной, появись рядом
      // второй запрос без `language` — именно так дефект LEGACY-215 и вернулся бы.
      expect(prisma.authorTranslation.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.authorTranslation.findFirst).toHaveBeenCalledWith({
        where: { slug: 'leo-tolstoy', language: 'en' },
      });
      expect(result).toBeNull();
    });

    it('reports a slug taken when the same language already has it', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue({
        id: 'trans1',
        authorId: 'auth1',
        slug: 'leo-tolstoy',
        language: 'ru',
      });

      const result = await service.checkSlugExists('leo-tolstoy', 'ru' as Language);

      expect(result).not.toBeNull();
    });

    it('adds excludeId to the filter when provided', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(null);

      await service.checkSlugExists('leo-tolstoy', 'en' as Language, 'auth1');

      expect(prisma.authorTranslation.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.authorTranslation.findFirst).toHaveBeenCalledWith({
        where: { slug: 'leo-tolstoy', language: 'en', NOT: { authorId: 'auth1' } },
      });
    });
  });

  describe('generateUniqueSuggestedSlug (LEGACY-370)', () => {
    const batch = (base: string, from: number) =>
      Array.from({ length: 20 }, (_, i) => `${base}-${from + i}`);

    it('asks only for exact candidates and skips taken suffixes with one query', async () => {
      prisma.authorTranslation.findMany.mockResolvedValue([
        { slug: 'leo-tolstoy-2' },
        { slug: 'leo-tolstoy-3' },
        { slug: 'leo-tolstoy-5' },
      ]);

      const result = await service.generateUniqueSuggestedSlug('leo-tolstoy', 'ru' as Language);

      expect(result).toBe('leo-tolstoy-4');
      // Точный список, а не `startsWith`: однофамильцы `leo-tolstoy-junior` в память не едут.
      expect(prisma.authorTranslation.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.authorTranslation.findMany).toHaveBeenCalledWith({
        where: { language: 'ru', slug: { in: batch('leo-tolstoy', 2) } },
        select: { slug: true },
        take: 20,
      });
    });

    it('starts from -2 and excludes the edited author', async () => {
      prisma.authorTranslation.findMany.mockResolvedValue([]);

      const result = await service.generateUniqueSuggestedSlug(
        'leo-tolstoy',
        'en' as Language,
        'auth1',
      );

      expect(result).toBe('leo-tolstoy-2');
      expect(prisma.authorTranslation.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.authorTranslation.findMany).toHaveBeenCalledWith({
        where: {
          language: 'en',
          slug: { in: batch('leo-tolstoy', 2) },
          NOT: { authorId: 'auth1' },
        },
        select: { slug: true },
        take: 20,
      });
    });

    it('keeps every candidate within the slug limit when the base is 99 characters long (LEGACY-437)', async () => {
      prisma.authorTranslation.findMany.mockResolvedValue([]);
      const base = 'a'.repeat(99);

      const result = await service.generateUniqueSuggestedSlug(base, 'ru' as Language);

      expect(result).toBe(`${'a'.repeat(98)}-2`);
      expect(result.length).toBeLessThanOrEqual(100);
      // В запрос уходят те же обрезанные кандидаты, что и в ответ: `-2`…`-9` и `-10`…`-21`.
      expect(prisma.authorTranslation.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.authorTranslation.findMany).toHaveBeenCalledWith({
        where: {
          language: 'ru',
          slug: {
            in: Array.from({ length: 20 }, (_, i) =>
              i < 8 ? `${'a'.repeat(98)}-${i + 2}` : `${'a'.repeat(97)}-${i + 2}`,
            ),
          },
        },
        select: { slug: true },
        take: 20,
      });
    });

    it('moves to the next batch when the whole first one is taken', async () => {
      prisma.authorTranslation.findMany
        .mockResolvedValueOnce(batch('leo', 2).map((slug) => ({ slug })))
        .mockResolvedValueOnce([{ slug: 'leo-22' }]);

      const result = await service.generateUniqueSuggestedSlug('leo', 'en' as Language);

      expect(result).toBe('leo-23');
      expect(prisma.authorTranslation.findMany).toHaveBeenCalledTimes(2);
      expect(prisma.authorTranslation.findMany).toHaveBeenLastCalledWith({
        where: { language: 'en', slug: { in: batch('leo', 22) } },
        select: { slug: true },
        take: 20,
      });
    });
  });

  describe('getPublicBySlug', () => {
    /** Строка `BookVersion` в форме `BOOK_CARD_SELECT` + год (`book-card.ts`). */
    function cardRow(over: Record<string, unknown> = {}) {
      return {
        id: 'v1',
        bookId: 'b1',
        slug: 'picture-of-dorian-gray',
        title: 'The Picture of Dorian Gray',
        author: 'Oscar Wilde',
        authorId: null,
        coverImageUrl: 'cover.jpg',
        type: 'text',
        publishedAt: null,
        _count: { chapters: 3, audioChapters: 0 },
        categories: [],
        firstPublishedYear: 1890,
        book: { slug: 'dorian-gray' },
        ...over,
      };
    }

    const wildeTranslation = (over: Record<string, unknown> = {}) => ({
      id: 'trans1',
      authorId: 'auth1',
      slug: 'oskar-uajld',
      language: Language.ru,
      name: 'Оскар Уайльд',
      biography: 'Bio text',
      quotes: [],
      faq: [],
      similarSlugs: [],
      seo: null,
      author: { id: 'auth1', birthDate: null, deathDate: null },
      ...over,
    });

    beforeEach(() => {
      prisma.authorTranslation.findMany.mockResolvedValue([]);
      prisma.bookVersion.findMany.mockResolvedValue([]);
    });

    /**
     * F02-1: форма книги — карточка (`BOOK_CARD_SELECT` → `toBookCardDto`) плюс год, и ничего
     * сверх. Сравнивается **полный** набор ключей: проверка одного поля пропустила бы возврат
     * `include` с правовыми полями версии.
     */
    it('книга автора — ровно поля карточки и год, без полей версии', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(wildeTranslation());
      prisma.bookVersion.findMany.mockResolvedValue([
        cardRow({ authorId: 'auth1', _count: { chapters: 0, audioChapters: 2 }, type: 'audio' }),
      ]);
      prisma.bookVersion.count.mockResolvedValue(1);

      const result = await service.getPublicBySlug('oskar-uajld', Language.ru);

      expect(Object.keys(result.books[0]).sort()).toEqual(
        [
          'author',
          'authorSlug',
          'categoryIds',
          'coverImageUrl',
          'firstPublishedYear',
          'hasAudio',
          'hasSummary',
          'hasText',
          'id',
          'publishedAt',
          'rating',
          'ratingsCount',
          'slug',
          'title',
        ].sort(),
      );
      expect(result.books[0]).toMatchObject({ id: 'b1', hasAudio: true, firstPublishedYear: 1890 });
      const [args] = prisma.bookVersion.findMany.mock.calls[0] as [
        { select: Record<string, unknown>; include?: unknown },
      ];
      expect(args.include).toBeUndefined();
      expect(Object.keys(args.select).sort()).toEqual(
        [
          '_count',
          'author',
          'authorId',
          'book',
          'bookId',
          'categories',
          'coverImageUrl',
          'firstPublishedYear',
          'id',
          'publishedAt',
          'slug',
          'title',
          'type',
        ].sort(),
      );
    });

    it('набор книг — authorId или имя перевода, порядок по году, без года в конце', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(wildeTranslation());

      await service.getPublicBySlug('oskar-uajld', Language.ru);

      const [args] = prisma.bookVersion.findMany.mock.calls[0] as [
        { where: Record<string, unknown>; orderBy: unknown },
      ];
      expect(args.where).toEqual({
        language: Language.ru,
        status: 'published',
        OR: [{ authorId: 'auth1' }, { author: 'Оскар Уайльд' }],
      });
      expect(args.orderBy).toEqual([
        { firstPublishedYear: { sort: 'asc', nulls: 'last' } },
        { title: 'asc' },
        { id: 'asc' },
      ]);
      expect(prisma.bookVersion.count).toHaveBeenCalledTimes(1);
      expect(prisma.bookVersion.count).toHaveBeenCalledWith({ where: args.where });
    });

    // Порция 12 (F02-3, `product.md` §7): список — первые 12, счёт — по всему набору.
    // Без `take` публичная ручка снова тянула бы все строки в память.
    it('список — порция 12, а booksTotal ею не режется', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(wildeTranslation());
      prisma.bookVersion.count.mockResolvedValue(600);

      const result = await service.getPublicBySlug('oskar-uajld', Language.ru);

      const [args] = prisma.bookVersion.findMany.mock.calls[0] as [{ take: number }];
      expect(args.take).toBe(12);
      expect(result.booksTotal).toBe(600);
    });

    // Агрегаты шапки — по всему набору, а не по порции (решение арбитра 14.10.2026,
    // `F02 | F02-1`): аудио у книги за пределами первых 12 тоже даёт «есть аудио».
    it('booksHasAudio — по всему набору книг тем же условием, а не по порции', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(wildeTranslation());
      prisma.bookVersion.findMany.mockResolvedValue([cardRow()]);
      prisma.bookVersion.findFirst.mockResolvedValue({ id: 'v13' });

      const result = await service.getPublicBySlug('oskar-uajld', Language.ru);

      expect(result.books[0].hasAudio).toBe(false);
      expect(result.booksHasAudio).toBe(true);
      const [listArgs] = prisma.bookVersion.findMany.mock.calls[0] as [
        { where: Record<string, unknown> },
      ];
      expect(prisma.bookVersion.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.bookVersion.findFirst).toHaveBeenCalledWith({
        where: { ...listArgs.where, audioChapters: { some: {} } },
        select: { id: true },
      });
    });

    it('booksHasAudio — false, когда ни у одной книги набора нет аудиоглав', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(wildeTranslation());
      prisma.bookVersion.findFirst.mockResolvedValue(null);

      const result = await service.getPublicBySlug('oskar-uajld', Language.ru);

      expect(result.booksHasAudio).toBe(false);
    });

    // Среднее средних по книгам с оценками (решение арбитра 15.10.2026, `F02 | F02-3`, Р3):
    // оценки — по всему набору одним `groupBy` с пределом, а не по книгам порции.
    it('booksAvgRating — невзвешенное среднее средних по всему набору книг', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(wildeTranslation());
      prisma.bookVersion.findMany.mockResolvedValue([cardRow({ bookId: 'b1' })]);
      prisma.bookRating.groupBy.mockImplementation((args: { where: Record<string, unknown> }) =>
        Promise.resolve(
          'book' in args.where
            ? [
                { bookId: 'b1', _avg: { score: 5 } },
                { bookId: 'b13', _avg: { score: 2 } },
              ]
            : [],
        ),
      );

      const result = await service.getPublicBySlug('oskar-uajld', Language.ru);

      expect(result.booksAvgRating).toBe(3.5);
      const [listArgs] = prisma.bookVersion.findMany.mock.calls[0] as [
        { where: Record<string, unknown> },
      ];
      const headerCalls = prisma.bookRating.groupBy.mock.calls.filter(
        ([args]) => 'book' in (args as { where: Record<string, unknown> }).where,
      );
      expect(headerCalls).toHaveLength(1);
      expect(prisma.bookRating.groupBy).toHaveBeenCalledWith({
        by: ['bookId'],
        where: { book: { versions: { some: listArgs.where } } },
        _avg: { score: true },
        orderBy: { bookId: 'asc' },
        take: 500,
      });
    });

    it('booksAvgRating — null, когда оценок нет, а не 0', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(wildeTranslation());

      const result = await service.getPublicBySlug('oskar-uajld', Language.ru);

      expect(result.booksAvgRating).toBeNull();
    });

    // Версия без своего слага ведёт на слаг книги: `getOverview` по id версии не ищет.
    it('карточка без слага версии берёт слаг книги, а не id версии', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(wildeTranslation());
      prisma.bookVersion.findMany.mockResolvedValue([cardRow({ slug: null })]);

      const result = await service.getPublicBySlug('oskar-uajld', Language.ru);

      expect(result.books[0].slug).toBe('dorian-gray');
    });

    // Ссылка карточки на автора: книга с `authorId` — слаг этого автора на языке страницы,
    // книга без `authorId` попала по имени — слаг автора страницы.
    it('authorSlug карточки — по authorId книги, а у книги по имени — слаг автора страницы', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(wildeTranslation());
      prisma.bookVersion.findMany.mockResolvedValue([
        cardRow({ bookId: 'b1', authorId: 'other' }),
        cardRow({ id: 'v2', bookId: 'b2', authorId: null }),
      ]);
      prisma.authorTranslation.findMany.mockResolvedValue([
        { authorId: 'auth1', language: Language.ru, slug: 'oskar-uajld' },
        { authorId: 'other', language: Language.ru, slug: 'drugoj' },
        { authorId: 'other', language: Language.en, slug: 'other-en' },
      ]);

      const result = await service.getPublicBySlug('oskar-uajld', Language.ru);

      expect(result.books.map((b) => b.authorSlug)).toEqual(['drugoj', 'oskar-uajld']);
    });

    it('booksTotal — отдельный счёт, а не длина массива', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(wildeTranslation());
      prisma.bookVersion.findMany.mockResolvedValue([cardRow()]);
      prisma.bookVersion.count.mockResolvedValue(7);

      const result = await service.getPublicBySlug('oskar-uajld', Language.ru);

      expect(result.books).toHaveLength(1);
      expect(result.booksTotal).toBe(7);
    });

    it('alternates — переводы автора с индексируемостью по числу книг на языке', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(wildeTranslation());
      prisma.$queryRaw.mockImplementation((strings: unknown) => {
        const sql = Array.isArray(strings) ? strings.join('?') : '';
        if (sql.includes('"booksCount"') && sql.includes('LEFT JOIN "BookVersion"')) {
          return Promise.resolve([
            { lang: Language.en, slug: 'oscar-wilde', booksCount: 3 },
            { lang: Language.ru, slug: 'oskar-uajld', booksCount: 0 },
          ]);
        }
        return Promise.resolve([]);
      });

      const result = await service.getPublicBySlug('oskar-uajld', Language.ru);

      expect(result.alternates).toEqual([
        { lang: Language.en, slug: 'oscar-wilde', indexable: true },
        { lang: Language.ru, slug: 'oskar-uajld', indexable: false },
      ]);
      // Запрос — по автору страницы, а не по переводу или чужому id.
      const call = prisma.$queryRaw.mock.calls.find(([strings]) =>
        (Array.isArray(strings) ? strings.join('?') : '').includes('LEFT JOIN "BookVersion"'),
      );
      expect(call?.slice(1)).toContain('auth1');
    });

    describe('похожие авторы (T3)', () => {
      /** Условие языка заглушки: нет условия, равенство или `{ in: [...] }`. */
      const languageAllows = (cond: unknown, language: Language): boolean => {
        if (cond === undefined) return true;
        if (typeof cond === 'object' && cond !== null && 'in' in cond) {
          return (cond as { in: unknown[] }).in.includes(language);
        }
        return cond === language;
      };

      /** Заглушка счёта книг похожих авторов на языке страницы: линкуемы `linkable`. */
      const linkableAuthors = (linkable: string[]) =>
        prisma.$queryRaw.mockImplementation((strings: unknown) => {
          const sql = Array.isArray(strings) ? strings.join('?') : '';
          return Promise.resolve(
            sql.includes('JOIN "BookVersion"') && sql.includes('"authorId" IN')
              ? linkable.map((authorId) => ({ authorId }))
              : [],
          );
        });

      it('слаг другого языка находит автора и отдаёт его перевод на языке страницы', async () => {
        prisma.authorTranslation.findFirst.mockResolvedValue(
          wildeTranslation({ similarSlugs: ['bernard-shaw'] }),
        );
        prisma.authorTranslation.findMany.mockImplementation(
          (args: { where: { slug?: unknown; authorId?: unknown; language?: unknown } }) => {
            if (args.where.slug) {
              // Заглушка исполняет фильтр языка, если он задан: иначе возврат поиска
              // «только на языке страницы» прошёл бы незамеченным.
              const shaw = {
                authorId: 'shaw',
                language: Language.en,
                slug: 'bernard-shaw',
                name: 'Bernard Shaw',
                photoUrl: null,
                author: { birthDate: '1856', deathDate: null },
              };
              return Promise.resolve(
                languageAllows(args.where.language, shaw.language) ? [shaw] : [],
              );
            }
            if (args.where.language === Language.ru) {
              return Promise.resolve([
                {
                  authorId: 'shaw',
                  slug: 'bernard-shou',
                  name: 'Бернард Шоу',
                  photoUrl: 'https://e.org/shaw.jpg',
                },
              ]);
            }
            return Promise.resolve([]);
          },
        );

        linkableAuthors(['shaw']);

        const result = await service.getPublicBySlug('oskar-uajld', Language.ru);

        expect(result.similarAuthors).toEqual([
          {
            name: 'Бернард Шоу',
            slug: 'bernard-shou',
            photoUrl: 'https://e.org/shaw.jpg',
            birthDate: '1856',
            deathDate: null,
          },
        ]);
      });

      // «Ссылка = карта сайта = robots»: страница автора без книг на языке закрыта `noindex`.
      it('учитывает не больше 20 слагов из similarSlugs', async () => {
        const many = Array.from({ length: 30 }, (_, i) => `slug-${i}`);
        prisma.authorTranslation.findFirst.mockResolvedValue(
          wildeTranslation({ similarSlugs: many }),
        );

        await service.getPublicBySlug('oskar-uajld', Language.ru);

        const [args] = prisma.authorTranslation.findMany.mock.calls[0] as [
          { where: { slug: { in: string[] } } },
        ];
        expect(args.where.slug.in).toEqual(many.slice(0, 20));
      });

      it('перевод без опубликованных книг на языке страницы — имя без ссылки', async () => {
        prisma.authorTranslation.findFirst.mockResolvedValue(
          wildeTranslation({ similarSlugs: ['bernard-shou'] }),
        );
        prisma.authorTranslation.findMany.mockImplementation(
          (args: { where: { slug?: unknown } }) =>
            Promise.resolve(
              args.where.slug
                ? [
                    {
                      authorId: 'shaw',
                      language: Language.ru,
                      slug: 'bernard-shou',
                      name: 'Бернард Шоу',
                      photoUrl: null,
                      author: { birthDate: '1856', deathDate: null },
                    },
                  ]
                : [
                    {
                      authorId: 'shaw',
                      slug: 'bernard-shou',
                      name: 'Бернард Шоу',
                      photoUrl: 'https://e.org/shaw.jpg',
                    },
                  ],
            ),
        );
        linkableAuthors([]);

        const result = await service.getPublicBySlug('oskar-uajld', Language.ru);

        expect(result.similarAuthors).toEqual([
          {
            name: 'Бернард Шоу',
            slug: null,
            photoUrl: 'https://e.org/shaw.jpg',
            birthDate: '1856',
            deathDate: null,
          },
        ]);
      });

      it('сам автор страницы не попадает, два слага одного автора — одна запись, порядок слагов', async () => {
        prisma.authorTranslation.findFirst.mockResolvedValue(
          wildeTranslation({
            similarSlugs: ['oscar-wilde', 'chekhov', 'bernard-shaw', 'bernard-shou'],
          }),
        );
        prisma.authorTranslation.findMany.mockImplementation(
          (args: { where: { slug?: unknown } }) =>
            Promise.resolve(
              args.where.slug
                ? [
                    {
                      authorId: 'auth1',
                      language: Language.en,
                      slug: 'oscar-wilde',
                      name: 'Oscar Wilde',
                      photoUrl: null,
                      author: { birthDate: '1856', deathDate: null },
                    },
                    {
                      authorId: 'shaw',
                      language: Language.en,
                      slug: 'bernard-shaw',
                      name: 'Bernard Shaw',
                      photoUrl: null,
                      author: { birthDate: '1856', deathDate: null },
                    },
                    {
                      authorId: 'shaw',
                      language: Language.ru,
                      slug: 'bernard-shou',
                      name: 'Бернард Шоу',
                      photoUrl: null,
                      author: { birthDate: '1856', deathDate: null },
                    },
                    {
                      authorId: 'chekhov',
                      language: Language.ru,
                      slug: 'chekhov',
                      name: 'Чехов',
                      photoUrl: null,
                      author: { birthDate: '1856', deathDate: null },
                    },
                  ]
                : [
                    {
                      authorId: 'shaw',
                      slug: 'bernard-shou',
                      name: 'Бернард Шоу',
                      photoUrl: 'https://e.org/shaw.jpg',
                    },
                    {
                      authorId: 'chekhov',
                      slug: 'chekhov',
                      name: 'Чехов',
                      photoUrl: 'https://e.org/chekhov.jpg',
                    },
                  ],
            ),
        );
        linkableAuthors(['shaw', 'chekhov']);

        const result = await service.getPublicBySlug('oskar-uajld', Language.ru);

        expect(result.similarAuthors).toEqual([
          {
            name: 'Чехов',
            slug: 'chekhov',
            photoUrl: 'https://e.org/chekhov.jpg',
            birthDate: '1856',
            deathDate: null,
          },
          {
            name: 'Бернард Шоу',
            slug: 'bernard-shou',
            photoUrl: 'https://e.org/shaw.jpg',
            birthDate: '1856',
            deathDate: null,
          },
        ]);
        // Счёт книг — по языку страницы и ровно по найденным авторам.
        const linkCall = prisma.$queryRaw.mock.calls.find(([strings]) =>
          (Array.isArray(strings) ? strings.join('?') : '').includes('"authorId" IN'),
        );
        // Параметры шаблона: `PUBLISHED_BOOKS_JOIN`, язык, `Prisma.join(authorIds)`.
        const params = (linkCall ?? []) as unknown[];
        expect(params[2]).toBe(Language.ru);
        expect((params[3] as { values: unknown[] }).values).toEqual(['shaw', 'chekhov']);
        // Пара `(language, slug)` — по уникальному индексу, а не полный проход по слагу.
        const [args] = prisma.authorTranslation.findMany.mock.calls[0] as [
          { where: { language: { in: string[] } } },
        ];
        expect(args.where.language.in.sort()).toEqual(Object.values(Language).sort());
      });

      it('без перевода на языке страницы — имя без слага; ненайденный слаг пропускается', async () => {
        prisma.authorTranslation.findFirst.mockResolvedValue(
          wildeTranslation({ similarSlugs: ['nobody', 'bernard-shaw'] }),
        );
        prisma.authorTranslation.findMany.mockImplementation(
          (args: { where: { slug?: unknown } }) =>
            Promise.resolve(
              args.where.slug
                ? [
                    {
                      authorId: 'shaw',
                      language: Language.en,
                      slug: 'bernard-shaw',
                      name: 'Bernard Shaw',
                      photoUrl: null,
                      author: { birthDate: '1856', deathDate: null },
                    },
                  ]
                : [],
            ),
        );

        const result = await service.getPublicBySlug('oskar-uajld', Language.ru);

        expect(result.similarAuthors).toEqual([
          { name: 'Bernard Shaw', slug: null, photoUrl: null, birthDate: '1856', deathDate: null },
        ]);
      });
    });

    it('returns author public view data with translated books', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue({
        id: 'trans1',
        authorId: 'auth1',
        slug: 'oscar-wilde',
        language: Language.en,
        name: 'Oscar Wilde',
        biography: 'Bio text',
        quotes: [],
        faq: [],
        similarSlugs: [],
        author: {
          id: 'auth1',
          birthDate: '1854-10-16',
          deathDate: '1900-11-30',
        },
      });

      prisma.bookVersion.findMany.mockResolvedValue([cardRow({ bookId: 'b1', authorId: 'auth1' })]);

      prisma.bookRating.groupBy.mockResolvedValue([
        { bookId: 'b1', _avg: { score: 4.5 }, _count: { score: 2 } },
      ]);

      const result = await service.getPublicBySlug('oscar-wilde', Language.en);
      expect(result.name).toBe('Oscar Wilde');
      expect(result.books).toHaveLength(1);
      expect(result.books[0].title).toBe('The Picture of Dorian Gray');
      expect(result.books[0].rating).toBe(4.5);
      expect(result.books[0].ratingsCount).toBe(2);
    });

    it('throws NotFoundException if no translation is found by slug', async () => {
      prisma.authorTranslation.findFirst.mockResolvedValue(null);

      await expect(service.getPublicBySlug('oscar-wilde', Language.en)).rejects.toThrow(
        NotFoundException,
      );
    });

    /**
     * `LEGACY-216`. Проверяется **число запросов**, а не форма ответа: до правки
     * страница уходила в базу по разу на каждую книгу автора, и ни один кейс
     * этого не видел - ответ был правильным при любом числе походов.
     *
     * Образец - `book/book.service.query-count.spec.ts`, где тот же приём
     * посажен на `findAll`.
     */
    describe('число запросов за рейтингами (LEGACY-216)', () => {
      const twentyVersions = Array.from({ length: 20 }, (_, i) =>
        cardRow({ id: `v${i}`, bookId: `b${i}`, slug: `book-${i}`, title: `Book ${i}` }),
      );

      beforeEach(() => {
        prisma.authorTranslation.findFirst.mockResolvedValue({
          id: 'trans1',
          authorId: 'auth1',
          slug: 'oscar-wilde',
          language: Language.en,
          name: 'Oscar Wilde',
          biography: 'Bio text',
          quotes: [],
          faq: [],
          similarSlugs: [],
          author: { id: 'auth1', birthDate: null, deathDate: null },
        });
      });

      // С F02-3 рядом идёт ещё один `groupBy` — средняя оценка шапки по всему набору
      // (`where.book`), ровно один на страницу; оценки карточек — свой, по `bookId in`.
      const cardRatingCalls = () =>
        (
          prisma.bookRating.groupBy.mock.calls as Array<[{ where: Record<string, unknown> }]>
        ).filter(([args]) => 'bookId' in args.where);

      it('на двадцати книгах не зовёт bookRating.aggregate ни разу, а groupBy - один на карточки и один на шапку', async () => {
        prisma.bookVersion.findMany.mockResolvedValue(twentyVersions);
        prisma.bookRating.groupBy.mockResolvedValue([]);

        await service.getPublicBySlug('oscar-wilde', Language.en);

        expect(prisma.bookRating.aggregate).toHaveBeenCalledTimes(0);
        expect(cardRatingCalls()).toHaveLength(1);
        expect(prisma.bookRating.groupBy).toHaveBeenCalledTimes(2);
      });

      it('групповой запрос спрашивает идентификаторы всех книг автора', async () => {
        prisma.bookVersion.findMany.mockResolvedValue(twentyVersions);
        prisma.bookRating.groupBy.mockResolvedValue([]);

        await service.getPublicBySlug('oscar-wilde', Language.en);

        const [args] = cardRatingCalls()[0] as [{ where: { bookId: { in: string[] } } }];
        expect(args.where.bookId.in).toEqual(twentyVersions.map((v) => v.bookId));
      });

      it('у автора без книг за оценками карточек в базу не ходит', async () => {
        prisma.bookVersion.findMany.mockResolvedValue([]);

        const result = await service.getPublicBySlug('oscar-wilde', Language.en);

        expect(result.books).toEqual([]);
        expect(cardRatingCalls()).toHaveLength(0);
      });
    });
  });

  describe('list', () => {
    // LEGACY-117. Здесь ранний выход уже стоял (`countPublishedBooksByAuthor`
    // возвращает пустую карту до сборки условия) — спека держит его на месте:
    // `Prisma.join([])` бросает TypeError, и снятие проверки красит её.
    // Проверяется именно **отсутствие вызова** `$queryRaw`.
    it('returns an empty page without touching $queryRaw when the page is out of range', async () => {
      prisma.$transaction.mockImplementation((ops: Array<Promise<unknown>>) => Promise.all(ops));
      prisma.author.count.mockResolvedValue(42);
      prisma.author.findMany.mockResolvedValue([]);
      prisma.$queryRaw.mockRejectedValue(new Error('$queryRaw must not be reached'));

      const res = await service.list(99, 20);

      // Тело целиком, а не по полям (`LEGACY-177`): форма ответа сведена
      // к `{items, pagination}`, и уцелевший рядом ключ `data` или `meta`
      // обязан ронять спеку, а не проходить мимо точечных проверок.
      expect(res).toEqual({
        items: [],
        pagination: { page: 99, limit: 20, total: 42, totalPages: 3 },
      });
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    // LEGACY-352: сервер отвечает за поиск, а не за фильтрацию клиентом.
    // Условие проверяется у ОБОИХ запросов: перенос `where` только на `count`
    // оставил бы `pagination.total: 0` рядом с полной страницей случайных авторов.
    it('filters by translation name (case-insensitive) when search is given', async () => {
      prisma.$transaction.mockImplementation((ops: Array<Promise<unknown>>) => Promise.all(ops));
      prisma.author.count.mockResolvedValue(0);
      prisma.author.findMany.mockResolvedValue([]);

      const res = await service.list(1, 20, 'tolstoy');

      const expectedWhere = {
        translations: { some: { name: { contains: 'tolstoy', mode: 'insensitive' } } },
      };
      expect(prisma.author.count).toHaveBeenCalledTimes(1);
      expect(prisma.author.count).toHaveBeenCalledWith({ where: expectedWhere });
      expect(prisma.author.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.author.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere }),
      );
      expect(res).toEqual({
        items: [],
        pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
      });
    });

    // `%` и `_` — символы запроса, а не подстановки: без экранирования
    // `?q=%` вернул бы первую сотню авторов вместо пустого списка.
    it('escapes LIKE wildcards and trims the term', async () => {
      prisma.$transaction.mockImplementation((ops: Array<Promise<unknown>>) => Promise.all(ops));
      prisma.author.count.mockResolvedValue(0);
      prisma.author.findMany.mockResolvedValue([]);

      await service.list(1, 20, '  100%_  ');

      const expectedWhere = {
        translations: {
          some: { name: { contains: '100\\%\\_', mode: 'insensitive' } },
        },
      };
      expect(prisma.author.count).toHaveBeenCalledTimes(1);
      expect(prisma.author.count).toHaveBeenCalledWith({ where: expectedWhere });
      // Страницу собирает `findMany`, и сырой терм именно в нём дал бы
      // `meta.total: 0` рядом с полной страницей случайных авторов.
      expect(prisma.author.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.author.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere }),
      );
    });

    // Пустой и пробельный запрос — это «без отбора», а не «совпадение со всем».
    it('ignores a blank search instead of matching everything', async () => {
      prisma.$transaction.mockImplementation((ops: Array<Promise<unknown>>) => Promise.all(ops));
      prisma.author.count.mockResolvedValue(0);
      prisma.author.findMany.mockResolvedValue([]);

      await service.list(1, 20, '   ');

      expect(prisma.author.count).toHaveBeenCalledTimes(1);
      expect(prisma.author.count).toHaveBeenCalledWith({ where: undefined });
      expect(prisma.author.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.author.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: undefined }),
      );
    });

    // Экран листает страницами по 20: авторы одного импорта делят `createdAt`,
    // и без второго ключа сортировки Postgres вправе раздать их между страницами
    // по-разному — автор попал бы на две страницы или ни на одну.
    it('orders by createdAt with id as a tiebreaker', async () => {
      prisma.$transaction.mockImplementation((ops: Array<Promise<unknown>>) => Promise.all(ops));
      prisma.author.count.mockResolvedValue(0);
      prisma.author.findMany.mockResolvedValue([]);

      await service.list(2, 20);

      expect(prisma.author.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.author.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: 20,
          take: 20,
        }),
      );
    });
  });

  describe('findOne', () => {
    // LEGACY-352: страница правки автора раньше искала запись в первой
    // странице `list()` и не находила авторов за сотым — одиночное чтение
    // снимает поиск целиком.
    it('throws NotFoundException when the author does not exist', async () => {
      prisma.author.findUnique.mockResolvedValue(null);

      await expect(service.findOne('missing')).rejects.toThrow(NotFoundException);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('returns the author shaped like a list() item', async () => {
      prisma.author.findUnique.mockResolvedValue({
        id: 'auth1',
        birthDate: null,
        deathDate: null,
        translations: [
          {
            language: 'en',
            slug: 'jane-doe',
            name: 'Jane Doe',
            wikidataUrl: null,
            wikipediaUrl: null,
            photoUrl: null,
          },
        ],
      });
      prisma.$queryRaw.mockResolvedValue([{ authorId: 'auth1', booksCount: 3 }]);

      const res = await service.findOne('auth1');

      expect(res).toMatchObject({
        id: 'auth1',
        slug: 'jane-doe',
        name: 'Jane Doe',
        booksCount: 3,
      });
      expect(prisma.author.findUnique).toHaveBeenCalledTimes(1);
      expect(prisma.author.findUnique).toHaveBeenCalledWith({
        where: { id: 'auth1' },
        include: { translations: { include: { seo: true } } },
      });
    });
  });

  describe('listPublic', () => {
    /**
     * `$queryRaw` вызывается тегом шаблона, поэтому мок получает
     * `(strings, ...values)`, а вложенные `Prisma.sql` приезжают значениями.
     * Собираем из этого читаемый SQL: проверять надо именно текст запроса —
     * сортировку, `HAVING`, потолок, — а не факт вызова.
     */
    const renderValue = (value: unknown): string => {
      if (value && typeof value === 'object' && 'strings' in value && 'values' in value) {
        const sql = value as { strings: readonly string[]; values: readonly unknown[] };
        return sql.strings
          .map((part, at) => (at === 0 ? part : renderValue(sql.values[at - 1]) + part))
          .join('');
      }
      return JSON.stringify(value);
    };

    const renderCall = (call: unknown[]): string => {
      const [strings, ...values] = call as [readonly string[], ...unknown[]];
      return strings
        .map((part, at) => (at === 0 ? part : renderValue(values[at - 1]) + part))
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
    };

    const pageSql = () => renderCall(prisma.$queryRaw.mock.calls[0]);
    const totalSql = () => renderCall(prisma.$queryRaw.mock.calls[1]);

    const ROW = {
      authorId: 'a1',
      booksCount: 28,
      audioCount: 9,
      bioSource: '<p>Русский писатель.</p>',
    };

    const AUTHOR = {
      id: 'a1',
      birthDate: '1821-11-11',
      deathDate: '1881-02-09',
      translations: [
        { language: Language.ru, slug: 'dostoevskiy', name: 'Фёдор Достоевский' },
        { language: Language.en, slug: 'dostoevsky', name: 'Fyodor Dostoevsky' },
      ],
    };

    const PAGE_TRANSLATION = {
      authorId: 'a1',
      slug: 'dostoevskiy',
      name: 'Фёдор Достоевский',
      photoUrl: 'https://media.bibliaris.com/a1.jpg',
    };

    /** Одна выдача из четырёх запросов: страница, total и две добирающих. */
    const arrange = (
      rows: Array<typeof ROW> = [ROW],
      total = 1,
      authors: Array<typeof AUTHOR> = [AUTHOR],
      pageTranslations: Array<typeof PAGE_TRANSLATION> = [PAGE_TRANSLATION],
    ) => {
      prisma.$transaction.mockImplementation((ops: Array<Promise<unknown>>) => Promise.all(ops));
      prisma.$queryRaw.mockResolvedValueOnce(rows).mockResolvedValueOnce([{ total }]);
      prisma.author.findMany.mockResolvedValue(authors);
      prisma.authorTranslation.findMany.mockResolvedValue(pageTranslations);
    };

    it('builds the card from the path-language translation and the batched counters', async () => {
      arrange();

      const res = await service.listPublic(Language.ru);

      expect(res.data).toEqual([
        {
          id: 'a1',
          slug: 'dostoevskiy',
          name: 'Фёдор Достоевский',
          birthDate: '1821-11-11',
          deathDate: '1881-02-09',
          photoUrl: 'https://media.bibliaris.com/a1.jpg',
          shortBio: 'Русский писатель.',
          booksCount: 28,
          audioCount: 9,
          translations: [
            { language: Language.ru, slug: 'dostoevskiy', name: 'Фёдор Достоевский' },
            { language: Language.en, slug: 'dostoevsky', name: 'Fyodor Dostoevsky' },
          ],
        },
      ]);
      expect(res.meta).toEqual({ page: 1, limit: 24, total: 1, totalPages: 1 });
    });

    // 🔴 LEGACY-214: анонимной ручке незачем биография, quotes, faq и Seo каждого
    // перевода. Тест держит состав ответа, а не только его наличие.
    it('never leaks the full biography or the editorial fields', async () => {
      arrange([{ ...ROW, bioSource: `${'слово '.repeat(60)}хвост` }], 1);

      const [card] = (await service.listPublic(Language.ru)).data;

      expect(Object.keys(card).sort()).toEqual([
        'audioCount',
        'birthDate',
        'booksCount',
        'deathDate',
        'id',
        'name',
        'photoUrl',
        'shortBio',
        'slug',
        'translations',
      ]);
      expect(card.shortBio!.endsWith('…')).toBe(true);
      expect([...card.shortBio!].length).toBeLessThanOrEqual(161);
      expect(card.translations.every((t) => Object.keys(t).length === 3)).toBe(true);
    });

    it('reads only the whitelisted columns of the page-language translation', async () => {
      arrange();

      await service.listPublic(Language.ru);

      expect(prisma.authorTranslation.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.authorTranslation.findMany).toHaveBeenCalledWith({
        where: { authorId: { in: ['a1'] }, language: Language.ru },
        select: {
          authorId: true,
          slug: true,
          name: true,
          photoUrl: true,
        },
      });
    });

    // 🔴 `@db.Text` на двадцать четыре карточки ради ста шестидесяти знаков —
    // мегабайты по сети. Базa обрезает биографию сама, добор её не читает вовсе.
    it('takes the short bio from the query, never reading the full biography', async () => {
      arrange();

      await service.listPublic(Language.ru);

      expect(pageSql()).toContain('MIN(left(t.biography,');
      const select = prisma.authorTranslation.findMany.mock.calls[0][0].select;
      expect(select).not.toHaveProperty('biography');
    });

    it('rejects a letter outside the alphabet of the path language', async () => {
      await expect(service.listPublic(Language.ru, { letter: 'W' })).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.listPublic(Language.en, { letter: 'Д' })).rejects.toThrow(
        BadRequestException,
      );
      // Отказ до запроса: пустой ответ с кодом 200 осел бы в общем кэше.
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('accepts an own letter in either case and the # group', async () => {
      for (const letter of ['д', 'Д', '#']) {
        jest.clearAllMocks();
        arrange();
        await expect(service.listPublic(Language.ru, { letter })).resolves.toBeDefined();
      }
    });

    it('sorts alphabetically by default, with a tiebreaker for stable paging', async () => {
      arrange();

      await service.listPublic(Language.ru);

      expect(pageSql()).toContain('ORDER BY t.name ASC, t."authorId" ASC');
      expect(pageSql()).toContain('LIMIT 24 OFFSET 0');
    });

    // 🔴 Требование ТЗ: на тысяче авторов «взять всех, отсортировать в памяти,
    // потом отрезать» собрало бы страницу из случайных людей.
    it('sorts and pages by book count inside the SQL, not in JavaScript', async () => {
      arrange();

      await service.listPublic(Language.ru, { sort: 'books', page: 3, limit: 10 });

      expect(pageSql()).toContain('ORDER BY "booksCount" DESC, t.name ASC, t."authorId" ASC');
      expect(pageSql()).toContain('LIMIT 10 OFFSET 20');
    });

    it('counts audiobooks by BookType audio in the same query as the books', async () => {
      arrange();

      await service.listPublic(Language.ru);

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
      expect(pageSql()).toContain(
        'COUNT(DISTINCT bv."bookId") FILTER (WHERE bv.type = \'audio\')::int AS "audioCount"',
      );
      // Двойное условие связи: FK в проде NULL у всех опубликованных версий.
      expect(pageSql()).toContain('bv."authorId" = t."authorId" OR bv.author = t.name');
    });

    it('searches by name case-insensitively and escapes LIKE wildcards', async () => {
      arrange();

      await service.listPublic(Language.ru, { search: '100%_дост' });

      expect(pageSql()).toContain('t.name ILIKE "%100\\\\%\\\\_дост%" ESCAPE \'\\\'');
    });

    it('ignores a blank search instead of matching everything', async () => {
      arrange();

      await service.listPublic(Language.ru, { search: '   ' });

      expect(pageSql()).not.toContain('ILIKE');
    });

    it('filters by letter through the folded first letter', async () => {
      arrange();

      await service.listPublic(Language.ru, { letter: 'д' });

      // `btrim` парен `.trim()` в `indexLetterOf`: имя с ведущим пробелом
      // обязано попасть под ту же букву, что показывает указатель.
      expect(pageSql()).toContain('upper(left(translate(btrim(t.name),');
      expect(pageSql()).toContain('= "Д"');
    });

    it('filters # as "starts with none of the alphabet"', async () => {
      arrange();

      await service.listPublic(Language.ru, { letter: '#' });

      expect(pageSql()).toContain('<> ALL (');
    });

    it('applies the same conditions to the page and to the total', async () => {
      arrange();

      await service.listPublic(Language.ru, { search: 'дост', letter: 'д' });

      expect(totalSql()).toContain('ILIKE');
      expect(totalSql()).toContain('= "Д"');
      expect(totalSql()).toContain('SELECT COUNT(*)::int AS total FROM (');
    });

    it('drops authors without books only when hasBooks is asked for', async () => {
      arrange();
      await service.listPublic(Language.ru, { hasBooks: true });
      expect(pageSql()).toContain('HAVING COUNT(DISTINCT bv."bookId") > 0');
      expect(totalSql()).toContain('HAVING COUNT(DISTINCT bv."bookId") > 0');

      jest.clearAllMocks();
      arrange();
      await service.listPublic(Language.ru);
      expect(pageSql()).not.toContain('HAVING');
    });

    // 🔴 Второй рубеж после `@Max` в DTO: сервис зовётся не только из контроллера.
    it('clamps the page size and reports the applied value in meta', async () => {
      arrange([ROW], 250);

      const res = await service.listPublic(Language.ru, { limit: 1000 });

      expect(pageSql()).toContain('LIMIT 100 OFFSET 0');
      expect(res.meta.limit).toBe(100);
      expect(res.meta.totalPages).toBe(3);
    });

    it('falls back to the defaults on a garbage page or limit', async () => {
      arrange();

      const res = await service.listPublic(Language.ru, {
        page: Number.NaN,
        limit: 0,
      });

      expect(res.meta).toEqual({ page: 1, limit: 24, total: 1, totalPages: 1 });
    });

    it('returns an empty page without hydrating when nothing matched', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ total: 0 }]);

      const res = await service.listPublic(Language.ru, { search: 'никого' });

      expect(res.data).toEqual([]);
      expect(res.meta).toEqual({ page: 1, limit: 24, total: 0, totalPages: 0 });
      expect(prisma.author.findMany).not.toHaveBeenCalled();
      expect(prisma.authorTranslation.findMany).not.toHaveBeenCalled();
    });

    // Расхождение между запросом страницы и добором — не «нет данных». Пустое
    // имя со ссылкой в никуда хуже отсутствующей карточки.
    it('drops a row whose page-language translation did not come back', async () => {
      arrange(
        [ROW, { ...ROW, authorId: 'a2', booksCount: 3, audioCount: 0 }],
        2,
        [AUTHOR],
        [PAGE_TRANSLATION],
      );

      const res = await service.listPublic(Language.ru);

      expect(res.data).toHaveLength(1);
      expect(res.data[0].id).toBe('a1');
    });

    it('keeps the order the SQL returned, not the order Prisma hydrated', async () => {
      const second = { ...AUTHOR, id: 'a2', translations: [] };
      const secondTranslation = {
        ...PAGE_TRANSLATION,
        authorId: 'a2',
        slug: 'wilde',
        name: 'Wilde',
      };
      arrange(
        [{ ...ROW, authorId: 'a2', booksCount: 40, audioCount: 1 }, ROW],
        2,
        [AUTHOR, second],
        [PAGE_TRANSLATION, secondTranslation],
      );

      const res = await service.listPublic(Language.ru, { sort: 'books' });

      expect(res.data.map((a) => a.id)).toEqual(['a2', 'a1']);
    });
  });

  describe('listPublicLetters', () => {
    it('returns the whole alphabet with zeros, # last, always filtered to authors with books', async () => {
      prisma.$queryRaw.mockResolvedValue([
        { letter: 'Д', count: 12 },
        { letter: 'А', count: 3 },
      ]);

      const letters = await service.listPublicLetters(Language.ru);

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(letters).toHaveLength(30); // 29 букв алфавита плюс `#`
      expect(letters[0]).toEqual({ letter: 'А', count: 3 });
      expect(letters.at(-1)).toEqual({ letter: '#', count: 0 });
      expect(letters.find((l) => l.letter === 'Д')).toEqual({ letter: 'Д', count: 12 });
      expect(letters.find((l) => l.letter === 'Б')).toEqual({ letter: 'Б', count: 0 });
    });

    // Счётчик буквы обязан совпасть с числом карточек под ней, а хаб показывает
    // только авторов с книгами.
    it('keeps the has-books filter in the query itself', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await service.listPublicLetters(Language.en);

      const [strings] = prisma.$queryRaw.mock.calls[0] as [readonly string[]];
      expect(strings.join(' ')).toContain('HAVING COUNT(DISTINCT bv."bookId") > 0');
    });

    it('folds a letter outside the page alphabet into #', async () => {
      prisma.$queryRaw.mockResolvedValue([
        { letter: 'W', count: 2 },
        { letter: '5', count: 1 },
      ]);

      const letters = await service.listPublicLetters(Language.ru);

      expect(letters.at(-1)).toEqual({ letter: '#', count: 3 });
    });
  });
});
