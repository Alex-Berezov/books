import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
  IsInt,
  Min,
  Max,
  IsArray,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  IsAbsoluteHttpUrl,
  IsAbsoluteHttpUrlOrRootPath,
} from '../../../shared/validators/absolute-http-url.decorator';
import { Language as PrismaLanguage, BookType as PrismaBookType } from '@prisma/client';
import {
  BookVersionCharacterDto,
  BookVersionQuoteDto,
  BookVersionSymbolDto,
} from '../../../shared/dto/book-version-json.dto';
import { FaqItemDto } from '../../../shared/dto/faq-item.dto';
import {
  SHORT_TEXT_MAX_LENGTH,
  VERSION_AUTHOR_EMPTY_MESSAGE,
  VERSION_AUTHOR_MAX_LENGTH,
  VERSION_TITLE_MIN_LENGTH,
  VERSION_TITLE_TOO_SHORT_MESSAGE,
} from '../../../shared/constants/validation';
import { RICH_HTML_MAX_LENGTH, RichHtml } from '../../../shared/validators/rich-html.decorator';
import { Trim } from '../../../shared/validators/trim.decorator';
import {
  SLUG_MAX_LENGTH,
  SLUG_MAX_LENGTH_MESSAGE,
  SLUG_PATTERN,
  SLUG_REGEX,
  SLUG_REGEX_README,
} from '../../../shared/validators/slug';

export class CreateBookVersionDto {
  @ApiProperty({
    enum: Object.values(PrismaLanguage),
    description: 'Язык версии книги',
    example: 'en',
  })
  @IsIn(Object.values(PrismaLanguage))
  language!: PrismaLanguage;

  @ApiPropertyOptional({
    description: `Слаг версии книги. ${SLUG_REGEX_README}`,
    example: 'harry-potter',
    pattern: SLUG_PATTERN,
    maxLength: SLUG_MAX_LENGTH,
  })
  @IsOptional()
  @IsString()
  // `LEGACY-437`: формат держался только формой админки и `check-slug`; длина — как у `check-slug`.
  @Matches(SLUG_REGEX, { message: SLUG_REGEX_README })
  @MaxLength(SLUG_MAX_LENGTH, { message: SLUG_MAX_LENGTH_MESSAGE })
  slug?: string;

  @ApiProperty({ description: 'Заголовок', example: "Harry Potter and the Philosopher's Stone" })
  // `T220`: края обрезаются до проверки — название из пробелов не проходит `@MinLength`.
  @Trim()
  @IsString()
  @MinLength(VERSION_TITLE_MIN_LENGTH, { message: VERSION_TITLE_TOO_SHORT_MESSAGE })
  title!: string;

  @ApiProperty({ description: 'Автор', example: 'J.K. Rowling' })
  // `T220`: пустой автор давал версию без привязки к автору — 400.
  @Trim()
  @IsString()
  @MinLength(1, { message: VERSION_AUTHOR_EMPTY_MESSAGE })
  @MaxLength(VERSION_AUTHOR_MAX_LENGTH, {
    message: `Author must be at most ${VERSION_AUTHOR_MAX_LENGTH} characters long`,
  })
  author!: string;

  /**
   * Описание и обложка — контентная работа, и делается она порциями. Требовать их при создании
   * означало запрещать сохранить черновик, пока редактор не сочинил текст и не подобрал картинку;
   * тем же соображением они уже сняты с канала создания книги из клиренса
   * (`CreateBookFromClearanceVersionDto`).
   *
   * Компенсация одна на оба канала: пустое описание или обложка закрывают публикацию блокером
   * гейта `VERSION_CONTENT_INCOMPLETE`. Версия заводится черновиком, наружу пустая оболочка
   * не уйдёт.
   */
  @ApiPropertyOptional({ description: 'Описание', example: 'First book of the series' })
  // `null` в колонку `NOT NULL` не ложится, поэтому его отбивает валидатор, а не Prisma:
  // `@IsOptional()` пропустил бы его молча и превратил бы отказ в 500.
  @ValidateIf((_o, value) => value !== undefined)
  @IsString()
  @RichHtml(RICH_HTML_MAX_LENGTH.text)
  description?: string;

  @ApiPropertyOptional({
    description: 'URL обложки',
    example: 'https://cdn.example.com/covers/hp1.jpg',
  })
  // Ложное условие отключает **все** валидаторы поля разом, поэтому пропускаются ровно два
  // случая: поля нет и поле пустое. Всё остальное — `null`, число, массив, объект — обязано
  // дойти до `@IsString()` и `@IsAbsoluteHttpUrl()` и получить 400, а не проскочить проверку
  // и упасть на записи в базу пятисоткой.
  @ValidateIf((_o, value) => value !== undefined && value !== '')
  @IsString()
  @IsAbsoluteHttpUrl()
  coverImageUrl?: string;

