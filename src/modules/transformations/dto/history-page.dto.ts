import { ApiProperty } from '@nestjs/swagger';

import {
  TransformationStatus,
  TransformationStorageStatus,
  TransformationType,
} from '../history/transformation.entity';

/** One finished conversion (common doc 1.3.3): metadata only, never content or a file name. */
export class HistoryItemDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({
    enum: TransformationType,
    description: '`file` = text formats, `image` = images',
  })
  type: TransformationType;

  @ApiProperty({ example: 'csv' })
  sourceFormat: string;

  @ApiProperty({ example: 'json' })
  targetFormat: string;

  @ApiProperty({ enum: TransformationStatus })
  status: TransformationStatus;

  @ApiProperty({ type: 'integer', description: 'Bytes' })
  inputSize: number;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: 'Bytes; `null` when the conversion failed',
  })
  outputSize: number | null;

  @ApiProperty({ type: 'integer' })
  durationMs: number;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'Why it failed, e.g. `invalid_syntax`; `null` on success',
  })
  errorCode: string | null;

  @ApiProperty({
    enum: TransformationStorageStatus,
    nullable: true,
    description:
      'The saved copy: `pending` = being saved, `stored`, `failed` = could not be saved, `expired` = ' +
      'removed after its time; `null` = `save` was not requested',
  })
  storageStatus: TransformationStorageStatus | null;

  @ApiProperty({ format: 'date-time', description: 'Start, UTC' })
  createdAt: string;

  @ApiProperty({ format: 'date-time', description: 'End, UTC' })
  completedAt: string;
}

export class HistoryPageDto {
  @ApiProperty({ type: [HistoryItemDto] })
  items: HistoryItemDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Opaque cursor for the next page; `null` = no more. Valid 15 minutes from the first page',
  })
  nextCursor: string | null;
}
