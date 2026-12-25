import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsUUID, Matches, ValidateIf } from 'class-validator';

import { NotTogetherWith } from '@/core/http/not-together-with.decorator';
import { NormalizedEmail } from '@/modules/auth/decorators/normalized-email.decorator';
import { LOGIN_MAGIC_TOKEN_PATTERN } from '@/modules/auth/dto/confirm-login.dto';
import { ChallengeMethod } from '@/modules/auth/entities/registration-challenge.entity';

/**
 * `challengeId.secret`: the same shape as the login token (a UUID, a dot, 32 random bytes as
 * base64url = 43 chars). Checked strictly, so a malformed id never reaches the `uuid` column (22P02 → 500).
 */
export const EMAIL_CHANGE_TOKEN_PATTERN = LOGIN_MAGIC_TOKEN_PATTERN;

/**
 * Body of `POST /users/{userId}/email-change` (update doc 1.3.2). Only the new address: the method
 * comes from `EMAIL_CHANGE_METHOD`, never from the client. Normalized exactly like registration
 * (trim + lowercase, `+tag` kept), so it compares like with like against `users.email`.
 */
export class StartEmailChangeDto {
  @NormalizedEmail()
  newEmail: string;
}

/** Body of `POST /users/{userId}/email-change/resend`. The method and the address do not change. */
export class ResendEmailChangeDto {
  @ApiProperty({
    format: 'uuid',
    description: 'The `challengeId` from the 202 (or 503) answer.',
  })
  @IsUUID()
  challengeId: string;
}

/**
 * Body of `POST /users/{userId}/email-change/confirm` (update doc 1.3.3): exactly one of
 * - `{ challengeId, code }`: OTP;
 * - `{ token }`: magic link, `challengeId.secret` read by the page from the link fragment.
 */
export class ConfirmEmailChangeDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'OTP only, together with `code`.',
  })
  @ValidateIf((o: ConfirmEmailChangeDto) => o.token === undefined)
  @IsUUID()
  challengeId?: string;

  @ApiPropertyOptional({
    pattern: '^\\d{6}$',
    example: '123456',
    description: 'OTP only: the 6-digit code from the message.',
  })
  @ValidateIf((o: ConfirmEmailChangeDto) => o.token === undefined)
  @IsString()
  @Matches(/^\d{6}$/, { message: 'code must be 6 digits' })
  code?: string;

  @ApiPropertyOptional({
    pattern: EMAIL_CHANGE_TOKEN_PATTERN.source,
    description:
      'Magic link only: `challengeId.secret` from the link fragment (`#token=…`). Not together with challengeId/code.',
  })
  @ValidateIf((o: ConfirmEmailChangeDto) => o.token !== undefined)
  @IsString()
  @Matches(EMAIL_CHANGE_TOKEN_PATTERN, {
    message: 'token has an invalid format',
  })
  @NotTogetherWith(['challengeId', 'code'])
  token?: string;
}

/**
 * 202 body of initiate and resend (update doc 1.3.2 "Responses"). Never the secret, never an address:
 * neither the current email nor the new one.
 */
export class EmailChangeAcceptedDto {
  @ApiProperty({ enum: [true], example: true })
  confirmationRequired: true;

  @ApiProperty({
    enum: ChallengeMethod,
    description:
      'Chosen by the server. `otp`: a code in the message; `magic_link`: a link.',
  })
  method: ChallengeMethod;

  @ApiProperty({ format: 'uuid' })
  challengeId: string;

  @ApiProperty({ example: 600 })
  expiresInSeconds: number;

  @ApiProperty({
    example: 60,
    description: 'Earliest moment resend is accepted.',
  })
  resendAfterSeconds: number;
}
