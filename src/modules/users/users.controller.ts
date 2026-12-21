import { Controller, Get, HttpStatus, Param } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiParam,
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
import { UsersService } from './users.service';

/**
 * Profiles (spec §4). For now only `GET /users/{userId}`; PATCH, DELETE and avatars come with the
 * Users feature. Plan B "GET /users/{id}": 200 | 400 | 401 | 403 | 404 | 503.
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
   * The order is the security property (authorization doc 1.3.4, rbac doc 1.4):
   *   PermissionGuard `users@read` (403 permission_denied)
   *   → ownership: someone else's id needs `users@read_any` (403 ownership_denied)
   *   → id format (400) → lookup (404) → 7-field profile.
   * No ParseUUIDPipe: pipes run BEFORE the handler, so its 400 would answer ahead of the ownership
   * check and tell a caller without `read_any` something about ids they may not look at.
   */
  @Get(':userId')
  @RequirePermission('users', 'read')
  @ApiParam({ name: 'userId', format: 'uuid' })
  @ApiOkResponse({ type: SafeProfileDto })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description: 'userId is not a UUID (only for callers with users@read_any)',
  })
  @ApiForbiddenResponse({
    type: ErrorResponseDto,
    description:
      'permission_denied (no users@read) or ownership_denied (someone else, no users@read_any)',
  })
  @ApiNotFoundResponse({
    type: ErrorResponseDto,
    description: 'User not found (only for callers allowed to read it)',
  })
  async getById(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('userId') rawUserId: string,
  ): Promise<SafeProfileDto> {
    // The JWT's `sub` is a lowercase uuid; compare like with like, or a user asking for their own
    // id in upper case would be treated as "someone else".
    const userId = rawUserId.toLowerCase();

    await this.ownership.assertOwnerOrAny({
      actorUserId: actor.userId,
      ownerUserId: userId,
      permission: 'users',
      anyAction: 'read_any',
      op: `${UsersController.name}.getById`,
    });

    if (!isUUID(userId)) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'bad_request',
        'userId must be a UUID',
      );
    }

    const user = await this.users.findById(userId);
    if (!user) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'not_found',
        'User not found',
      );
    }
    return toSafeProfile(user, this.config.get('PUBLIC_API_BASE_URL'));
  }
}
