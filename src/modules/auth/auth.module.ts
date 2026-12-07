import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';

import { MailModule } from '@/modules/mail/mail.module';
import { PermissionGuard } from '@/modules/rbac/guards/permission.guard';
import { RouteDeclarationGuard } from '@/modules/rbac/guards/route-declaration.guard';
import { RbacModule } from '@/modules/rbac/rbac.module';
import { UsersModule } from '@/modules/users/users.module';

import { AuthController } from './auth.controller';
import { AuthCookies } from './auth-cookies.service';
import { ChallengeSecrets } from './challenge-secrets.service';
import { RegistrationChallenge } from './entities/registration-challenge.entity';
import { LoginChallenge } from './entities/login-challenge.entity';
import { LoginFailure } from './entities/login-failure.entity';
import { AccessTokenGuard } from './guards/access-token.guard';
import { CsrfGuard } from './guards/csrf.guard';
import { LoginConfirmationService } from './login-confirmation.service';
import { LoginResendService } from './login-resend.service';
import { LoginFailures } from './login-failures.service';
import { LoginService } from './login.service';
import { PasswordHasher } from './password-hasher.service';
import { RefreshService } from './refresh.service';
import { RegistrationService } from './registration.service';
import { TokenService } from './token.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      RegistrationChallenge,
      LoginFailure,
      LoginChallenge,
    ]),
    // No module-wide defaults: every sign/verify passes its own secret, so the
    // access key can never be used for a refresh token by accident.
    JwtModule.register({}),
    UsersModule,
    MailModule,
    RbacModule,
  ],
  controllers: [AuthController],
  providers: [
    PasswordHasher,
    ChallengeSecrets,
    RegistrationService,
    TokenService,
    AuthCookies,
    LoginService,
    LoginConfirmationService,
    LoginResendService,
    LoginFailures,
    RefreshService,
    // Global, default-deny. Global guards run in registration order: ThrottlerModule's
    // (imported earlier in AppModule) → RouteDeclarationGuard → AccessTokenGuard → CsrfGuard
    // → PermissionGuard. Plan A3: undeclared route (503) → JWT + status (401 / 503 users DB)
    // → CSRF (403) → RBAC (503 policy / 403). Keep this order: RBAC must never run for a guest.
    { provide: APP_GUARD, useExisting: RouteDeclarationGuard },
    { provide: APP_GUARD, useClass: AccessTokenGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
    { provide: APP_GUARD, useExisting: PermissionGuard },
  ],
})
export class AuthModule {}
