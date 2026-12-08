import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

import { ErrorResponseDto } from '@/core/http/error-response.dto';
import { CurrentUser } from '@/modules/auth/decorators/current-user.decorator';
import { ACCESS_TOKEN_COOKIE } from '@/modules/auth/token.constants';
import type { AuthenticatedUser } from '@/modules/auth/types/authenticated-user';

import { RequirePermission } from '../decorators/require-permission.decorator';
import { AdminAudit } from './admin-audit.interceptor';
import { ReplaceUserRolesDto } from './dto/replace-user-roles.dto';
import { UserRolesDto } from './dto/user-roles.dto';
import { UserRolesService } from './user-roles.service';

/**
 * A user's role assignment (rbac doc 1.3.5). Thin: HTTP in, UserRolesService does the work.
 *
 * `@RequirePermission` on the CLASS: GET needs `rbac@manage` too (plan "Gaps"). Guards run before
 * pipes, so a non-admin gets 403 before ParseUUIDPipe (400) or the service (404) can reveal
 * whether the user id exists (rbac doc 1.4).
 */
@ApiTags('admin/rbac')
@ApiCookieAuth(ACCESS_TOKEN_COOKIE)
@ApiUnauthorizedResponse({
  type: ErrorResponseDto,
  description: 'invalid_session',
})
@ApiForbiddenResponse({
  type: ErrorResponseDto,
  description: 'permission_denied (no rbac@manage) or csrf_rejected',
})
@ApiServiceUnavailableResponse({
  type: ErrorResponseDto,
  description: 'authorization_unavailable',
})
@ApiBadRequestResponse({ type: ErrorResponseDto })
@RequirePermission('rbac', 'manage')
@AdminAudit('user_roles')
@Controller('admin/rbac/users/:userId/roles')
export class UserRolesController {
  constructor(private readonly userRoles: UserRolesService) {}

  @Get()
  @ApiOkResponse({ type: UserRolesDto })
  @ApiNotFoundResponse({
    type: ErrorResponseDto,
    description: 'User not found',
  })
  get(@Param('userId', ParseUUIDPipe) userId: string): Promise<UserRolesDto> {
    return this.userRoles.get(userId);
  }

  @Put()
  @ApiOkResponse({ type: UserRolesDto })
  @ApiNotFoundResponse({
    type: ErrorResponseDto,
    description: 'User or role not found',
  })
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description: 'No user would keep rbac@manage',
  })
  replace(
    @CurrentUser() user: AuthenticatedUser,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: ReplaceUserRolesDto,
  ): Promise<UserRolesDto> {
    return this.userRoles.replace(user.userId, userId, dto);
  }
}
