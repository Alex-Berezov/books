import { Injectable, InternalServerErrorException } from '@nestjs/common';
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

// Пространство имён двухаргументного `pg_advisory_xact_lock`; занятые — в перечне у `RECHECK_SCAN_LOCK_KEY`.
const BOOK_REDIRECT_LOCK_NAMESPACE = 831_427_010;

/** Клиент внутри транзакции или обычный — запись обязана идти вместе со сменой слага. */
type PrismaLike = Prisma.TransactionClient | PrismaService;

export interface SlugChange {
  entityType: SlugRedirectEntityType;
  language: Language;
  oldSlug: string;
  newSlug: string;
  /**
   * Книга, чья версия меняет слаг. Обязательна для `entityType: 'book'` (`LEGACY-488`, пачка `T231`):
   * держит ли старый слаг другая версия **этой** книги, решает, переписывать ли цепочки.
   */
  bookId?: string;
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
   *    A→B→C. Здесь записи, ведущие на B, переписываются на C: старый адрес ведёт в
   *    конечную точку одним переходом. Исключение у книги: B держит другая версия этой книги —
   *    цепочки остаются на B (ниже), и при держателе-черновике переходов два: A→B, затем B→C.
   * 2. **Цикл.** A→B, затем B→A. После переписывания звено A→B стало бы A→A —
   *    редиректом на себя, то есть бесконечным циклом в браузере. Такие записи
   *    удаляются.
   * 3. **Слаг занят заново.** Если новый слаг совпал с чьим-то старым, запись
   *    `newSlug → …` устарела: адрес снова живой и должен открывать сущность, а не
   *    уводить куда-то. Такая запись удаляется — в языке смены, а у книги во всех
   *    языках (`releaseBookSlug`).
   *
   * Слаг версии книги: после записи самой версии звать ещё `propagateBookSlugChange` —
   * остальные языки ведёт он. Если старый слаг держит другая версия **этой же** книги
   * (в любом статусе; `Book.slug` не в счёт), цепочки языка смены на новый слаг не переписываются:
   * опубликованный держатель отвечает на старом адресе, черновик ответит после публикации, а пока
   * переход идёт через свою строку «старый → новый» — она пишется как прежде (решения арбитра
   * `T231 | LEGACY-488`, случай 7 и блокер круга 5: два перехода при черновике допустимы).
   */
  async record(change: SlugChange, tx?: PrismaLike): Promise<void> {
    const db = tx ?? this.prisma;
    const { entityType, language, oldSlug, newSlug, bookId } = change;

    if (!oldSlug || !newSlug || oldSlug === newSlug) return;

    // У книги шаги (3) и (1) ведёт `recordBookSlugChange`.
    if (entityType === 'book') {
      await this.recordBookSlugChange({ oldSlug, newSlug, bookId }, [language], db);
      return;
    }

    // (3) новый слаг снова живой — редирект с него больше не нужен
    await db.slugRedirect.deleteMany({ where: { entityType, language, oldSlug: newSlug } });
    await this.rewriteInLanguage(change, db);
  }

