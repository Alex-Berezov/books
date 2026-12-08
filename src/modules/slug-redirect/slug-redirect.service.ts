import { Injectable } from '@nestjs/common';
import { Language, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { getSupportedLanguages } from '../../shared/language/language.util';
import { isBookSlugLive } from '../../shared/slug/book-slug-liveness';

/**
 * Типы сущностей, у которых слаг — публичный URL. Строки, а не enum: см. схему.
 *
 * Единственное место, где список задан: `SlugRedirectQueryDto` выводит из него и
 * `@IsIn`, и Swagger-enum, а контроллер собственной валидации не имеет. Значит
 * добавление типа здесь сразу открывает его и на публичном резолве.
 */
export const SLUG_REDIRECT_ENTITY_TYPES = ['category', 'tag', 'book', 'author', 'page'] as const;
export type SlugRedirectEntityType = (typeof SLUG_REDIRECT_ENTITY_TYPES)[number];

/** Клиент внутри транзакции или обычный — запись обязана идти вместе со сменой слага. */
type PrismaLike = Prisma.TransactionClient | PrismaService;

export interface SlugChange {
  entityType: SlugRedirectEntityType;
  language: Language;
  oldSlug: string;
  newSlug: string;
}

/**
 * История слагов и разрешение старых адресов (LEGACY-062).
 *
 * Слаг таксономии — индексируемый публичный URL. Смена слага без редиректа теряет
 * накопленные поисковые сигналы и превращает внешние ссылки в 404, а заметно это
 * становится через недели, по падению трафика.
 */
@Injectable()
export class SlugRedirectService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Записать смену слага. Вызывать **в той же транзакции**, что и саму смену:
   * иначе возможен момент, когда слаг уже новый, а редиректа ещё нет.
   *
   * Три случая, каждый из которых ломает наивную реализацию:
   *
   * 1. **Цепочка.** A→B, затем B→C. Наивно получилось бы два звена, и браузер шёл бы
   *    A→B→C. Здесь записи, ведущие на B, переписываются на C: старый адрес всегда
   *    ведёт в конечную точку одним переходом.
   * 2. **Цикл.** A→B, затем B→A. После переписывания звено A→B стало бы A→A —
   *    редиректом на себя, то есть бесконечным циклом в браузере. Такие записи
   *    удаляются.
   * 3. **Слаг занят заново.** Если новый слаг совпал с чьим-то старым, запись
   *    `newSlug → …` устарела: адрес снова живой и должен открывать сущность, а не
   *    уводить куда-то. Такая запись удаляется — в языке смены, а у книги во всех
   *    языках (`releaseBookSlug`).
   *
   * Слаг версии книги: после записи самой версии звать ещё `propagateBookSlugChange` —
   * остальные языки ведёт он.
   */
  async record(change: SlugChange, tx?: PrismaLike): Promise<void> {
    const db = tx ?? this.prisma;
    const { entityType, language, oldSlug, newSlug } = change;

    if (!oldSlug || !newSlug || oldSlug === newSlug) return;

    // (3) новый слаг снова живой — редирект с него больше не нужен
    if (entityType === 'book') {
      await this.releaseBookSlug(newSlug, db);
    } else {
      await db.slugRedirect.deleteMany({ where: { entityType, language, oldSlug: newSlug } });
    }

    await this.rewriteInLanguage(change, db);
  }

  /**
   * Шаги (1) и upsert `record` — всегда в языке смены (остальные языки книги —
   * `propagateBookSlugChange`). Отдельно от шага (3), чтобы смена
   * базового слага книги снимала остаточные редиректы один раз, а не по разу на язык.
   */
  private async rewriteInLanguage(change: SlugChange, db: PrismaLike): Promise<void> {
    const { entityType, language, oldSlug, newSlug } = change;

    // (1) цепочки: всё, что вело на прежний адрес, ведёт теперь на новый
    await db.slugRedirect.updateMany({
      where: { entityType, language, newSlug: oldSlug },
      data: { newSlug },
    });

    await db.slugRedirect.upsert({
      where: { entityType_language_oldSlug: { entityType, language, oldSlug } },
      create: { entityType, language, oldSlug, newSlug },
      update: { newSlug },
    });

    // (2) циклы отдельной уборки не требуют.
    //
    // Редиректом на самого себя может стать только строка, чей `oldSlug` равен новому
    // слагу: переписывание цепочек перевело бы её на адрес, равный её же старому. Ровно
    // эти строки удаляет шаг «новый слаг снова живой» — а значит, самоссылка не выживает.
    //
    // ⚠️ Порядок этих двух шагов роли не играет: множество строк одно и то же, удалит
    // их шаг до или после переписывания. Проверено мутацией — перестановка не роняет
    // ни одной посадки. Убрать удаление целиком **нельзя**: обмен слагами туда-обратно
    // тогда оставляет A→A и бесконечный переход в браузере (посадка «never leaves a
    // redirect pointing at itself» краснеет).
  }

  /**
   * Смена слага **версии** книги в остальных языках (`LEGACY-488`, слово владельца
   * 07.12.2026: чинить во всех языках; правило — решение арбитра `T201 | LEGACY-488`).
   * Звать **после** записи самой версии и только клиентом её транзакции: живость слагов
   * считается по уже изменённым данным. Язык смены сюда не входит — его ведёт `record`,
   * он же до этого снимает строки с нового слага, поэтому редиректа на себя не выйдет.
   *
   * - Старый слаг держит другая версия в любом статусе или `Book.slug` — ничего не
   *   трогается: после публикации держателя переходы на старый слаг снова рабочие,
   *   а переписанные цепочки пропали бы вместе с переименованной версией.
   * - Иначе цепочки, ведшие на старый слаг, ведут на новый. Не переписать их и при
   *   неотвечающем новом нельзя: строка осталась бы на слаге, который потом займёт другая книга.
   * - Строка «старый → новый» пишется, только если новый отвечает.
   * - Своя строка языка, цель которой кто-то держит (так же, в любом статусе), главнее:
   *   она остаётся, и цепочки идут туда же.
   */
  async propagateBookSlugChange(
    change: Omit<SlugChange, 'entityType'>,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const { language: ownLanguage, oldSlug, newSlug } = change;

    if (await this.isBookSlugHeld(oldSlug, tx)) return;
    const newSlugLive = await isBookSlugLive(tx, newSlug);

    const languages = getSupportedLanguages().filter((language) => language !== ownLanguage);
    // Не больше строки на язык: `@@unique([entityType, language, oldSlug])`.
    const ownRows = await tx.slugRedirect.findMany({
      where: { entityType: 'book', language: { in: languages }, oldSlug },
      select: { language: true, newSlug: true },
    });

    const keptLanguages: Language[] = [];
    for (const row of ownRows) {
      if (!(await this.isBookSlugHeld(row.newSlug, tx))) continue;
      keptLanguages.push(row.language);
      await tx.slugRedirect.updateMany({
        // Строка с самой цели стала бы редиректом на себя.
        where: {
          entityType: 'book',
          language: row.language,
          newSlug: oldSlug,
          oldSlug: { not: row.newSlug },
        },
        data: { newSlug: row.newSlug },
      });
    }

    const rest = languages.filter((language) => !keptLanguages.includes(language));
    await tx.slugRedirect.updateMany({
      where: { entityType: 'book', language: { in: rest }, newSlug: oldSlug },
      data: { newSlug },
    });
    if (!newSlugLive) return;

    await tx.slugRedirect.updateMany({
      where: { entityType: 'book', language: { in: rest }, oldSlug },
      data: { newSlug },
    });
    await tx.slugRedirect.createMany({
      data: rest.map((language) => ({ entityType: 'book', language, oldSlug, newSlug })),
      skipDuplicates: true,
    });
  }

  /**
   * Книга (её `Book.slug` или версия) берёт слаг — снять книжные редиректы **с** него
   * во всех языках (`LEGACY-437`).
   *
   * Адрес книги отвечает в любом языке: `getOverview` ищет версию в языке пути, затем
   * версию с этим слагом в любом языке, затем `Book.slug`. Строка `L1: a→b`, оставшаяся,
   * когда `a` взяли в L2, переживёт уход владельца `a` и уведёт `/L1/books/a` на то, что
   * к тому времени заняло `b`. Звать на **каждом** пути, где книга получает слаг: смена,
   * создание версии со слагом, первый слаг версии, создание книги — в той же транзакции,
   * под тем же замком слагов (`lockBookSlugs`), что и проверка конфликта. Чужой редирект
   * сюда не доходит: его отбивает `findRedirectToOtherBook` ещё на проверке.
   *
   * `language: { in }` — ради индекса `[entityType, language, oldSlug]`: без языка
   * запрос перебирает все книжные редиректы.
   */
  async releaseBookSlug(slug: string, tx?: PrismaLike): Promise<void> {
    if (!slug) return;
    const db = tx ?? this.prisma;
    await db.slugRedirect.deleteMany({
      where: { entityType: 'book', language: { in: Object.values(Language) }, oldSlug: slug },
    });
  }

  /**
   * Смена **базового** слага сущности — того, что не привязан к языку.
   *
   * Публичный URL резолвится по слагу перевода **с фолбэком на базовый**, поэтому
   * старый базовый слаг ломается сразу во всех языках. Запись поэтому идёт для
   * каждого языка: `SlugRedirect` привязан к языку, и «язык не указан» здесь
   * означало бы редирект, не работающий нигде.
   *
   * Назначение — новый **базовый** слаг, а не слаг перевода. Посетитель попадёт на
   * него, страница найдёт термин и уже существующий `resolveTaxonomyDestination`
   * уведёт на локализованный адрес. Два перехода вместо одного — плата за то, что
   * здесь мы не знаем переводов; зато правило остаётся одно и не зависит от того,
   * заведён ли перевод на конкретный язык.
   */
  async recordBaseSlugChange(
    entityType: SlugRedirectEntityType,
    oldSlug: string,
    newSlug: string,
    tx?: PrismaLike,
  ): Promise<void> {
    if (!oldSlug || !newSlug || oldSlug === newSlug) return;

    // У книги шаг (3) и так идёт во всех языках — один раз до цикла, а не по разу на язык.
    if (entityType === 'book') {
      const db = tx ?? this.prisma;
      await this.releaseBookSlug(newSlug, db);
      for (const language of Object.values(Language)) {
        await this.rewriteInLanguage({ entityType, language, oldSlug, newSlug }, db);
      }
      return;
    }

    for (const language of Object.values(Language)) {
      await this.record({ entityType, language, oldSlug, newSlug }, tx);
    }
  }

  /**
   * Снять записи, ведущие НА адрес, который только что умер (`LEGACY-395`).
   *
   * Писатель истории (`record`/`recordBaseSlugChange`) обязан быть и её уборщиком:
   * сущность удалена — старые 308 на её бывший слаг обязаны либо уйти на живого
   * преемника (это решает вызывающий, здесь такого шага нет), либо, если преемника
   * нет, сняться сами — иначе они ведут в 404, а выданный 404 из поискового индекса
   * не отзывается.
   *
   * Уборка всегда **по языкам** (`deadLanguages`), а не по слагу вообще: живость
   * публичного адреса — вопрос про язык (`LEGACY-394`), и уборка обязана перебирать
   * то же множество, по которому шла запись. Само по себе множество и решение,
   * жив ли адрес в каждом языке, — забота вызывающего: оно разное для каждой формы
   * слага (базовый + переводы у категории и тега, один слаг без языка у книги,
   * слаг+язык без базового у страницы и версии книги) и здесь не обобщается.
   */
  async cleanupDeadRedirects(
    entityType: SlugRedirectEntityType,
    deadLanguages: Language[],
    deadSlug: string,
    tx?: PrismaLike,
  ): Promise<void> {
    if (deadLanguages.length === 0) return;
    const db = tx ?? this.prisma;
    await db.slugRedirect.deleteMany({
      where: { entityType, language: { in: deadLanguages }, newSlug: deadSlug },
    });
  }

  /**
   * Куда ведёт старый адрес. `null` — записи нет, и это нормальный ответ: страница
   * тогда честно отвечает 404, а не выдумывает назначение.
   */
  async resolve(
    entityType: SlugRedirectEntityType,
    language: Language,
    slug: string,
  ): Promise<string | null> {
    const row = await this.prisma.slugRedirect.findUnique({
      where: { entityType_language_oldSlug: { entityType, language, oldSlug: slug } },
      select: { newSlug: true },
    });
    return row?.newSlug ?? null;
  }

  /**
   * Слаг держит версия в любом статусе или `Book.slug`. Шире `isBookSlugLive`: временно
   * снятая с публикации версия не отвечает, но адрес остаётся за ней.
   */
  private async isBookSlugHeld(slug: string, tx: Prisma.TransactionClient): Promise<boolean> {
    const version = await tx.bookVersion.findFirst({
      where: { slug, language: { in: getSupportedLanguages() } },
      select: { id: true },
    });
    if (version) return true;

    const book = await tx.book.findFirst({ where: { slug }, select: { id: true } });
    return !!book;
  }
}
