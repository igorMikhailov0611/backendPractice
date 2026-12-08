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
import { GrantDto } from './dto/grant.dto';
import { SaveGrantDto } from './dto/save-grant.dto';
import { GrantsService } from './grants.service';

/**
 * Grant management (rbac doc 1.3.4). Thin: HTTP in, GrantsService does the work.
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
@AdminAudit('grant')
@Controller('admin/rbac/grants')
export class GrantsController {
  constructor(private readonly grants: GrantsService) {}

  @Get()
  @ApiOkResponse({ type: GrantDto, isArray: true })
  list(): Promise<GrantDto[]> {
    return this.grants.list();
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiCreatedResponse({ type: GrantDto })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description:
      'Invalid body, or an action that does not belong to the permission',
  })
  @ApiNotFoundResponse({
    type: ErrorResponseDto,
    description: 'Role or permission not found',
  })
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description: 'The role already has a grant for this permission',
  })
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SaveGrantDto,
  ): Promise<GrantDto> {
    return this.grants.create(user.userId, dto);
  }

  @Put(':grantId')
  @ApiOkResponse({ type: GrantDto })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description:
      'Invalid body, or an action that does not belong to the permission',
  })
  @ApiNotFoundResponse({
    type: ErrorResponseDto,
    description: 'Grant, role or permission not found',
  })
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description: 'Pair already granted, or no user would keep rbac@manage',
  })
  replace(
    @CurrentUser() user: AuthenticatedUser,
    @Param('grantId', ParseUUIDPipe) grantId: string,
    @Body() dto: SaveGrantDto,
  ): Promise<GrantDto> {
    return this.grants.replace(user.userId, grantId, dto);
  }

  @Delete(':grantId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse()
  @ApiBadRequestResponse({ type: ErrorResponseDto })
  @ApiNotFoundResponse({ type: ErrorResponseDto })
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description: 'No user would keep rbac@manage',
  })
  remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('grantId', ParseUUIDPipe) grantId: string,
  ): Promise<void> {
    return this.grants.delete(user.userId, grantId);
  }
}
