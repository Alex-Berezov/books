import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  BookVersionCharacterDto,
  BookVersionQuoteDto,
  BookVersionSymbolDto,
} from '../../../shared/dto/book-version-json.dto';
import { FaqItemDto } from '../../../shared/dto/faq-item.dto';
import { Language, WorldEntityType } from '@prisma/client';
import { PublicBookVersionDto } from './book-detail-response.dto';
import {
  BookCategoryWithTranslationsDto,
  BookTagWithTranslationsDto,
  BookVersionContentCountDto,
} from './book-taxonomy-response.dto';

/**
 * Response DTO — Swagger only, no `class-validator` (`STYLE_GUIDE.md` §7).
 *
 * Describes `BookService.getOverview`, served by `GET /:lang/books/:slug/overview`.
 * Its langless twin `GET /books/:slug/overview` was removed on 15.09.2026
 * (`LEGACY-387`) together with the third argument of the method, so there is
 * one route and one caller now.
 */

/** Translator of the book text: the display name only (F01-5). */
export class BookOverviewTranslatorDto {
  @ApiProperty({ type: String, example: 'Constance Garnett' })
  name!: string;
}

/** Public world entity of the version (F08-1): enough for navigation, sitemap and links. */
export class BookOverviewWorldKeyDto {
  @ApiProperty({ type: String, example: 'oblomov' })
  key!: string;

  @ApiProperty({ enum: WorldEntityType, enumName: 'WorldEntityType' })
  type!: WorldEntityType;

  @ApiProperty({ type: String, example: 'Ilya Ilyich Oblomov' })
  name!: string;

  @ApiProperty({ type: Boolean, description: 'false — noindex, out of sitemap and hreflang' })
  isIndexable!: boolean;
}

/**
 * Editorial FAQ pair of a published version (F09-7a): only pairs the editor marked as read, in
 * display order, at most 12; no id, origin or keyword ids.
 */
export class EditorialFaqItemDto {
  @ApiProperty({ type: String, example: 'Who is Stolz?' })
  question!: string;

  @ApiProperty({ type: String, description: 'Plain text, no HTML' })
  answer!: string;

  @ApiProperty({ type: Boolean, description: 'true — show folded with a spoiler mark' })
  isSpoiler!: boolean;
}

/**
 * A published version on the book page: the `PUBLIC_BOOK_VERSION_OVERVIEW_SELECT`
 * whitelist (`src/common/selects/public-book.select.ts`) — the card whitelist plus the
 * editorial fields the page renders — with the content counters and the `coverUrl`
 * compatibility alias the handler adds.
 *
 * ⚠️ The whitelist is what keeps the 29 `rights*` columns out of this response
 * (`LEGACY-090`); a field added here that is not in that constant would document
 * something the handler cannot return.
 */
export class BookOverviewVersionDto extends PublicBookVersionDto {
  @ApiPropertyOptional({ type: Number, nullable: true })
  firstPublishedYear!: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  editionPublishedYear!: number | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  originalLanguage!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  originalTitle!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  copyrightStatus!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  authorPageUrl!: string | null;

  /**
   * LEGACY-006: настоящий `AuthorTranslation.slug` для публичного адреса автора.
   *
   * 🔴 `null`, когда у версии нет `authorId` **или нет перевода на её язык**.
   * Фолбэка на английский нет намеренно: `AuthorService.getPublicBySlug` ищет строго
   * парой «слаг + язык» и при промахе бросает 404, то есть `en`-слаг под `/ru` был бы
   * гарантированно битым адресом. Собирать слаг из `author` нельзя: он бывает
   * транслитерацией («Сунь-цзы» лежит под `sun-czy`). При `null` имя автора
   * показывается текстом, без ссылки.
   */
  @ApiPropertyOptional({ type: String, nullable: true, example: 'sun-czy' })
  authorSlug!: string | null;

  @ApiPropertyOptional({
    type: 'array',
    items: { type: 'string' },
    nullable: true,
    description:
      'Json column. Shape held by `@IsArray()` on `CreateBookVersionDto.alternativeTitles`.',
    example: ['Dorian Gray'],
  })
  alternativeTitles!: string[] | null;

