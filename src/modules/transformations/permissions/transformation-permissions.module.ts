import { Module } from '@nestjs/common';

import { RbacModule } from '@/modules/rbac/rbac.module';

import { TransformationPermissionSeeder } from './transformation-permission-seeder.service';

/**
 * The one-time seed of the `transformations` permission. Importing RbacModule also fixes the startup
 * order (see the seeder). Its own module so HealthModule can read its state without the converters.
 */
@Module({
  imports: [RbacModule],
  providers: [TransformationPermissionSeeder],
  exports: [TransformationPermissionSeeder],
})
export class TransformationPermissionsModule {}
