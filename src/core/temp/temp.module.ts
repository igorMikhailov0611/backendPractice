import { Module } from '@nestjs/common';

import { TempWorkspaces } from './temp-workspace';

/** Import it where a request needs scratch files, and inject `TempWorkspaces`. */
@Module({
  providers: [TempWorkspaces],
  exports: [TempWorkspaces],
})
export class TempModule {}