  @ApiPropertyOptional({
    type: [BookVersionCharacterDto],
    nullable: true,
    description:
      'Json column. Shape held by `@ValidateNested({ each: true })` on `CreateBookVersionDto.characters`.',
    example: [{ name: 'Dorian Gray', description: 'Main character' }],
  })
  characters!: BookVersionCharacterDto[] | null;

  @ApiPropertyOptional({
    type: [BookVersionQuoteDto],
    nullable: true,
    description:
      'Json column. Shape held by `@ValidateNested({ each: true })` on `CreateBookVersionDto.quotes`.',
    example: [{ text: 'To live is the rarest thing in the world.', author: 'Oscar Wilde' }],
  })
  quotes!: BookVersionQuoteDto[] | null;

  @ApiPropertyOptional({
    type: [FaqItemDto],
    nullable: true,
    description:
      'Json column. Shape held by `@ValidateNested({ each: true })` on `CreateBookVersionDto.faq`.',
    example: [{ question: 'What is the genre?', answer: 'Gothic fiction' }],
  })
  faq!: FaqItemDto[] | null;

  @ApiPropertyOptional({
    type: 'array',
    items: { type: 'string' },
    nullable: true,
    description:
      'Json column. Shape held by `@IsArray() @IsString({ each: true })` on `CreateBookVersionDto.themes`.',
    example: ['Art', 'Morality'],
  })
  themes!: string[] | null;

  @ApiPropertyOptional({
    type: [BookVersionSymbolDto],
    nullable: true,
    description:
      'Json column. Shape held by `@ValidateNested({ each: true })` on `CreateBookVersionDto.symbols`.',
    example: [{ title: 'Portrait', description: 'Represents the soul' }],
  })
  symbols!: BookVersionSymbolDto[] | null;

  @ApiProperty({ type: BookVersionContentCountDto })
  _count!: BookVersionContentCountDto;

  @ApiProperty({
    type: [BookOverviewWorldKeyDto],
    description:
      'Public world entities of the version (same rule as `_count.worldEntities`), by key',
  })
  worldKeys!: BookOverviewWorldKeyDto[];

  @ApiProperty({ type: String, description: 'Compatibility alias of `coverImageUrl`' })
  coverUrl!: string;

  @ApiProperty({
    type: BookOverviewTranslatorDto,
    isArray: true,
    description:
      'Translators of the book text (role `TRANSLATOR`), at most 10, in display order. Name on the request language (`:lang`), `Person.canonicalName` when that translation is missing; duplicate names are dropped. Empty array when none.',
  })
  translators!: BookOverviewTranslatorDto[];

  @ApiProperty({
    type: [EditorialFaqItemDto],
    description:
      'Editorial FAQ of the version (`FaqItem`, status read), by position, at most 12. Empty array when none. Not the Json `faq` column.',
  })
  editorialFaq!: EditorialFaqItemDto[];
}

/** `Category` with its translations plus the live per-language book count. */
export class BookOverviewCategoryDto extends BookCategoryWithTranslationsDto {
  @ApiProperty({
    description:
      'Published books carrying this category in the rendered language. Floor of `isTaxonomyLinkable` on the client.',
  })
  booksCount!: number;
}

/** `Tag` with its translations plus the live per-language book count. */
export class BookOverviewTagDto extends BookTagWithTranslationsDto {
  @ApiProperty({
    description:
      'Published books carrying this tag in the rendered language. Floor of `isTaxonomyLinkable` on the client.',
  })
  booksCount!: number;
}

/** One SEO bundle entry — `Seo.metaTitle`/`metaDescription` of the resolved version. */
export class BookOverviewSeoEntryDto {
  @ApiPropertyOptional({ type: String, nullable: true })
  metaTitle!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  metaDescription!: string | null;
}

/**
 * The four SEO slots of the book page. Each is a **separate object** even when two
 * slots resolve to the same `Seo` row (`LEGACY-126`).
 */
export class BookOverviewSeoDto {
  @ApiPropertyOptional({ type: BookOverviewSeoEntryDto, nullable: true })
  main!: BookOverviewSeoEntryDto | null;

  @ApiPropertyOptional({ type: BookOverviewSeoEntryDto, nullable: true })
  read!: BookOverviewSeoEntryDto | null;

