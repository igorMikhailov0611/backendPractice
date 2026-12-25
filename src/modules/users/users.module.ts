import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { JobsModule } from '@/core/jobs/jobs.module';
import { StorageModule } from '@/core/storage/storage.module';
import { LoginChallenge } from '@/modules/auth/entities/login-challenge.entity';
import { MailModule } from '@/modules/mail/mail.module';
import { RbacModule } from '@/modules/rbac/rbac.module';

import { EmailChangeHasher } from './challenges/email-change-hasher.service';
import { EmailChangeService } from './email-change.service';
import { EmailChangeChallenge } from './entities/email-change-challenge.entity';
import { StorageCleanupJob } from './entities/storage-cleanup-job.entity';
import { User } from './entities/user.entity';
import { OrphanUploadReconciler } from './jobs/orphan-upload.reconciler';
import { StorageCleanupWorker } from './jobs/storage-cleanup.worker';
import { UserPhotoService } from './user-photo.service';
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
    TypeOrmModule.forFeature([
      User,
      EmailChangeChallenge,
      LoginChallenge,
      StorageCleanupJob,
    ]),
    RbacModule,
    StorageModule,
    // MailModule: the email-change messages. It imports only ConfigModule, so no cycle with AuthModule.
    MailModule,
    // JobsModule: the cleanup worker and the orphan reconciler schedule themselves (JOBS_ENABLED).
    JobsModule,
  ],
  controllers: [UsersController],
  providers: [
    UsersService,
    UserUpdateService,
    EmailChangeHasher,
    EmailChangeService,
    UserPhotoService,
    StorageCleanupWorker,
    OrphanUploadReconciler,
  ],
  exports: [UsersService],
})
export class UsersModule {}
