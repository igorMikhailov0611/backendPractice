import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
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
import { PermissionDto } from './dto/permission.dto';
import { SavePermissionDto } from './dto/save-permission.dto';
import { PermissionsService } from './permissions.service';

/**
 * Permission management (rbac doc 1.3.3). Thin: HTTP in, PermissionsService does the work.
 *
 * `@RequirePermission` on the CLASS covers every route, reads included (plan "Gaps": GET needs
 * `rbac@manage` too). Guards run before pipes, so a non-admin gets 403 before ParseUUIDPipe (400)
 * or the service (404) can say anything about the id (rbac doc 1.4).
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
@RequirePermission('rbac', 'manage')
@AdminAudit('permission')
@Controller('admin/rbac/permissions')
export class PermissionsController {
  constructor(private readonly permissions: PermissionsService) {}

  @Get()
  @ApiOkResponse({ type: PermissionDto, isArray: true })
  list(): Promise<PermissionDto[]> {
    return this.permissions.list();
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiCreatedResponse({ type: PermissionDto })
  @ApiBadRequestResponse({ type: ErrorResponseDto })
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'Name taken' })
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SavePermissionDto,
  ): Promise<PermissionDto> {
    return this.permissions.create(user.userId, dto);
  }

  @Put(':permissionId')
  @ApiOkResponse({ type: PermissionDto })
  @ApiBadRequestResponse({ type: ErrorResponseDto })
  @ApiNotFoundResponse({ type: ErrorResponseDto })
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description:
      'Name taken; a removed action is used by an explicit grant; or no user would keep rbac@manage',
  })
  replace(
    @CurrentUser() user: AuthenticatedUser,
    @Param('permissionId', ParseUUIDPipe) permissionId: string,
    @Body() dto: SavePermissionDto,
  ): Promise<PermissionDto> {
    return this.permissions.replace(user.userId, permissionId, dto);
  }

  @Delete(':permissionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse()
  @ApiBadRequestResponse({ type: ErrorResponseDto })
  @ApiNotFoundResponse({ type: ErrorResponseDto })
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description: 'A role has a grant on this permission',
  })
  remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('permissionId', ParseUUIDPipe) permissionId: string,
  ): Promise<void> {
    return this.permissions.delete(user.userId, permissionId);
  }
}
