import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { StorageModule } from '@/core/storage/storage.module';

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
    TransformationHistoryService,
  ],
  exports: [
    TransformationRecorder,
    TransformationsEraser,
    TransformationHistoryService,
  ],
})
export class TransformationHistoryModule {}
