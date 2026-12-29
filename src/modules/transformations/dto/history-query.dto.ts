import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsOptional,
  IsString,
  Matches,
  ValidateBy,
} from 'class-validator';

import {
  canonicalUtc,
  HISTORY_SOURCE_FORMATS,
  HISTORY_TARGET_FORMATS,
  type HistoryQuery,
} from '../history/transformation-history-query';
import {
  TransformationStatus,
  TransformationType,
} from '../history/transformation.entity';

export const HISTORY_DEFAULT_LIMIT = 20;

const IsUtcTime = () =>
  ValidateBy({
    name: 'isUtcTime',
    validator: {
      validate: (value: unknown) =>
        typeof value === 'string' && canonicalUtc(value) !== null,
      defaultMessage: (args) =>
        `${args?.property} must be a UTC time such as 2026-12-29T10:00:00Z`,
    },
  });

/** Says nothing when a bound is missing or invalid: `IsUtcTime` reports the invalid one. */
const IsAfterFrom = () =>
  ValidateBy({
    name: 'isAfterFrom',
    validator: {
      validate: (value: unknown, args) => {
        const { createdAtFrom } = args?.object as HistoryQueryDto;
        const from =
          typeof createdAtFrom === 'string' && canonicalUtc(createdAtFrom);
        const to = typeof value === 'string' && canonicalUtc(value);
        // Both in the same spelling, so text order is time order.
        return !from || !to || from < to;
      },
      defaultMessage: () => 'createdAtTo must be later than createdAtFrom',
    },
  });

/**
 * Query of the transformation history (history doc 1.3.1). `@IsString` everywhere: a repeated parameter
 * arrives as an array and is refused. Unknown parameters → 400 by the global pipe.
 */
export class HistoryQueryDto {
  @ApiPropertyOptional({
    description:
      'Opaque `nextCursor` of the previous page. The other parameters must equal the first page',
  })
  @IsOptional()
  @IsString()
  cursor?: string;

  @ApiPropertyOptional({
    type: 'integer',
    minimum: 1,
    maximum: 100,
    default: HISTORY_DEFAULT_LIMIT,
  })
  @IsOptional()
  @IsString()
  @Matches(/^(?:[1-9]\d?|100)$/, {
    message: 'limit must be an integer from 1 to 100',
  })
  limit?: string;

  @ApiPropertyOptional({ enum: TransformationType })
  @IsOptional()
  @IsString()
  @IsIn(Object.values(TransformationType))
  type?: string;

  @ApiPropertyOptional({ enum: HISTORY_SOURCE_FORMATS })
  @IsOptional()
  @IsString()
  @IsIn(HISTORY_SOURCE_FORMATS)
  sourceFormat?: string;

  @ApiPropertyOptional({ enum: HISTORY_TARGET_FORMATS })
  @IsOptional()
  @IsString()
  @IsIn(HISTORY_TARGET_FORMATS)
  targetFormat?: string;

  @ApiPropertyOptional({ enum: TransformationStatus })
  @IsOptional()
  @IsString()
  @IsIn(Object.values(TransformationStatus))
  status?: string;

  @ApiPropertyOptional({
    format: 'date-time',
    description: 'UTC, with `Z`. Conversions started at or after this time',
  })
  @IsOptional()
  @IsUtcTime()
  createdAtFrom?: string;

  @ApiPropertyOptional({
    format: 'date-time',
    description:
      'UTC, with `Z`, later than `createdAtFrom`. Conversions started before this time',
  })
  @IsOptional()
  @IsUtcTime()
  @IsAfterFrom()
  createdAtTo?: string;
}

/** A VALIDATED dto → the query. The casts are safe only after the pipe has passed the dto. */
export const toHistoryQuery = (dto: HistoryQueryDto): HistoryQuery => ({
  limit: dto.limit === undefined ? HISTORY_DEFAULT_LIMIT : Number(dto.limit),
  type: (dto.type as TransformationType | undefined) ?? null,
  sourceFormat: dto.sourceFormat ?? null,
  targetFormat: dto.targetFormat ?? null,
  status: (dto.status as TransformationStatus | undefined) ?? null,
  createdAtFrom: dto.createdAtFrom ? canonicalUtc(dto.createdAtFrom) : null,
  createdAtTo: dto.createdAtTo ? canonicalUtc(dto.createdAtTo) : null,
});
