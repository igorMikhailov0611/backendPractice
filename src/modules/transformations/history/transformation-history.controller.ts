import {
  Controller,
  Get,
  Param,
  Query,
  Res,
  type StreamableFile,
} from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';

import { CurrentUser } from '@/modules/auth/decorators/current-user.decorator';
import { ACCESS_TOKEN_COOKIE } from '@/modules/auth/token.constants';
import type { AuthenticatedUser } from '@/modules/auth/types/authenticated-user';
import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';
import {
  TRANSFORMATION_HISTORY_BUCKET,
  UserThrottle,
} from '@/modules/users/guards/user-throttle.guard';

import { HistoryPageDto } from '../dto/history-page.dto';
import { HistoryQueryDto, toHistoryQuery } from '../dto/history-query.dto';
import { ItemIdParamDto } from '../dto/item-id-param.dto';
import { NoQueryDto } from '../dto/no-query.dto';
import { TRANSFORMATIONS_PERMISSION } from '../permissions/transformation-permissions';
import { SavedResultReader } from '../saving/saved-result.reader';
import { clientGoneSignal, sendConvertedFile } from '../send-converted-file';
import { ownAccess } from './history-access';
import {
  ApiHistoryPageResponses,
  ApiSavedResultResponses,
} from './history-responses.decorator';
import { TransformationHistoryService } from './transformation-history.service';

/**
 * The caller's own finished conversions, newest first, and their saved results (history doc 1.3.2,
 * storage doc 1.3.2). The owner always comes from the session: there is no parameter that could name
 * another user, so there is nothing to check and nothing to forget (IDOR). For another user's data see
 * AdminTransformationHistoryController.
 */
@ApiTags('transformations')
@ApiCookieAuth(ACCESS_TOKEN_COOKIE)
@Controller('api/transformations/history')
export class TransformationHistoryController {
  constructor(
    private readonly history: TransformationHistoryService,
    private readonly results: SavedResultReader,
  ) {}

  @Get()
  @RequirePermission(TRANSFORMATIONS_PERMISSION, 'history')
  @UserThrottle(TRANSFORMATION_HISTORY_BUCKET)
  @ApiHistoryPageResponses('history')
  getPage(
    @CurrentUser() { userId }: AuthenticatedUser,
    @Query() query: HistoryQueryDto,
  ): Promise<HistoryPageDto> {
    return this.history.list(
      ownAccess(userId),
      toHistoryQuery(query),
      query.cursor,
    );
  }

  /** Another user's item is looked up under the caller's id, so it is a plain 404 like an unknown one. */
  @Get(':itemId/download')
  @RequirePermission(TRANSFORMATIONS_PERMISSION, 'download')
  @ApiSavedResultResponses('download')
  async download(
    @CurrentUser() { userId }: AuthenticatedUser,
    @Param() { itemId }: ItemIdParamDto,
    @Query() _query: NoQueryDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StreamableFile> {
    const file = await this.results.open(
      ownAccess(userId),
      itemId,
      clientGoneSignal(reply),
    );
    return sendConvertedFile(file, reply);
  }
}
