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
import { RoleDto } from './dto/role.dto';
import { SaveRoleDto } from './dto/save-role.dto';
import { RolesService } from './roles.service';

/**
 * Role management (rbac doc 1.3.2). Thin: HTTP in, RolesService does the work.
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
@AdminAudit('role')
@Controller('admin/rbac/roles')
export class RolesController {
  constructor(private readonly roles: RolesService) {}

  @Get()
  @ApiOkResponse({ type: RoleDto, isArray: true })
  list(): Promise<RoleDto[]> {
    return this.roles.list();
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiCreatedResponse({ type: RoleDto })
  @ApiBadRequestResponse({ type: ErrorResponseDto })
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'Name taken' })
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SaveRoleDto,
  ): Promise<RoleDto> {
    return this.roles.create(user.userId, dto);
  }

  @Put(':roleId')
  @ApiOkResponse({ type: RoleDto })
  @ApiBadRequestResponse({ type: ErrorResponseDto })
  @ApiNotFoundResponse({ type: ErrorResponseDto })
  @ApiConflictResponse({ type: ErrorResponseDto, description: 'Name taken' })
  replace(
    @CurrentUser() user: AuthenticatedUser,
    @Param('roleId', ParseUUIDPipe) roleId: string,
    @Body() dto: SaveRoleDto,
  ): Promise<RoleDto> {
    return this.roles.replace(user.userId, roleId, dto);
  }

  @Delete(':roleId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse()
  @ApiBadRequestResponse({ type: ErrorResponseDto })
  @ApiNotFoundResponse({ type: ErrorResponseDto })
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description: 'The role has grants or assigned users',
  })
  remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('roleId', ParseUUIDPipe) roleId: string,
  ): Promise<void> {
    return this.roles.delete(user.userId, roleId);
  }
}
