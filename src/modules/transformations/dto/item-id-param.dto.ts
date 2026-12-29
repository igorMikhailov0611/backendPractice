import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches } from 'class-validator';

/** Not `@IsUUID()`: an id that cannot exist is "not found", like any other unknown id. */
export class ItemIdParamDto {
  @ApiProperty({
    description: '`id` of a history item',
    pattern: '^[A-Za-z0-9_-]{1,128}$',
  })
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,128}$/)
  itemId: string;
}
