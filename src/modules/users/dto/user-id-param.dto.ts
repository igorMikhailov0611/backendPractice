import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches, MaxLength, MinLength } from 'class-validator';

/**
 * Path params of `GET /users/{userId}` and `GET /users/{userId}/photo` (viewing doc 1.3.1):
 * 1–128 ASCII characters `[A-Za-z0-9_-]`, else 400 `bad_request` (via the global ValidationPipe).
 *
 * Deliberately NOT `@IsUUID()`: the doc's format is wider than a UUID, and a valid-format non-UUID
 * must reach the ownership check (403 for callers without `read_any`) and only then become a 404.
 * No `@Transform` either: the value is compared with `actorUserId` exactly as sent.
 *
 * Runs after every global guard (Nest pipes always run after guards), so a 400 here can never
 * answer ahead of 401 / 403 `users@read`.
 */
export class UserIdParamDto {
  @ApiProperty({
    description:
      'The target user id. 1–128 characters of A-Z, a-z, 0-9, `_` and `-`, compared without conversion.',
    minLength: 1,
    maxLength: 128,
    pattern: '^[A-Za-z0-9_-]+$',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  @Matches(/^[A-Za-z0-9_-]+$/)
  userId: string;
}
