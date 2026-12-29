import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { JobsModule } from '@/core/jobs/jobs.module';
import { StorageModule } from '@/core/storage/storage.module';
import { TempModule } from '@/core/temp/temp.module';

import { RbacModule } from '@/modules/rbac/rbac.module';
import { UsersModule } from '@/modules/users/users.module';

import { ConversionRunner } from './engine/conversion-runner';
import { TransformationHistoryController } from './history/transformation-history.controller';
import { TransformationHistoryModule } from './history/transformation-history.module';
import { Transformation } from './history/transformation.entity';
import { TransformationPermissionsModule } from './permissions/transformation-permissions.module';
import { ConvertImagesController } from './images/convert-images.controller';
import { IMAGE_DIRECTIONS } from './images/image-formats';
import { ImageUploadRules } from './images/image-upload.rules';
import { SavedResultReader } from './saving/saved-result.reader';
import { SavedResultRetention } from './saving/saved-result.retention';
import { SavedResultUploader } from './saving/saved-result.uploader';
import { ConvertController } from './text/convert.controller';
import { TEXT_DIRECTIONS } from './text/text-formats';
import { TextUploadRules } from './text/text-upload.rules';
import { TransformationsService } from './transformations.service';
import { TransformerRegistry } from './transformer-registry';

/** File conversion: the endpoints, the shared process and the engine (transformations plan). */
@Module({
  imports: [
    TempModule,
    // Saved results: the upload and retention jobs, their schedule, the download and the rows they use.
    StorageModule,
    JobsModule,
    TypeOrmModule.forFeature([Transformation]),
    TransformationHistoryModule,
    TransformationPermissionsModule,
    // History of another user: the `history_any` check, then "does this user exist?".
    RbacModule,
    UsersModule,
  ],
  controllers: [
    ConvertController,
    ConvertImagesController,
    TransformationHistoryController,
  ],
  providers: [
    TransformationsService,
    ConversionRunner,
    SavedResultUploader,
    SavedResultReader,
    SavedResultRetention,
    TextUploadRules,
    ImageUploadRules,
    {
      provide: TransformerRegistry,
      useFactory: () =>
        new TransformerRegistry([...TEXT_DIRECTIONS, ...IMAGE_DIRECTIONS]),
    },
  ],
})
export class TransformationsModule {}
