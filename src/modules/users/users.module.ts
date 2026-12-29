import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { ConfigService } from '@/core/config/config.service';
import { parseCursorKeyRing } from '@/core/config/config.validation';
import { JobsModule } from '@/core/jobs/jobs.module';
import { StorageModule } from '@/core/storage/storage.module';
import { AccessModule } from '@/modules/auth/access/access.module';
import { LoginChallenge } from '@/modules/auth/entities/login-challenge.entity';
import { LoginFailure } from '@/modules/auth/entities/login-failure.entity';
import { RegistrationChallenge } from '@/modules/auth/entities/registration-challenge.entity';
import { MailModule } from '@/modules/mail/mail.module';
import { UserRole } from '@/modules/rbac/entities/user-role.entity';
import { RbacModule } from '@/modules/rbac/rbac.module';
import { TransformationHistoryModule } from '@/modules/transformations/history/transformation-history.module';
import { TransformationsEraser } from '@/modules/transformations/history/transformations.eraser';

import { DeletionHasher } from './challenges/deletion-hasher.service';
import { EmailChangeHasher } from './challenges/email-change-hasher.service';
import { DeletionChallengeService } from './deletion/deletion-challenge.service';
import { DeletionFinalizer } from './deletion/deletion-finalizer';
import { DeletionController } from './deletion/deletion.controller';
import { DeletionWorker } from './deletion/deletion.worker';
import { DeletionService } from './deletion/deletion.service';
import { EraserRegistry } from './deletion/eraser-registry';
import { LoginFailuresEraser } from './deletion/login-failures.eraser';
import { ProfilePhotoEraser } from './deletion/profile-photo.eraser';
import {
  USER_DATA_ERASERS,
  type UserDataEraser,
} from './deletion/user-data-eraser';
import { EmailChangeService } from './email-change.service';
import { DeletionChallenge } from './entities/deletion-challenge.entity';
import { DeletionJob } from './entities/deletion-job.entity';
import { EmailChangeChallenge } from './entities/email-change-challenge.entity';
import { StorageCleanupJob } from './entities/storage-cleanup-job.entity';
import { User } from './entities/user.entity';
import { OrphanUploadReconciler } from './jobs/orphan-upload.reconciler';
import { AdminUsersController } from './listing/admin-users.controller';
import { UserListCursor } from './listing/user-list-cursor';
import { UserListService } from './listing/user-list.service';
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
      DeletionChallenge,
      DeletionJob,
      // Deletion acceptance consumes registration challenges and drops `user_roles` in its own
      // transaction. Entities only: no import of AuthModule (cycle) or of RBAC internals.
      RegistrationChallenge,
      UserRole,
      // LoginFailuresEraser deletes the account's failed-login rows (deletion doc 1.6). Entity only.
      LoginFailure,
    ]),
    RbacModule,
    StorageModule,
    // MailModule: the email-change messages. It imports only ConfigModule, so no cycle with AuthModule.
    MailModule,
    // JobsModule: the cleanup worker and the orphan reconciler schedule themselves (JOBS_ENABLED).
    JobsModule,
    // AccessModule: deletion-confirm runs the protected chain inside its handler (receipt route).
    AccessModule,
    // TransformationsEraser: conversion history is user data too. It imports no feature module: no cycle.
    TransformationHistoryModule,
  ],
  controllers: [UsersController, DeletionController, AdminUsersController],
  providers: [
    UsersService,
    UserUpdateService,
    EmailChangeHasher,
    EmailChangeService,
    UserPhotoService,
    StorageCleanupWorker,
    OrphanUploadReconciler,
    DeletionHasher,
    DeletionChallengeService,
    DeletionService,
    DeletionFinalizer,
    DeletionWorker,
    ProfilePhotoEraser,
    LoginFailuresEraser,
    // The ordered eraser list (deletion doc 1.3.5). Nest has no multi-providers, so a factory builds
    // it; a module that stores user data adds its eraser here before it accepts such data.
    {
      provide: USER_DATA_ERASERS,
      useFactory: (...erasers: UserDataEraser[]) => erasers,
      inject: [ProfilePhotoEraser, LoginFailuresEraser, TransformationsEraser],
    },
    EraserRegistry,
    // The cursor signer is pure (listing plan C3); the key ring is read once here. Boot already
    // validated it (config.validation.ts), so parsing cannot throw at this point.
    {
      provide: UserListCursor,
      useFactory: (config: ConfigService) =>
        new UserListCursor(
          parseCursorKeyRing(config.get('USER_LIST_CURSOR_HMAC_KEYS')),
          config.get('USER_LIST_CURSOR_ACTIVE_KEY_ID'),
        ),
      inject: [ConfigService],
    },
    UserListService,
  ],
  // EraserRegistry: readiness (HealthModule) checks that every required eraser is registered.
  exports: [UsersService, EraserRegistry],
})
export class UsersModule {}
