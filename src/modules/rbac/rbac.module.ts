import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';

import { PermissionGuard } from './guards/permission.guard';
import { RouteDeclarationGuard } from './guards/route-declaration.guard';
import { PolicyLoader } from './policy-loader.service';
import { PolicyWriter } from './policy-writer.service';
import { RbacBootstrapService } from './rbac-bootstrap.service';
import { RbacService } from './rbac.service';
import { RoleAssignment } from './role-assignment.service';
import { RouteDeclarationsService } from './route-declarations.service';

/**
 * Authorization + RBAC (plan A2). Grows step by step: route declarations (Step 2), policy snapshot (Step 3),
 * PermissionGuard (Step 4), bootstrap + initial snapshot load (Step 5), default role on activation (Step 6),
 * policy write infrastructure (Step 7).
 * The guards are exported, not registered here: AuthModule lists every APP_GUARD in one place
 * so their order is visible (plan A3).
 */
@Module({
  imports: [DiscoveryModule],
  providers: [
    RouteDeclarationsService,
    RouteDeclarationGuard,
    PolicyLoader,
    RbacService,
    PermissionGuard,
    RbacBootstrapService,
    RoleAssignment,
    PolicyWriter,
  ],
  exports: [
    RouteDeclarationsService,
    RouteDeclarationGuard,
    PermissionGuard,
    RbacService,
    RoleAssignment,
    PolicyWriter,
  ],
})
export class RbacModule {}
