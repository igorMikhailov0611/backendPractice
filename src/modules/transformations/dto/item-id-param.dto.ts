import { ApiProperty, IntersectionType } from '@nestjs/swagger';
import { IsString, Matches } from 'class-validator';

import { UserIdParamDto } from '@/modules/users/dto/user-id-param.dto';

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

/** `/admin/users/{userId}/transformations/history/{itemId}/…` */
export class UserItemParamDto extends IntersectionType(
  UserIdParamDto,
  ItemIdParamDto,
) {}
