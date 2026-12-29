import {
  Controller,
  Get,
  HttpStatus,
  Logger,
  Param,
  Query,
  Res,
  type StreamableFile,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiGoneResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { isUUID } from 'class-validator';
import type { FastifyReply } from 'fastify';

import { ApiException } from '@/core/http/api-exception';
import { ErrorResponseDto } from '@/core/http/error-response.dto';
import { CurrentUser } from '@/modules/auth/decorators/current-user.decorator';
import { ACCESS_TOKEN_COOKIE } from '@/modules/auth/token.constants';
import type { AuthenticatedUser } from '@/modules/auth/types/authenticated-user';
import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';
import { OwnershipService } from '@/modules/rbac/ownership.service';
import { UsersService } from '@/modules/users/users.service';

import { HistoryPageDto } from '../dto/history-page.dto';
import {
  HISTORY_DEFAULT_LIMIT,
  HistoryQueryDto,
} from '../dto/history-query.dto';
import { ItemIdParamDto } from '../dto/item-id-param.dto';
import { OwnerQueryDto } from '../dto/owner-query.dto';
import { TRANSFORMATIONS_PERMISSION } from '../permissions/transformation-permissions';
import { SavedResultReader } from '../saving/saved-result.reader';
import { clientGoneSignal, sendConvertedFile } from '../send-converted-file';
import { TransformationHistoryService } from './transformation-history.service';

const binary = { schema: { type: 'string', format: 'binary' } } as const;

/** Finished conversions, newest first, and their saved results (spec §5, plan D1 and D4). */
@ApiTags('transformations')
@ApiCookieAuth(ACCESS_TOKEN_COOKIE)
@Controller('api/transformations/history')
export class TransformationHistoryController {
  private readonly logger = new Logger(TransformationHistoryController.name);

  constructor(
    private readonly history: TransformationHistoryService,
    private readonly ownership: OwnershipService,
    private readonly users: UsersService,
    private readonly results: SavedResultReader,
  ) {}

  /**
   * The order is the security property (common doc 1.1: `history_any` is "checked before the target
   * lookup"): without it, every other id gives the same 403, whether that user exists or not.
   */
  @Get()
  @RequirePermission(TRANSFORMATIONS_PERMISSION, 'history')
  @ApiOkResponse({ type: HistoryPageDto })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description:
      'bad_request: unknown, repeated or invalid parameter; invalid_cursor: damaged, expired or for other parameters',
  })
  @ApiUnauthorizedResponse({
    type: ErrorResponseDto,
    description: 'invalid_session',
  })
  @ApiForbiddenResponse({
    type: ErrorResponseDto,
    description:
      'permission_denied: no transformations@history, or no transformations@history_any for another user',
  })
  @ApiNotFoundResponse({
    type: ErrorResponseDto,
    description:
      'not_found: no such user (only for callers with transformations@history_any)',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'authorization_unavailable; service_unavailable: database down or the 2 s query timeout',
  })
  async getPage(
    @CurrentUser() actor: AuthenticatedUser,
    @Query() query: HistoryQueryDto,
  ): Promise<HistoryPageDto> {
    const userId = query.userId ?? actor.userId;
    await this.ownership.assertOwnerOrAny({
      actorUserId: actor.userId,
      ownerUserId: userId,
      permission: TRANSFORMATIONS_PERMISSION,
      anyAction: 'history_any',
      op: 'TransformationHistoryController.getPage',
    });
    if (userId !== actor.userId) await this.assertExists(userId);

    return this.history.list(
      actor.userId,
      userId,
      query.limit === undefined ? HISTORY_DEFAULT_LIMIT : Number(query.limit),
      query.cursor,
    );
  }

  /**
   * The same order as above: `download_any` before the lookup. Then another user's item, looked up
   * without `userId`, is a plain 404.
   */
  @Get(':itemId/download')
  @RequirePermission(TRANSFORMATIONS_PERMISSION, 'download')
  @ApiOkResponse({
    description: 'The saved result as `converted.<ext>`',
    content: {
      'text/csv': binary,
      'application/json': binary,
      'application/xml': binary,
      'application/yaml': binary,
      'image/png': binary,
      'image/jpeg': binary,
    },
  })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description: 'bad_request: unknown, repeated or invalid parameter',
  })
  @ApiUnauthorizedResponse({
    type: ErrorResponseDto,
    description: 'invalid_session',
  })
  @ApiForbiddenResponse({
    type: ErrorResponseDto,
    description:
      'permission_denied: no transformations@download, or no transformations@download_any for another user',
  })
  @ApiNotFoundResponse({
    type: ErrorResponseDto,
    description:
      'not_found: this user has no such conversion, or its result was not saved',
  })
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description: 'conflict: the result is still being saved, try again later',
  })
  @ApiGoneResponse({
    type: ErrorResponseDto,
    description: 'gone: the saved result has expired',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'authorization_unavailable; service_unavailable: database or storage unavailable',
  })
  async download(
    @CurrentUser() actor: AuthenticatedUser,
    @Param() { itemId }: ItemIdParamDto,
    @Query() query: OwnerQueryDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StreamableFile> {
    const clientGone = clientGoneSignal(reply);
    const userId = query.userId ?? actor.userId;
    await this.ownership.assertOwnerOrAny({
      actorUserId: actor.userId,
      ownerUserId: userId,
      permission: TRANSFORMATIONS_PERMISSION,
      anyAction: 'download_any',
      op: 'TransformationHistoryController.download',
    });

    const file = await this.results.open(userId, itemId, clientGone);
    this.logger.log(
      `transformation.download actorUserId=${actor.userId} transformationId=${itemId} ` +
        `scope=${userId === actor.userId ? 'own' : 'any'} size=${file.size}`,
    );
    return sendConvertedFile(file, reply);
  }

  private async assertExists(userId: string): Promise<void> {
    // A non-UUID never reaches the `uuid` column: Postgres would fail, and that would be a 500.
    if (isUUID(userId) && (await this.users.findStatusById(userId))) return;
    throw new ApiException(HttpStatus.NOT_FOUND, 'not_found', 'User not found');
  }
}
