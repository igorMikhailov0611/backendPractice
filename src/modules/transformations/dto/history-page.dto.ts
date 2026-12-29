import { ApiProperty } from '@nestjs/swagger';

import {
  TransformationStatus,
  TransformationStorageStatus,
  TransformationType,
} from '../history/transformation.entity';

/** One finished conversion (history doc 1.3.4): metadata only, never content, a file name or a storage key. */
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
    description:
      'The saved copy: `pending` = being saved, `available`, `error` = could not be saved, ' +
      '`not_requested` = never saved, or removed after its time',
  })
  storageStatus: TransformationStorageStatus;

  @ApiProperty({
    description:
      'Whether the download works right now: `available` and not past `fileExpiresAt`',
  })
  hasStoredFile: boolean;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When the saved copy goes, UTC; `null` when there is none',
  })
  fileExpiresAt: string | null;

  @ApiProperty({ format: 'date-time', description: 'Start, UTC' })
  createdAt: string;
}

export class HistoryPageDto {
  @ApiProperty({ type: [HistoryItemDto] })
  items: HistoryItemDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Opaque cursor for the next page; `null` = no more. Send it with the same filters and `limit`',
  })
  nextCursor: string | null;
}
