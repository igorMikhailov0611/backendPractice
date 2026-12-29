import {
  Controller,
  Get,
  HttpStatus,
  Param,
  Query,
  Res,
  type StreamableFile,
} from '@nestjs/common';
import { ApiCookieAuth, ApiNotFoundResponse, ApiTags } from '@nestjs/swagger';
import { isUUID } from 'class-validator';
import type { FastifyReply } from 'fastify';

import { ApiException } from '@/core/http/api-exception';
import { ErrorResponseDto } from '@/core/http/error-response.dto';
import { CurrentUser } from '@/modules/auth/decorators/current-user.decorator';
import { ACCESS_TOKEN_COOKIE } from '@/modules/auth/token.constants';
import type { AuthenticatedUser } from '@/modules/auth/types/authenticated-user';
import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';
import { UserIdParamDto } from '@/modules/users/dto/user-id-param.dto';
import {
  TRANSFORMATION_HISTORY_BUCKET,
  UserThrottle,
} from '@/modules/users/guards/user-throttle.guard';
import { UsersService } from '@/modules/users/users.service';

import { HistoryPageDto } from '../dto/history-page.dto';
import { HistoryQueryDto, toHistoryQuery } from '../dto/history-query.dto';
import { UserItemParamDto } from '../dto/item-id-param.dto';
import { NoQueryDto } from '../dto/no-query.dto';
import { TRANSFORMATIONS_PERMISSION } from '../permissions/transformation-permissions';
import { SavedResultReader } from '../saving/saved-result.reader';
import { clientGoneSignal, sendConvertedFile } from '../send-converted-file';
import { adminAccess } from './history-access';
import {
  ApiHistoryPageResponses,
  ApiSavedResultResponses,
} from './history-responses.decorator';
import { TransformationHistoryService } from './transformation-history.service';

/**
 * Any user's history and saved results (history doc 1.3.3, storage doc 1.3.3).
 *
 * The permission is declared on the route, so the global guard refuses before any code here runs. That
 * order is the security property: without `*_any`, an existing and an unknown user give the same 403.
 * The `*_any` action is needed for the caller's own id too, and it is enough: `history` is not required.
 */
@ApiTags('admin-transformations')
@ApiCookieAuth(ACCESS_TOKEN_COOKIE)
@Controller('admin/users/:userId/transformations/history')
export class AdminTransformationHistoryController {
  constructor(
    private readonly history: TransformationHistoryService,
    private readonly results: SavedResultReader,
    private readonly users: UsersService,
  ) {}

  @Get()
  @RequirePermission(TRANSFORMATIONS_PERMISSION, 'history_any')
  @UserThrottle(TRANSFORMATION_HISTORY_BUCKET)
  @ApiHistoryPageResponses('history_any')
  @ApiNotFoundResponse({
    type: ErrorResponseDto,
    description: 'not_found: no such user',
  })
  async getPage(
    @CurrentUser() actor: AuthenticatedUser,
    @Param() { userId }: UserIdParamDto,
    @Query() query: HistoryQueryDto,
  ): Promise<HistoryPageDto> {
    // Otherwise a mistyped id would look like a user without conversions.
    await this.assertExists(userId);
    return this.history.list(
      adminAccess(actor.userId, userId),
      toHistoryQuery(query),
      query.cursor,
    );
  }

  /** No separate user lookup: an item of a user who does not exist is not found either. */
  @Get(':itemId/download')
  @RequirePermission(TRANSFORMATIONS_PERMISSION, 'download_any')
  @ApiSavedResultResponses('download_any')
  async download(
    @CurrentUser() actor: AuthenticatedUser,
    @Param() { userId, itemId }: UserItemParamDto,
    @Query() _query: NoQueryDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StreamableFile> {
    const file = await this.results.open(
      adminAccess(actor.userId, userId),
      itemId,
      clientGoneSignal(reply),
    );
    return sendConvertedFile(file, reply);
  }

  private async assertExists(userId: string): Promise<void> {
    // A non-UUID never reaches the `uuid` column: Postgres would fail, and that would be a 500.
    if (isUUID(userId) && (await this.users.findStatusById(userId))) return;
    throw new ApiException(HttpStatus.NOT_FOUND, 'not_found', 'User not found');
  }
}
