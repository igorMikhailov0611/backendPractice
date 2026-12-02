import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsUUID, Matches, ValidateIf } from 'class-validator';

import { NotTogetherWith } from '@/core/http/not-together-with.decorator';

/**
 * `attemptId.secret`: a UUID, a dot, then 32 random bytes as base64url (43 chars).
 * Checked strictly here, so a malformed id never reaches Postgres (an invalid uuid literal
 * there would be a 500, not a 400).
 */
export const LOGIN_MAGIC_TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/i;

/**
 * Body of `POST /auth/login/confirm` (mentor's auth doc §1.3.2): exactly one of
 * - `{ attemptId, code }`: OTP;
 * - `{ token }`: magic link, `attemptId.secret` from the link fragment.
 *
 * Unlike registration, both forms carry the attempt id: the row is always found by id,
 * then HMAC(secret) is compared (plan, "Where login differs from registration").
 */
export class ConfirmLoginDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'OTP only: the `attemptId` from the login 202 response. Send together with `code`.',
  })
  @ValidateIf((o: ConfirmLoginDto) => o.token === undefined)
  @IsUUID()
  attemptId?: string;

  @ApiPropertyOptional({
    pattern: '^\\d{6}$',
    example: '123456',
    description: 'OTP only: the 6-digit code from the email.',
  })
  @ValidateIf((o: ConfirmLoginDto) => o.token === undefined)
  @IsString()
  @Matches(/^\d{6}$/, { message: 'code must be 6 digits' })
  code?: string;

  @ApiPropertyOptional({
    pattern: LOGIN_MAGIC_TOKEN_PATTERN.source,
    description:
      'Magic link only: `attemptId.secret` from the link fragment (`#token=…`). Not together with attemptId/code.',
  })
  @ValidateIf((o: ConfirmLoginDto) => o.token !== undefined)
  @IsString()
  @Matches(LOGIN_MAGIC_TOKEN_PATTERN, {
    message: 'token has an invalid format',
  })
  @NotTogetherWith(['attemptId', 'code'])
  token?: string;
}
