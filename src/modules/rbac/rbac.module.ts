import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';

import { RouteDeclarationGuard } from './guards/route-declaration.guard';
import { RouteDeclarationsService } from './route-declarations.service';

/**
 * Authorization + RBAC (plan A2). Grows step by step; for now: route declarations.
 * The guards are exported, not registered here: AuthModule lists every APP_GUARD in one place
 * so their order is visible (plan A3).
 */
@Module({
  imports: [DiscoveryModule],
  providers: [RouteDeclarationsService, RouteDeclarationGuard],
  exports: [RouteDeclarationsService, RouteDeclarationGuard],
})
export class RbacModule {}
