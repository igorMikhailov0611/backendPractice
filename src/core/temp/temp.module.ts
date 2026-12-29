import { Module } from '@nestjs/common';

import { KeptFiles } from './kept-files';
import { TempWorkspaces } from './temp-workspace';

/** `TempWorkspaces`: scratch files of one request. `KeptFiles`: files that wait for a background job. */
@Module({
  providers: [TempWorkspaces, KeptFiles],
  exports: [TempWorkspaces, KeptFiles],
})
export class TempModule {}
