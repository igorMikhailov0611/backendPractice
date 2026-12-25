import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { StorageModule } from '@/core/storage/storage.module';
import { LoginChallenge } from '@/modules/auth/entities/login-challenge.entity';
import { RbacModule } from '@/modules/rbac/rbac.module';

import { EmailChangeChallenge } from './entities/email-change-challenge.entity';
import { User } from './entities/user.entity';
import { UserUpdateService } from './user-update.service';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

/**
 * Users → RBAC, never the other way round: the controller needs OwnershipService for `*_any`,
 * so RbacModule reads the `users` table through its own repository instead of importing this module.
 */
@Module({
  // StorageModule: the photo endpoint injects StorageAdapter (local disk now, S3 later).
  imports: [
    // LoginChallenge: blocking a user consumes their pending login challenges (update doc 1.3.1 step 12).
    // Only the entity: no import of AuthModule, which itself imports this module.
    TypeOrmModule.forFeature([User, EmailChangeChallenge, LoginChallenge]),
    RbacModule,
    StorageModule,
  ],
  controllers: [UsersController],
  providers: [UsersService, UserUpdateService],
  exports: [UsersService],
})
export class UsersModule {}
