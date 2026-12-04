import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { Role, Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { sendPrivateDownload } from '../../common/interceptors/cache-control';
import { AddSeoKeywordDto } from './dto/add-seo-keyword.dto';
import { BulkSeoKeywordsDto } from './dto/bulk-seo-keywords.dto';
import { UpdateSeoKeywordDto } from './dto/update-seo-keyword.dto';
import {
  SeoBulkResponseDto,
  SeoCoreResponseDto,
  SeoKeywordResponseDto,
} from './dto/seo-core-response.dto';
import { SeoCoreService } from './seo-core.service';

/**
 * Вкладка «SEO» версии (F09-1, `tech.md` §3; решения арбитра `F09 | F09-1` п.1, п.14): ядро
 * читают и правят `admin` и `content_manager`, как вкладки Summary, Analysis и World. Ход сборки
 * моделью — пачкой `F09-3`; здесь затравка шаблонами и правила кода. Публичных ручек ядра нет (U3).
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.Admin, Role.ContentManager)
@Controller('admin')
export class SeoCoreController {
  constructor(private readonly seoCore: SeoCoreService) {}

  @Get('versions/:bookVersionId/seo-core/export.csv')
  @ApiOperation({ summary: 'SEO core of the version as CSV (UTF-8 with BOM)' })
  @ApiParam({ name: 'bookVersionId', format: 'uuid' })
  @ApiProduces('text/csv')
  @ApiOkResponse({
    description: 'CSV file: phrase,target,entity,volume,tier,intent,exclude_reason',
  })
  @ApiNotFoundResponse({ description: 'No such version' })
  async exportCsv(
    @Param('bookVersionId', new ParseUUIDPipe()) bookVersionId: string,
    @Res() res: Response,
  ): Promise<void> {
    const { fileName, csv } = await this.seoCore.exportCsv(bookVersionId);
    sendPrivateDownload(res, {
      buffer: Buffer.from(csv, 'utf8'),
      fileName,
      contentType: 'text/csv; charset=utf-8',
    });
  }

  @Get('versions/:bookVersionId/seo-core')
  @ApiOperation({ summary: 'SEO core of the version: every section in product order' })
  @ApiParam({ name: 'bookVersionId', format: 'uuid' })
  @ApiOkResponse({ type: SeoCoreResponseDto })
  @ApiNotFoundResponse({ description: 'No such version' })
  getCore(
    @Param('bookVersionId', new ParseUUIDPipe()) bookVersionId: string,
  ): Promise<SeoCoreResponseDto> {
    return this.seoCore.get(bookVersionId);
  }

  @Post('versions/:bookVersionId/seo-core/keywords')
  @ApiOperation({ summary: 'Add a keyword by hand (locked against rebuilds)' })
  @ApiParam({ name: 'bookVersionId', format: 'uuid' })
  @ApiCreatedResponse({ type: SeoKeywordResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid body or world_entity without entityKey' })
  @ApiNotFoundResponse({ description: 'No such version or world entity' })
  @ApiConflictResponse({
    description:
      'The phrase is already in the core, or the core is full (5000 keywords; checked under the core lock)',
  })
  addKeyword(
    @Param('bookVersionId', new ParseUUIDPipe()) bookVersionId: string,
    @Body() dto: AddSeoKeywordDto,
  ): Promise<SeoKeywordResponseDto> {
    return this.seoCore.add(bookVersionId, dto);
  }

  @Post('versions/:bookVersionId/seo-core/keywords/bulk')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Move or exclude several keywords of the version (locks them)' })
  @ApiParam({ name: 'bookVersionId', format: 'uuid' })
  @ApiOkResponse({ type: SeoBulkResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid body or world_entity without entityKey' })
  @ApiNotFoundResponse({ description: 'No such version, entity, or a keyword of another version' })
  moveKeywords(
    @Param('bookVersionId', new ParseUUIDPipe()) bookVersionId: string,
    @Body() dto: BulkSeoKeywordsDto,
  ): Promise<SeoBulkResponseDto> {
    return this.seoCore.bulk(bookVersionId, dto);
  }

  @Patch('seo-keywords/:keywordId')
  @ApiOperation({ summary: 'Move, exclude or restore one keyword (locks it)' })
  @ApiParam({ name: 'keywordId', format: 'uuid' })
  @ApiOkResponse({ type: SeoKeywordResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid body or world_entity without entityKey' })
  @ApiNotFoundResponse({ description: 'No such keyword or world entity' })
  updateKeyword(
    @Param('keywordId', new ParseUUIDPipe()) keywordId: string,
    @Body() dto: UpdateSeoKeywordDto,
  ): Promise<SeoKeywordResponseDto> {
    return this.seoCore.update(keywordId, dto);
  }
}
