import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { StorageModule } from '@/core/storage/storage.module';
import { RbacModule } from '@/modules/rbac/rbac.module';

import { User } from './entities/user.entity';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

/**
 * Users → RBAC, never the other way round: the controller needs OwnershipService for `*_any`,
 * so RbacModule reads the `users` table through its own repository instead of importing this module.
 */
@Module({
  // StorageModule: the photo endpoint injects StorageAdapter (local disk now, S3 later).
  imports: [TypeOrmModule.forFeature([User]), RbacModule, StorageModule],
  controllers: [UsersController],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}
