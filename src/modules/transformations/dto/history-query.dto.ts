import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Matches } from 'class-validator';

import { OwnerQueryDto } from './owner-query.dto';

export const HISTORY_DEFAULT_LIMIT = 20;

/**
 * Query of `GET /api/transformations/history`. `@IsString` everywhere: a repeated parameter arrives as
 * an array and is refused. Unknown parameters → 400 by the global pipe.
 */
export class HistoryQueryDto extends OwnerQueryDto {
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
}
