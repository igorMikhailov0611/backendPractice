import { Controller, Get, Query } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

import { ErrorResponseDto } from '@/core/http/error-response.dto';
import { UserListThrottle } from '@/core/throttler/throttler.decorators';
import { CurrentUser } from '@/modules/auth/decorators/current-user.decorator';
import { ACCESS_TOKEN_COOKIE } from '@/modules/auth/token.constants';
import type { AuthenticatedUser } from '@/modules/auth/types/authenticated-user';
import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';

import {
  ListUsersQueryDto,
  toNormalizedListQuery,
} from '../dto/list-users-query.dto';
import { UserListPageDto } from '../dto/user-list-page.dto';
import { USER_LIST_BUCKET, UserThrottle } from '../guards/user-throttle.guard';
import { UserListService } from './user-list.service';

/**
 * `GET /admin/users` (listing doc 1.3.1): 200 | 400 | 401 | 403 | 429 | 503.
 *
 * Order is the security property (doc step 2: "403 before search validation and the query"):
 *   per-IP `user_list` throttler (429)                          — global, before auth: only the IP is known
 *   → access check (401) → PermissionGuard `users@list` (403)   — global guards
 *   → per-actor USER_LIST_BUCKET (429)                          — route guard: after the 403, so a caller
 *                                                                 without the permission spends no budget
 *   → ListUsersQueryDto (400 bad_request)                       — pipe, always after guards
 *   → cursor (400 invalid_cursor) → query, 2 s timeout (503) → safe profiles.
 */
@ApiTags('admin-users')
@ApiCookieAuth(ACCESS_TOKEN_COOKIE)
@Controller('admin/users')
export class AdminUsersController {
  constructor(private readonly list: UserListService) {}

  @Get()
  @RequirePermission('users', 'list')
  @UserListThrottle()
  @UserThrottle(USER_LIST_BUCKET)
  @ApiOkResponse({ type: UserListPageDto })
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
    description: 'permission_denied: no users@list',
  })
  @ApiTooManyRequestsResponse({
    type: ErrorResponseDto,
    description:
      'rate_limit_exceeded: 60 per actor or 120 per IP per minute; see Retry-After',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'authorization_unavailable; service_unavailable: database down or the 2 s query timeout',
  })
  getPage(
    @CurrentUser() actor: AuthenticatedUser,
    @Query() query: ListUsersQueryDto,
  ): Promise<UserListPageDto> {
    return this.list.list(
      actor.userId,
      toNormalizedListQuery(query),
      query.cursor,
    );
  }
}