  /**
   * Шаги (1) и upsert `record` — всегда в языке смены (остальные языки книги —
   * `propagateBookSlugChange`). Отдельно от шага (3), чтобы смена
   * базового слага книги снимала остаточные редиректы один раз, а не по разу на язык.
   * `isOldSlugHeld` — старый слаг держит другая версия книги, цепочки остаются на нём.
   */
  private async rewriteInLanguage(
    change: SlugChange,
    db: PrismaLike,
    isOldSlugHeld = false,
  ): Promise<void> {
    const { entityType, language, oldSlug, newSlug } = change;

    // (1) цепочки: всё, что вело на прежний адрес, ведёт теперь на новый
    if (!isOldSlugHeld) {
      await db.slugRedirect.updateMany({
        where: { entityType, language, newSlug: oldSlug },
        data: { newSlug },
      });
    }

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
   * - Своя строка языка, цель которой держит **эта же книга** (версия в любом статусе или
   *   `Book.slug`), главнее: она остаётся, и цепочки идут туда же. Цель, занятую чужой книгой
   *   (`T221`), строка не держит: она устарела, и цепочка, ушедшая за ней, привела бы на чужую книгу.
   */
  async propagateBookSlugChange(
    change: Omit<SlugChange, 'entityType'> & { bookId: string },
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const { language: ownLanguage, oldSlug, newSlug, bookId } = change;

    await this.lockBookRedirects(tx);
    if (await this.isBookSlugHeld(oldSlug, tx)) return;
    const newSlugLive = await isBookSlugLive(tx, newSlug);

    const languages = getSupportedLanguages().filter((language) => language !== ownLanguage);
    const ownTargets = await this.ownRowTargets(oldSlug, languages, bookId, tx);
    for (const [language, target] of ownTargets) {
      await this.moveChains([language], oldSlug, target, tx);
    }

    const rest = languages.filter((language) => !ownTargets.has(language));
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
    await this.lockBookRedirects(tx);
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
   *
   * Книга (`bookId` обязателен; звать после записи `Book.slug`): если старый слаг держит
   * версия **этой** книги в любом статусе, цепочки на старый слаг не переписываются — адрес
   * отвечает или снова ответит через неё; строки «старый → новый» пишутся во всех языках, как
   * у `record` (решения арбитра `T231 | LEGACY-488`, случай 5): редирект читается только на 404,
   * и живой держатель его перекрывает, а держатель-черновик без них оставил бы адрес в 404.
   */
  async recordBaseSlugChange(
    entityType: SlugRedirectEntityType,
    oldSlug: string,
    newSlug: string,
    tx?: PrismaLike,
    bookId?: string,
  ): Promise<void> {
    if (!oldSlug || !newSlug || oldSlug === newSlug) return;

    // У книги шаг (3) и так идёт во всех языках — один раз до цикла, а не по разу на язык.
    if (entityType === 'book') {
      const languages = getSupportedLanguages();
      await this.recordBookSlugChange({ oldSlug, newSlug, bookId }, languages, tx ?? this.prisma);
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
   * преемника (у книги — `cleanupDeadBookSlugs` с `bookId`, у остальных решает вызывающий), либо, если преемника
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
    if (entityType === 'book') await this.lockBookRedirects(tx);
    const db = tx ?? this.prisma;
    await db.slugRedirect.deleteMany({
      where: { entityType, language: { in: deadLanguages }, newSlug: deadSlug },
    });
  }

  /**
   * Уборка после удаления книги или версии (`LEGACY-395`, `LEGACY-488` пачка `T221`, решение арбитра
   * `T221 | LEGACY-488`): общий замок книжных редиректов, затем на каждый слаг — жив ли он
   * (`isBookSlugLive`) и, если нет, снятие строк, ведущих на него, во всех языках.
   *
   * Живость читается **под** замком, а не до него: встречная смена слага соседней версии
   * (`propagateBookSlugChange`) читает держателя под тем же замком, и удаление с ней
   * сериализуются — без замка слага, который в удалении дал бы цикл со строкой версии (ревью `T221`).
   * Звать **последним** в транзакции удаления: после каскада, аудита и `Seo`.
   *
   * `bookId` — удаляется версия, а книга остаётся (`BookVersionService.remove`; решение арбитра
   * `T231 | LEGACY-488`, случай 4): прежде чем снять строки на мёртвый слаг, ищется уже записанная
   * строка «мёртвый → b», где `b` держит эта же книга (версия в любом статусе). Нашлась — строки на мёртвый
   * слаг уходят на `b` (в каждом языке своя такая строка главнее, иначе первая по порядку языков);
   * новых строк с мёртвого слага здесь не пишется. Слаг, который ещё держит другая версия этой книги
   * (черновик), не трогается вовсе — как у `propagateBookSlugChange` (блокер круга 6). Удаление книги (`BookService.remove`) `bookId`
   * не передаёт: преемника у неё нет.
   */
  async cleanupDeadBookSlugs(
    slugs: Iterable<string>,
    tx: Prisma.TransactionClient,
    bookId?: string,
  ): Promise<void> {
    const distinct = [...new Set(slugs)].filter((slug) => !!slug);
    if (distinct.length === 0) return;
    await this.lockBookRedirects(tx);
    for (const slug of distinct) {
      if (await isBookSlugLive(tx, slug)) continue;
      if (bookId) {
        // Слаг ещё держит версия этой книги (черновик или снятая): адрес оживёт с ней, цепочки ждут.
        const isHeld = await this.isBookSlugHeld(slug, tx, bookId, { isBookSlugCounted: false });
        if (isHeld) continue;
        await this.moveChainsToSuccessor(slug, bookId, tx);
      }
      await this.cleanupDeadRedirects('book', getSupportedLanguages(), slug, tx);
    }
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
   * Общий замок записи **книжных** редиректов до конца транзакции (`LEGACY-488`, пачка `T221`,
   * решение арбитра `T221 | LEGACY-488`). Замки слагов (`lockBookSlugs`) закрывают только слаги
   * самой смены, а `updateMany` по цепочкам трогает чужие строки в неопределённом порядке:
   * встречные смены давали 40P01, а живость цели чужой строки читалась мимо замка
   * (`live→z` параллельно оставляло `x→live`).
   *
   * Берётся **последним**: после строки `BookVersion`/`Book`, после `lockBookSlugs` и после всех
   * записей транзакции. Под ним нельзя запирать ничего, кроме строк `SlugRedirect` (ни `FOR UPDATE`
   * и записи в `Book`, `BookVersion`, `Seo`, связи и правовые таблицы — вставка версии, например,
   * берёт `FOR KEY SHARE` на `Book`, — ни замков слагов): иначе порядок замков развернётся и 40P01
   * вернётся (так было с созданием версии против удаления книги, ревью `T221`). Поэтому запись
   * редиректов стоит в конце транзакции у каждого писателя (решение арбитра `T221 | LEGACY-488`):
   * `BookVersionService.create` и `update`, `BookService.update`, создание книги из клиренса
   * (`RightsBookCreationService`); удаления (`BookVersionService.remove`, `BookService.remove`) зовут
   * `cleanupDeadBookSlugs` в самом конце — живость слага читается уже под замком.
   *
   * Без транзакции замок до конца записи не доживёт (на пуле он отпускается сразу после запроса),
   * поэтому книжный писатель без `tx` или с самим `PrismaService` отказывает, а не работает без замка.
   */
  private async lockBookRedirects(tx?: PrismaLike): Promise<void> {
    if (!tx || tx === this.prisma) {
      throw new InternalServerErrorException(
        'Book slug redirects are written only inside a transaction (LEGACY-488)',
      );
    }
    await (tx as Prisma.TransactionClient).$queryRaw`
      SELECT true AS locked
        FROM pg_advisory_xact_lock(${BOOK_REDIRECT_LOCK_NAMESPACE}::int4, 0::int4)`;
  }

  /**
   * Слаг держит версия в любом статусе или `Book.slug`. Шире `isBookSlugLive`: временно
   * снятая с публикации версия не отвечает, но адрес остаётся за ней. С `bookId` — только если
   * держатель эта книга: слаг чужой книги цепочке своей книги не цель (`T221`).
   * `isBookSlugCounted: false` — держит только версия: книжная ветка `record`/`recordBaseSlugChange`
   * не считает держателем `Book.slug` (решение арбитра `T231 | LEGACY-488`, круг 2): адрес,
   * отвечающий только запасным путём, неканонический, цепочка на нём вела бы на дубль страницы.
   */
  private async isBookSlugHeld(
    slug: string,
    tx: Prisma.TransactionClient,
    bookId?: string,
    { isBookSlugCounted = true }: { isBookSlugCounted?: boolean } = {},
  ): Promise<boolean> {
    const version = await tx.bookVersion.findFirst({
      where: { slug, language: { in: getSupportedLanguages() }, ...(bookId ? { bookId } : {}) },
      select: { id: true },
    });
    if (version) return true;
    if (!isBookSlugCounted) return false;

    const book = await tx.book.findFirst({
      where: { slug, ...(bookId ? { id: bookId } : {}) },
      select: { id: true },
    });
    return !!book;
  }

  /**
   * Перевести строки на мёртвый слаг книги на её преемника (версия этой книги в любом статусе) из уже записанных строк
   * «мёртвый → b» (`cleanupDeadBookSlugs`): в каждом языке своя строка главнее, иначе первая
   * по порядку языков. Новых строк не пишет.
   */
  private async moveChainsToSuccessor(
    deadSlug: string,
    bookId: string,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const languages = getSupportedLanguages();
    const successors = await this.ownRowTargets(deadSlug, languages, bookId, tx);
    const fallback = languages.map((language) => successors.get(language)).find((slug) => !!slug);
    if (!fallback) return;

    const languagesByTarget = new Map<string, Language[]>();
    for (const language of languages) {
      const target = successors.get(language) ?? fallback;
      languagesByTarget.set(target, [...(languagesByTarget.get(target) ?? []), language]);
    }
    for (const [target, targetLanguages] of languagesByTarget) {
      await this.moveChains(targetLanguages, deadSlug, target, tx);
    }
  }

  /**
   * Своя строка языка «slug → цель», где цель держит **эта же книга** (`T221`): одно правило
   * для смены слага (`propagateBookSlugChange`) и удаления версии (`moveChainsToSuccessor`).
   * Цель держится и неопубликованной (решение `T201`, круг 3: цепочки ведутся на ту же цель и при
   * черновике; для удаления — решение арбитра `T231 | LEGACY-488`, блокер круга 6).
   * Не больше строки на язык: `@@unique([entityType, language, oldSlug])`.
   */
  private async ownRowTargets(
    slug: string,
    languages: Language[],
    bookId: string,
    tx: Prisma.TransactionClient,
  ): Promise<Map<Language, string>> {
    const rows = await tx.slugRedirect.findMany({
      where: { entityType: 'book', language: { in: languages }, oldSlug: slug },
      select: { language: true, newSlug: true },
    });
    const targets = new Map<Language, string>();
    for (const row of rows) {
      if (!(await this.isBookSlugHeld(row.newSlug, tx, bookId))) continue;
      targets.set(row.language, row.newSlug);
    }
    return targets;
  }

  /** Цепочки языков с `from` на `to`. Строка с самой цели стала бы редиректом на себя — остаётся. */
  private async moveChains(
    languages: Language[],
    from: string,
    to: string,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.slugRedirect.updateMany({
      where: {
        entityType: 'book',
        language: { in: languages },
        newSlug: from,
        oldSlug: { not: to },
      },
      data: { newSlug: to },
    });
  }

  /**
   * Книжная часть `record` (язык смены) и `recordBaseSlugChange` (все языки): снять строки с нового
   * слага, затем в каждом языке — своя строка «старый → новый» и цепочки на новый слаг, если старый
   * не держит другая версия этой книги (решения арбитра `T231 | LEGACY-488`, случаи 5 и 7).
   */
  private async recordBookSlugChange(
    change: { oldSlug: string; newSlug: string; bookId?: string },
    languages: Language[],
    db: PrismaLike,
  ): Promise<void> {
    const { oldSlug, newSlug } = change;
    const ownerId = this.requireBookId(change.bookId);
    // (3) новый слаг снова живой — снять строки с него во всех языках. Общий замок книжных
    // редиректов берёт `releaseBookSlug` первым же запросом.
    await this.releaseBookSlug(newSlug, db);
    const isOldSlugHeld = await this.isBookSlugHeld(
      oldSlug,
      db as Prisma.TransactionClient,
      ownerId,
      {
        isBookSlugCounted: false,
      },
    );
    for (const language of languages) {
      await this.rewriteInLanguage(
        { entityType: 'book', language, oldSlug, newSlug },
        db,
        isOldSlugHeld,
      );
    }
  }

  /** Книжная запись истории без `bookId` не решит, чья версия держит старый слаг (`T231`). */
  private requireBookId(bookId: string | undefined): string {
    if (!bookId) {
      throw new InternalServerErrorException(
        'A book slug change is recorded only with its bookId (LEGACY-488)',
      );
    }
    return bookId;
  }
}
