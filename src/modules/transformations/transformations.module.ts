import { Module } from '@nestjs/common';

import { TempModule } from '@/core/temp/temp.module';

import { ConversionRunner } from './engine/conversion-runner';
import { TransformationHistoryModule } from './history/transformation-history.module';
import { TransformationPermissionsModule } from './permissions/transformation-permissions.module';
import { ConvertController } from './text/convert.controller';
import { TEXT_DIRECTIONS } from './text/text-formats';
import { TextUploadRules } from './text/text-upload.rules';
import { TransformationsService } from './transformations.service';
import { TransformerRegistry } from './transformer-registry';

/** File conversion: the endpoints, the shared process and the engine (transformations plan). */
@Module({
  imports: [
    TempModule,
    TransformationHistoryModule,
    TransformationPermissionsModule,
  ],
  controllers: [ConvertController],
  providers: [
    TransformationsService,
    ConversionRunner,
    TextUploadRules,
    {
      provide: TransformerRegistry,
      useFactory: () => new TransformerRegistry(TEXT_DIRECTIONS),
    },
  ],
})
export class TransformationsModule {}
