import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Role, Roles } from '../../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { EstimateTextReviseDto, StartTextReviseDto } from '../dto/text-revise-request.dto';
import {
  NOTHING_TO_DO_REASONS,
  TextReviseDto,
  TextReviseEstimateDto,
} from '../dto/text-revise-response.dto';
import { TextReviseService } from './text-revise.service';

interface RequestUser {
  userId: string;
}

const TARGET_REFUSALS = `TEXT_REVISE_TARGET_UNKNOWN: a target is not summary brief|full|section with a number or an analysis block of steps 1-4, or a target is repeated in the request; TEXT_REVISE_NOTHING_TO_DO: without a remark there is nothing to revise, reason - ${NOTHING_TO_DO_REASONS} (checked in this order)`;

const TARGET_CONFLICTS =
  'TEXT_REVISE_NO_TEXT: a target has no saved text; TEXT_REVISE_TARGET_BUSY: a target is being revised or waits for a decision in the open revise run of the version; LLM_NO_PRICE; LLM_STAGE_DISABLED';

/**
 * Ход «Revise» (`F10-1`; `features/F10-text-revision/tech.md` §3): оценка, старт и строка хода -
 * `admin` и `content_manager` (README U13). «Accept», «Discard» и «Discard run» - общие ручки
 * `content-drafts/:id/...` (`ContentDraftController`), «Accept» там - только `admin`.
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.Admin, Role.ContentManager)
@Controller('admin/versions/:id/revisions')
export class TextReviseController {
  constructor(private readonly revise: TextReviseService) {}

  // POST с телом, а не GET: замечание в 2000 знаков в query (percent-encoding) упирается в заголовки.
  @Post('estimate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Upper cost estimate of revising the targets: per target (author + reviewer) × 2 and the default limit; the same checks as the start',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: TextReviseEstimateDto })
  @ApiBadRequestResponse({ description: TARGET_REFUSALS })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  @ApiConflictResponse({ description: TARGET_CONFLICTS })
  estimate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EstimateTextReviseDto,
  ): Promise<TextReviseEstimateDto> {
    return this.revise.estimate(id, dto.targets, dto.remark);
  }

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      '«Revise»: edit the saved texts of the targets (summary brief, full, a section; analysis blocks of steps 1-4) so that they carry the keywords not taken yet and follow the remark; each target under its own operation in the background; the result is always a proposal - nothing is written until Accept; the targets are added to the open revise run of the version',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiAcceptedResponse({ type: TextReviseDto })
  @ApiBadRequestResponse({
    description: `${TARGET_REFUSALS}; DRAFT_LIMIT_TOO_LOW: limitUsd is below stageUsd of the estimate (the message names the least sum); the body does not fit`,
  })
  @ApiNotFoundResponse({ description: 'Book version not found' })
  @ApiConflictResponse({
    description: `${TARGET_CONFLICTS}; TEXT_REVISE_ROW_FULL: the open run would hold more than 200 targets; LLM_CEILING_REACHED`,
  })
  @ApiServiceUnavailableResponse({ description: 'LLM_DISABLED: no OpenRouter key' })
  start(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StartTextReviseDto,
    @Req() req: { user: RequestUser },
  ): Promise<TextReviseDto> {
    return this.revise.start(id, dto, req.user.userId);
  }

  @Get(':draftId')
  @ApiOperation({ summary: 'A revise run of the version with its targets, proposals and coverage' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiParam({ name: 'draftId', format: 'uuid' })
  @ApiOkResponse({ type: TextReviseDto })
  @ApiNotFoundResponse({ description: 'Revision run not found (of another version too)' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('draftId', ParseUUIDPipe) draftId: string,
  ): Promise<TextReviseDto> {
    return this.revise.get(id, draftId);
  }
}