  @ApiPropertyOptional({ type: BookOverviewSeoEntryDto, nullable: true })
  listen!: BookOverviewSeoEntryDto | null;

  @ApiPropertyOptional({ type: BookOverviewSeoEntryDto, nullable: true })
  summary!: BookOverviewSeoEntryDto | null;
}

/** Resolved version ids per reading mode. */
export class BookOverviewVersionIdsDto {
  @ApiPropertyOptional({ type: String, nullable: true })
  text!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  audio!: string | null;
}

/** Legacy `book` envelope kept for backwards compatibility with the frontend. */
export class BookOverviewBookRefDto {
  @ApiProperty({ type: String })
  id!: string;

  @ApiProperty({ type: String })
  slug!: string;
}

/** Response of `GET /:lang/books/:slug/overview`. */
export class BookOverviewResponseDto {
  @ApiProperty({ type: String, description: 'Canonical `Book.id`' })
  id!: string;

  @ApiProperty({ type: String, description: 'Slug of the resolved version, or the requested one' })
  slug!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      '`Book.slug` of the book. A version without its own slug is addressed by it: canonical URL and JSON-LD `@id` of the book page use `version.slug || bookSlug` (LEGACY-472)',
  })
  bookSlug!: string | null;

  @ApiProperty({ type: String })
  title!: string;

  @ApiProperty({ type: String })
  author!: string;

  /**
   * LEGACY-006: настоящий `AuthorTranslation.slug` для публичного адреса автора.
   *
   * 🔴 `null`, когда у версии нет `authorId` **или нет перевода на её язык**.
   * Фолбэка на английский нет намеренно: `AuthorService.getPublicBySlug` ищет строго
   * парой «слаг + язык» и при промахе бросает 404, то есть `en`-слаг под `/ru` был бы
   * гарантированно битым адресом. Собирать слаг из `author` нельзя: он бывает
   * транслитерацией («Сунь-цзы» лежит под `sun-czy`). При `null` имя автора
   * показывается текстом, без ссылки.
   */
  @ApiPropertyOptional({ type: String, nullable: true, example: 'sun-czy' })
  authorSlug!: string | null;

  @ApiProperty({ type: String, description: 'Description with the boilerplate intro stripped' })
  description!: string;

  @ApiProperty({
    type: String,
    description: '`coverImageUrl` of the resolved version, empty string when none',
  })
  coverUrl!: string;

  @ApiPropertyOptional({ type: Number, description: 'Average rating (0-5)', nullable: true })
  rating!: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  firstPublishedYear!: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  editionPublishedYear!: number | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description: 'First published year, else edition year, else the year of `publishedAt`',
  })
  publicationYear!: number | null;

  @ApiPropertyOptional({
    enum: Language,
    description: 'Language actually rendered. Undefined when no version matched a request.',
  })
  language!: Language | undefined;

  @ApiProperty({ type: BookOverviewCategoryDto, isArray: true })
  categories!: BookOverviewCategoryDto[];

  @ApiProperty({ type: BookOverviewTagDto, isArray: true })
  tags!: BookOverviewTagDto[];

  @ApiPropertyOptional({ type: String, nullable: true })
  primaryCategoryId!: string | null;

  @ApiPropertyOptional({ type: BookCategoryWithTranslationsDto, nullable: true })
  primaryCategory!: BookCategoryWithTranslationsDto | null;

  @ApiProperty({ type: BookOverviewVersionDto, isArray: true })
  versions!: BookOverviewVersionDto[];

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: Date;

  @ApiProperty({ type: BookOverviewBookRefDto })
  book!: BookOverviewBookRefDto;

  @ApiProperty({ enum: Language, isArray: true })
  availableLanguages!: Language[];

  @ApiProperty({ type: Boolean })
  hasText!: boolean;

  @ApiProperty({ type: Boolean })
  hasAudio!: boolean;

  @ApiProperty({ type: Boolean })
  hasSummary!: boolean;

  @ApiProperty({ type: BookOverviewVersionIdsDto })
  versionIds!: BookOverviewVersionIdsDto;

  @ApiProperty({ type: BookOverviewSeoDto })
  seo!: BookOverviewSeoDto;
}
