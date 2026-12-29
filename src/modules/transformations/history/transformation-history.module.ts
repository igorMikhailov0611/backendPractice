import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { ConfigService } from '@/core/config/config.service';
import { parseCursorKeyRing } from '@/core/config/config.validation';
import { StorageModule } from '@/core/storage/storage.module';

import { TransformationHistoryCursor } from './transformation-history-cursor';
import { TransformationHistoryService } from './transformation-history.service';
import { Transformation } from './transformation.entity';
import { TransformationRecorder } from './transformation-recorder';
import { TransformationsEraser } from './transformations.eraser';

/**
 * The `transformations` table: its one writer, its reader and its eraser. Separate from the conversion module so
 * UsersModule can import the eraser without pulling in controllers, the engine and RBAC. It imports no
 * feature module, so there is no cycle:
 *
 *   UsersModule → TransformationHistoryModule ← TransformationsModule
 */
@Module({
  // StorageModule: the eraser deletes saved files.
  imports: [TypeOrmModule.forFeature([Transformation]), StorageModule],
  providers: [
    TransformationRecorder,
    TransformationsEraser,
    // The same key ring as the user list. Safe to share: each list signs under its own domain, so
    // neither accepts the other's cursors (see CursorPurpose).
    {
      provide: TransformationHistoryCursor,
      useFactory: (config: ConfigService) =>
        new TransformationHistoryCursor(
          parseCursorKeyRing(config.get('USER_LIST_CURSOR_HMAC_KEYS')),
          config.get('USER_LIST_CURSOR_ACTIVE_KEY_ID'),
        ),
      inject: [ConfigService],
    },
    TransformationHistoryService,
  ],
  exports: [
    TransformationRecorder,
    TransformationsEraser,
    TransformationHistoryService,
  ],
})
export class TransformationHistoryModule {}
