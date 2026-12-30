import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Put,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { Role, Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { BookFaqService } from './book-faq.service';
import { FAQ_ITEMS_MAX, SEO_FAQ_RUN_BUILDING } from '../../shared/constants/faq';
import { ExpectedUpdatedAtQueryDto } from '../../shared/dto/expected-updated-at-query.dto';
import { BookFaqItemResponseDto } from './dto/book-faq-item-response.dto';
import { CreateBookFaqItemDto } from './dto/create-book-faq-item.dto';
import { ReorderBookFaqDto } from './dto/reorder-book-faq.dto';
import { UpdateBookFaqItemDto } from './dto/update-book-faq-item.dto';

/**
 * Пары блока «Вопросы о книге» на вкладке «SEO», раздел «Main — FAQ» (`F09-7a`, решение арбитра
 * `F09 | F09-7a` Q4): правят `admin` и `content_manager`. Публичной ручки нет — пары `read`
 * опубликованной версии уходят в обзор книги полем `versions[].editorialFaq`.
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.Admin, Role.ContentManager)
@Controller('admin')
export class BookFaqController {
  constructor(private readonly faq: BookFaqService) {}

  @Get('versions/:bookVersionId/faq')
  @ApiOperation({ summary: 'FAQ items of the version, every status, in display order' })
  @ApiParam({ name: 'bookVersionId', format: 'uuid' })
  @ApiOkResponse({ type: BookFaqItemResponseDto, isArray: true })
  @ApiNotFoundResponse({ description: 'No such version' })
  list(
    @Param('bookVersionId', new ParseUUIDPipe()) bookVersionId: string,
  ): Promise<BookFaqItemResponseDto[]> {
    return this.faq.list(bookVersionId);
  }

  @Post('versions/:bookVersionId/faq')
  @ApiOperation({ summary: 'Add an FAQ item by hand: read at once, at the end of the list' })
  @ApiParam({ name: 'bookVersionId', format: 'uuid' })
  @ApiCreatedResponse({ type: BookFaqItemResponseDto })
  @ApiBadRequestResponse({ description: 'keywordIds outside the main_faq section of the version' })
  @ApiNotFoundResponse({ description: 'No such version' })
  @ApiConflictResponse({ description: `The version already has ${FAQ_ITEMS_MAX} FAQ items` })
  create(
    @Param('bookVersionId', new ParseUUIDPipe()) bookVersionId: string,
    @Body() dto: CreateBookFaqItemDto,
  ): Promise<BookFaqItemResponseDto> {
    return this.faq.create(bookVersionId, dto);
  }

  @Put('versions/:bookVersionId/faq/order')
  @ApiOperation({ summary: 'Reorder the FAQ items of the version: the full set of ids' })
  @ApiParam({ name: 'bookVersionId', format: 'uuid' })
  @ApiOkResponse({ type: BookFaqItemResponseDto, isArray: true })
  @ApiBadRequestResponse({ description: 'ids is not the full set of FAQ items of the version' })
  @ApiNotFoundResponse({ description: 'No such version' })
  reorder(
    @Param('bookVersionId', new ParseUUIDPipe()) bookVersionId: string,
    @Body() dto: ReorderBookFaqDto,
  ): Promise<BookFaqItemResponseDto[]> {
    return this.faq.reorder(bookVersionId, dto);
  }

  @Patch('faq-items/:id')
  @ApiOperation({
    summary:
      'Edit an FAQ item; status and origin stay as they are; 409 RECORD_CHANGED when the item is not what the tab saw (expectedUpdatedAt)',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: BookFaqItemResponseDto })
  @ApiBadRequestResponse({ description: 'keywordIds outside the main_faq section of the version' })
  @ApiNotFoundResponse({ description: 'No such FAQ item' })
  @ApiConflictResponse({
    description: `${SEO_FAQ_RUN_BUILDING}: a «Write FAQ» run of the version will replace this model draft item; RECORD_CHANGED: the item is not what the tab saw (expectedUpdatedAt)`,
  })
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: ExpectedUpdatedAtQueryDto,
    @Body() dto: UpdateBookFaqItemDto,
  ): Promise<BookFaqItemResponseDto> {
    return this.faq.update(id, dto, query);
  }

  @Delete('faq-items/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete an FAQ item; positions of the rest are made dense' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiNoContentResponse({ description: 'Deleted' })
  @ApiNotFoundResponse({ description: 'No such FAQ item' })
  async remove(@Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    await this.faq.remove(id);
  }

  @Post('faq-items/:id/read')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark an FAQ item as read by the editor (idempotent)' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: BookFaqItemResponseDto })
  @ApiNotFoundResponse({ description: 'No such FAQ item' })
  @ApiConflictResponse({
    description: `${SEO_FAQ_RUN_BUILDING}: a «Write FAQ» run of the version will replace this model draft item`,
  })
  markRead(@Param('id', new ParseUUIDPipe()) id: string): Promise<BookFaqItemResponseDto> {
    return this.faq.markRead(id);
  }
}
