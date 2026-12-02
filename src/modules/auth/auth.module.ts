import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';

import { MailModule } from '@/modules/mail/mail.module';
import { UsersModule } from '@/modules/users/users.module';

import { AuthController } from './auth.controller';
import { AuthCookies } from './auth-cookies.service';
import { ChallengeSecrets } from './challenge-secrets.service';
import { RegistrationChallenge } from './entities/registration-challenge.entity';
import { LoginFailure } from './entities/login-failure.entity';
import { AccessTokenGuard } from './guards/access-token.guard';
import { LoginFailures } from './login-failures.service';
import { LoginService } from './login.service';
import { PasswordHasher } from './password-hasher.service';
import { RefreshService } from './refresh.service';
import { RegistrationService } from './registration.service';
import { TokenService } from './token.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([RegistrationChallenge, LoginFailure]),
    // No module-wide defaults: every sign/verify passes its own secret, so the
    // access key can never be used for a refresh token by accident.
    JwtModule.register({}),
    UsersModule,
    MailModule,
  ],
  controllers: [AuthController],
  providers: [
    PasswordHasher,
    ChallengeSecrets,
    RegistrationService,
    TokenService,
    AuthCookies,
    LoginService,
    LoginFailures,
    RefreshService,
    // Global, default-deny. Global guards run in registration order: ThrottlerModule's
    // (imported earlier in AppModule) → this one → CsrfGuard (step 9) — spec §1: JWT → status → CSRF.
    { provide: APP_GUARD, useClass: AccessTokenGuard },
  ],
})
export class AuthModule {}
