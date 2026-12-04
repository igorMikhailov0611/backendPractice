import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

import { NormalizedEmail } from '../decorators/normalized-email.decorator';

/** Body of `POST /auth/login` (plan B "Login" step 1). */
export class LoginDto {
  /** Trimmed + lowercased, so `User@Example.com ` finds `user@example.com`. */
  @NormalizedEmail()
  email: string;

  /**
   * Never trimmed or otherwise changed: it must match exactly what was hashed at registration.
   * No password policy here: an old account may predate the current rules, and a policy error
   * would tell an attacker something about the password. Only the 128 cap: registration never
   * accepts longer, so it can't match anyway, and it limits how much work Argon2 does per request.
   */
  @ApiProperty({
    format: 'password',
    maxLength: 128,
    example: 'correct horse 42',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  password: string;
}
