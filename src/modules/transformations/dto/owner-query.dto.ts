import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Matches } from 'class-validator';

/** Whose data a history or download request is about. */
export class OwnerQueryDto {
  /** The same format as the `userId` path parameter: a non-UUID gets 403 or 404, not 400. */
  @ApiPropertyOptional({
    description:
      'Whose conversions. Default: your own. Another user needs the `_any` action of the operation',
    pattern: '^[A-Za-z0-9_-]{1,128}$',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,128}$/)
  userId?: string;
}
