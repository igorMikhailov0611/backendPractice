import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

/**
 * Body of `POST /auth/login/resend` (mentor's auth doc §1.3.2: "`attemptId: string`; способ попытки
 * не меняется"). Unlike registration resend there is no email here: the attempt is already tied to a
 * user, and only someone who passed the password step (or holds the link) knows its id.
 *
 * `@IsUUID()` keeps a malformed id away from Postgres (an invalid uuid literal there is a 500).
 */
export class ResendLoginDto {
  @ApiProperty({
    format: 'uuid',
    description:
      'The `attemptId` from the login 202 (or 503) response. The method (otp / magic_link) stays the same.',
  })
  @IsUUID()
  attemptId: string;
}
