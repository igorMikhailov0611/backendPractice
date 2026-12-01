import { randomBytes } from 'node:crypto';

import { HttpStatus, Injectable, OnModuleInit } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { User, UserStatus } from '@/modules/users/entities/user.entity';
import { UsersService } from '@/modules/users/users.service';

import { LoginDto } from './dto/login.dto';
import { PasswordHasher } from './password-hasher.service';
import { TokenPair, TokenService } from './token.service';

/**
 * One error for an unknown email, a wrong password and any non-active status (mentor 1.3.1),
 * so the response never tells an attacker which emails are registered.
 */
export const invalidCredentials = () =>
  new ApiException(
    HttpStatus.UNAUTHORIZED,
    'invalid_credentials',
    'Invalid email or password',
  );

/**
 * `POST /auth/login` (mentor's authentication_requirements.md §1.3.1, plan B "Login").
 * Step 5 covers confirmation OFF only: valid credentials → a fresh JWT pair.
 */
@Injectable()
export class LoginService implements OnModuleInit {
  /**
   * Hash of a random value nobody knows. An unknown email is checked against it, so that
   * path runs Argon2 too and takes as long as a wrong password (no timing leak).
   */
  private dummyHash: string;

  constructor(
    private readonly users: UsersService,
    private readonly hasher: PasswordHasher,
    private readonly tokens: TokenService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Computed at startup with the real hasher, so its Argon2 parameters (and so its verify time)
   * always match real password hashes. A hard-coded hash string could drift from them.
   */
  async onModuleInit(): Promise<void> {
    this.dummyHash = await this.hasher.hash(
      randomBytes(32).toString('base64url'),
    );
  }

  async login(dto: LoginDto): Promise<TokenPair> {
    const user = await this.checkCredentials(dto.email, dto.password);
    if (!user) throw invalidCredentials();

    if (
      String(this.config.get('LOGIN_EMAIL_CONFIRMATION_ENABLED')) === 'true'
    ) {
      // Fail closed until step 11: never hand out a session when the server says
      // an email step is required.
      throw new ApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'service_unavailable',
        'Login with email confirmation is not available yet',
      );
    }

    return this.tokens.signPair(user.id);
  }

  /**
   * Returns the user only if the email exists, the password matches AND the user is active.
   * Otherwise `null`; the caller turns every `null` into the same 401.
   *
   * Every call must run exactly one Argon2 verify, whatever the outcome, so all
   * failures take the same time.
   */
  private async checkCredentials(
    email: string,
    password: string,
  ): Promise<User | null> {
    const validUser = await this.users.findByEmail(email);

    const ok = validUser
      ? await this.hasher.verify(validUser.passwordHash, password)
      : await this.hasher.verify(this.dummyHash, password);

    if (ok && validUser && validUser.status === UserStatus.Active) {
      return validUser;
    }

    return null;
  }
}
