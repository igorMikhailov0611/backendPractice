import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Transformation } from './transformation.entity';
import { TransformationRecorder } from './transformation-recorder';
import { TransformationsEraser } from './transformations.eraser';

/**
 * The `transformations` table: its one writer and its eraser. Separate from the conversion module so
 * UsersModule can import the eraser without pulling in controllers, the engine and RBAC. It imports no
 * feature module, so there is no cycle:
 *
 *   UsersModule → TransformationHistoryModule ← TransformationsModule (step B1)
 */
@Module({
  imports: [TypeOrmModule.forFeature([Transformation])],
  providers: [TransformationRecorder, TransformationsEraser],
  exports: [TransformationRecorder, TransformationsEraser],
})
export class TransformationHistoryModule {}
