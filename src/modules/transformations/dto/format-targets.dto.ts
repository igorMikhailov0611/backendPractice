import { ApiProperty } from '@nestjs/swagger';

import type { FormatTargets } from '../transformer-registry';

/** One line of both `/formats` lists: a source format and everything it converts to. */
export class FormatTargetsDto implements FormatTargets {
  @ApiProperty({ example: 'csv' })
  source!: string;

  @ApiProperty({ type: [String], example: ['json', 'xml', 'yaml'] })
  target!: string[];
}
