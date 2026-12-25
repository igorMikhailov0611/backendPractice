import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';

import { MailModule } from '@/modules/mail/mail.module';
import { PermissionGuard } from '@/modules/rbac/guards/permission.guard';
import { RouteDeclarationGuard } from '@/modules/rbac/guards/route-declaration.guard';
import { RbacModule } from '@/modules/rbac/rbac.module';
import { UsersModule } from '@/modules/users/users.module';

import { AccessModule } from './access/access.module';
import { AuthController } from './auth.controller';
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

@Module({
  imports: [
    TypeOrmModule.forFeature([
      RegistrationChallenge,
      LoginFailure,
      LoginChallenge,
    ]),
    // TokenService, AuthCookies + ProtectedChain (the guards delegate to it): deletion plan B4.
    AccessModule,
    UsersModule,
    MailModule,
    RbacModule,
  ],
  controllers: [AuthController],
  providers: [
    PasswordHasher,
    ChallengeSecrets,
    RegistrationService,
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
