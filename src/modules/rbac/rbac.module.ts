import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';

import { User } from '@/modules/users/entities/user.entity';

import { GrantsController } from './admin/grants.controller';
import { GrantsService } from './admin/grants.service';
import { PermissionsController } from './admin/permissions.controller';
import { PermissionsService } from './admin/permissions.service';
import { RolesController } from './admin/roles.controller';
import { RolesService } from './admin/roles.service';
import { UserRolesController } from './admin/user-roles.controller';
import { UserRolesService } from './admin/user-roles.service';
import { GrantAction } from './entities/grant-action.entity';
import { Grant } from './entities/grant.entity';
import { PermissionAction } from './entities/permission-action.entity';
import { Permission } from './entities/permission.entity';
import { Role } from './entities/role.entity';
import { UserRole } from './entities/user-role.entity';

import { PermissionGuard } from './guards/permission.guard';
import { RouteDeclarationGuard } from './guards/route-declaration.guard';
import { OwnershipService } from './ownership.service';
import { PolicyLoader } from './policy-loader.service';
import { PolicyWriter } from './policy-writer.service';
import { RbacBootstrapService } from './rbac-bootstrap.service';
import { RbacService } from './rbac.service';
import { RoleAssignment } from './role-assignment.service';
import { RouteDeclarationsService } from './route-declarations.service';

/**
 * Authorization + RBAC (plan A2). Grows step by step: route declarations (Step 2), policy snapshot (Step 3),
 * PermissionGuard (Step 4), bootstrap + initial snapshot load (Step 5), default role on activation (Step 6),
 * policy write infrastructure (Step 7), `/admin/rbac/roles` (Step 8),
 * `/admin/rbac/permissions` (Step 9),
 * `/admin/rbac/grants` (Step 10),
 * `/admin/rbac/users/{userId}/roles` (Step 11), OwnershipService for `*_any` checks (Step 12).
 * The guards are exported, not registered here: AuthModule lists every APP_GUARD in one place
 * so their order is visible (plan A3).
 */
@Module({
  imports: [
    DiscoveryModule,
    TypeOrmModule.forFeature([
      Role,
      Permission,
      PermissionAction,
      Grant,
      GrantAction,
      UserRole,
      // UserRolesService: 404 for an unknown user. The repository, not UsersModule: UsersModule
      // imports RbacModule (ownership check), and Nest modules must not import each other.
      User,
    ]),
  ],
  controllers: [
    RolesController,
    PermissionsController,
    GrantsController,
    UserRolesController,
  ],
  providers: [
    RouteDeclarationsService,
    RouteDeclarationGuard,
    PolicyLoader,
    RbacService,
    PermissionGuard,
    RbacBootstrapService,
    RoleAssignment,
    PolicyWriter,
    RolesService,
    PermissionsService,
    GrantsService,
    UserRolesService,
    OwnershipService,
  ],
  exports: [
    RouteDeclarationsService,
    RouteDeclarationGuard,
    PermissionGuard,
    RbacService,
    RoleAssignment,
    PolicyWriter,
    OwnershipService,
  ],
})
export class RbacModule {}
