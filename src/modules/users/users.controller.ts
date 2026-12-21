import { Controller, Get, HttpStatus, Param } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { isUUID } from 'class-validator';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { ErrorResponseDto } from '@/core/http/error-response.dto';
import { CurrentUser } from '@/modules/auth/decorators/current-user.decorator';
import { ACCESS_TOKEN_COOKIE } from '@/modules/auth/token.constants';
import type { AuthenticatedUser } from '@/modules/auth/types/authenticated-user';
import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';
import { OwnershipService } from '@/modules/rbac/ownership.service';

import { SafeProfileDto, toSafeProfile } from './dto/safe-profile.dto';
import { UserIdParamDto } from './dto/user-id-param.dto';
import { UsersService } from './users.service';

/**
 * Profiles (spec §4, viewing doc 1.3). `GET /users/{userId}`: 200 | 400 | 401 | 403 | 404 | 503.
 * The photo endpoint and the per-user rate limit (429) come in Steps 6–7.
 */
@ApiTags('users')
@ApiCookieAuth(ACCESS_TOKEN_COOKIE)
@ApiUnauthorizedResponse({
  type: ErrorResponseDto,
  description: 'invalid_session',
})
@ApiServiceUnavailableResponse({
  type: ErrorResponseDto,
  description: 'authorization_unavailable',
})
@Controller('users')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly ownership: OwnershipService,
    private readonly config: ConfigService,
  ) {}

  /**
   * The order is the security property (viewing doc 1.3.1, plan "Request order"):
   *   PermissionGuard `users@read` (403 permission_denied)        — global guard
   *   → UserIdParamDto: 1–128 `[A-Za-z0-9_-]` (400 bad_request)    — pipe, runs after every guard
   *   → ownership: someone else's id needs `users@read_any` (403 permission_denied)
   *   → not a UUID → 404 without a query (Postgres would raise 22P02 on the uuid column → 500)
   *   → `findProfileById` (404) → 7-field profile.
   * The 400 may come before ownership: it depends only on the string, never on whether the id exists.
   */
  @Get(':userId')
  @RequirePermission('users', 'read')
  @ApiOkResponse({ type: SafeProfileDto })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description: 'bad_request: userId is not 1–128 characters of [A-Za-z0-9_-]',
  })
  @ApiForbiddenResponse({
    type: ErrorResponseDto,
    description:
      "permission_denied: no users@read, or someone else's id without users@read_any",
  })
  @ApiNotFoundResponse({
    type: ErrorResponseDto,
    description:
      'not_found: no such user (only for callers allowed to read it)',
  })
  async getById(
    @CurrentUser() actor: AuthenticatedUser,
    @Param() { userId }: UserIdParamDto,
  ): Promise<SafeProfileDto> {
    // No lowercasing: the id is compared as sent (doc 1.3.1). `ABC…` is "someone else" for its owner.
    await this.ownership.assertOwnerOrAny({
      actorUserId: actor.userId,
      ownerUserId: userId,
      permission: 'users',
      anyAction: 'read_any',
      op: `${UsersController.name}.getById`,
    });

    // A valid format that can never be a row: same answer as a missing user, and no DB round trip.
    const row = isUUID(userId)
      ? await this.users.findProfileById(userId)
      : null;
    if (!row) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'not_found',
        'User not found',
      );
    }
    return toSafeProfile(row, this.config.get('PUBLIC_API_BASE_URL'));
  }
}
