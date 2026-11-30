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
import { SeoBulkResponseDto, SeoCoreResponseDto, SeoKeywordDto } from './dto/seo-core-response.dto';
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

  @Get('versions/:id/seo-core/export.csv')
  @ApiOperation({ summary: 'SEO core of the version as CSV (UTF-8 with BOM)' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiProduces('text/csv')
  @ApiOkResponse({
    description: 'CSV file: phrase,target,entity,volume,tier,intent,exclude_reason',
  })
  @ApiNotFoundResponse({ description: 'No such version' })
  async exportCsv(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Res() res: Response,
  ): Promise<void> {
    const { fileName, csv } = await this.seoCore.exportCsv(id);
    sendPrivateDownload(res, {
      buffer: Buffer.from(csv, 'utf8'),
      fileName,
      contentType: 'text/csv; charset=utf-8',
    });
  }

  @Get('versions/:id/seo-core')
  @ApiOperation({ summary: 'SEO core of the version: every section in product order' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: SeoCoreResponseDto })
  @ApiNotFoundResponse({ description: 'No such version' })
  get(@Param('id', new ParseUUIDPipe()) id: string): Promise<SeoCoreResponseDto> {
    return this.seoCore.get(id);
  }

  @Post('versions/:id/seo-core/seed')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Seed the SEO core from templates and place every unlocked keyword by code rules (no model, free)',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: SeoCoreResponseDto })
  @ApiNotFoundResponse({ description: 'No such version' })
  seed(@Param('id', new ParseUUIDPipe()) id: string): Promise<SeoCoreResponseDto> {
    return this.seoCore.seed(id);
  }

  @Post('versions/:id/seo-core/keywords')
  @ApiOperation({ summary: 'Add a keyword by hand (locked against rebuilds)' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiCreatedResponse({ type: SeoKeywordDto })
  @ApiBadRequestResponse({ description: 'Invalid body or world_entity without entityKey' })
  @ApiNotFoundResponse({ description: 'No such version or world entity' })
  @ApiConflictResponse({ description: 'The phrase is already in the core' })
  add(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AddSeoKeywordDto,
  ): Promise<SeoKeywordDto> {
    return this.seoCore.add(id, dto);
  }

  @Post('versions/:id/seo-core/keywords/bulk')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Move or exclude several keywords of the version (locks them)' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: SeoBulkResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid body or world_entity without entityKey' })
  @ApiNotFoundResponse({ description: 'No such version, entity, or a keyword of another version' })
  bulk(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: BulkSeoKeywordsDto,
  ): Promise<SeoBulkResponseDto> {
    return this.seoCore.bulk(id, dto);
  }

  @Patch('seo-keywords/:id')
  @ApiOperation({ summary: 'Move, exclude or restore one keyword (locks it)' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: SeoKeywordDto })
  @ApiBadRequestResponse({ description: 'Invalid body or world_entity without entityKey' })
  @ApiNotFoundResponse({ description: 'No such keyword or world entity' })
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateSeoKeywordDto,
  ): Promise<SeoKeywordDto> {
    return this.seoCore.update(id, dto);
  }
}