  @ApiProperty({
    enum: Object.values(PrismaBookType),
    description: 'Тип контента',
    example: 'text',
  })
  @IsIn(Object.values(PrismaBookType))
  type!: PrismaBookType;

  @ApiProperty({ description: 'Бесплатная ли версия', example: true })
  @IsBoolean()
  isFree!: boolean;

  @ApiPropertyOptional({ description: 'Реферальная ссылка', example: 'https://amazon.com/ref123' })
  @IsOptional()
  @IsAbsoluteHttpUrl()
  referralUrl?: string;

  @ApiPropertyOptional({
    description: 'ID основной категории книги для хлебных крошек',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  @IsOptional()
  @IsUUID()
  primaryCategoryId?: string | null;

  @ApiPropertyOptional({ description: 'Год первой публикации книги', example: 1890 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2100)
  firstPublishedYear?: number | null;

  @ApiPropertyOptional({ description: 'Год публикации данного издания', example: 1891 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2100)
  editionPublishedYear?: number | null;

  @ApiPropertyOptional({
    description: 'Опциональные SEO metaTitle',
    example: 'Harry Potter — Summary',
  })
  @IsOptional()
  @IsString()
  seoMetaTitle?: string;

  @ApiPropertyOptional({
    description: 'Опциональные SEO metaDescription',
    example: 'Overview, themes and details about the book',
  })
  @IsOptional()
  @IsString()
  seoMetaDescription?: string;

  @ApiPropertyOptional({ description: 'Оригинальный язык книги', example: 'en' })
  @IsOptional()
  @IsString()
  originalLanguage?: string | null;

  @ApiPropertyOptional({ description: 'Статус авторских прав', example: 'public_domain' })
  @IsOptional()
  @IsString()
  copyrightStatus?: string | null;

  @ApiPropertyOptional({
    description: 'Оригинальное название книги',
    example: 'The Picture of Dorian Gray',
  })
  @IsOptional()
  @IsString()
  originalTitle?: string | null;

  @ApiPropertyOptional({
    description: 'Альтернативные названия книги',
    example: ['Dorian Gray'],
  })
  @IsOptional()
  @IsArray()
  alternativeTitles?: string[];

  @ApiPropertyOptional({
    description: 'Краткое описание книги',
    example: 'A classic story of youth...',
  })
  @IsOptional()
  @IsString()
  @MaxLength(SHORT_TEXT_MAX_LENGTH)
  shortDescription?: string | null;

  @ApiPropertyOptional({
    description: 'Краткое содержание книги',
    example: 'The story follows Dorian...',
  })
  @IsOptional()
  @IsString()
  summaryShort?: string | null;

  @ApiPropertyOptional({
    type: [BookVersionSymbolDto],
    description: 'Символы в книге',
    example: [{ title: 'Portrait', description: 'Represents the soul' }],
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BookVersionSymbolDto)
  symbols?: BookVersionSymbolDto[];

  @ApiPropertyOptional({
    description: 'Альт-текст обложки',
    example: 'Vintage cover art',
  })
  @IsOptional()
  @IsString()
  coverAlt?: string | null;

  @ApiPropertyOptional({
    description:
      "Ссылка на страницу автора: абсолютный http(s) или путь от корня (`/ru/author/oscar-wilde`); `''` и `null` — «не задано»",
    example: 'https://example.com/author/oscar-wilde',
  })
  // `''` и `null` — «не задано», как было при `@IsString()` (решение арбитра 03.10.2026, `T94`).
  @ValidateIf((_o, value) => value !== undefined && value !== null && value !== '')
  @IsAbsoluteHttpUrlOrRootPath()
  authorPageUrl?: string | null;

  @ApiPropertyOptional({
    description: 'Идентификатор автора (UUID)',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @IsOptional()
  @IsString()
  authorId?: string | null;

  @ApiPropertyOptional({
    type: [BookVersionCharacterDto],
    description: 'Персонажи книги',
    example: [{ name: 'Dorian Gray', description: 'Main character' }],
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BookVersionCharacterDto)
  characters?: BookVersionCharacterDto[];

  @ApiPropertyOptional({
    type: [BookVersionQuoteDto],
    description: 'Цитаты из книги',
    example: [{ text: 'To live is the rarest thing in the world.', author: 'Oscar Wilde' }],
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BookVersionQuoteDto)
  quotes?: BookVersionQuoteDto[];

  @ApiPropertyOptional({
    type: [FaqItemDto],
    description: 'FAQ по книге',
    example: [{ question: 'What is the genre?', answer: 'Gothic fiction' }],
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FaqItemDto)
  faq?: FaqItemDto[];

  @ApiPropertyOptional({ description: 'Темы книги', example: ['Art', 'Morality'] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  themes?: string[];
}
