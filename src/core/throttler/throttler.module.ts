import { Module } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { ThrottlerModule as NestThrottlerModule } from '@nestjs/throttler';

import { ConfigModule } from '@/core/config/config.module';
import { ConfigService } from '@/core/config/config.service';

import { LoggingThrottlerGuard } from './logging-throttler.guard';
import {
  AUTH_THROTTLE_KEY,
  AUTH_THROTTLER,
  DELETION_STATUS_THROTTLE_KEY,
  DELETION_STATUS_THROTTLER,
  REGISTRATION_THROTTLE_KEY,
  REGISTRATION_THROTTLER,
  USER_LIST_THROTTLE_KEY,
  USER_LIST_THROTTLER,
} from './throttler.decorators';

@Module({
  imports: [
    NestThrottlerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService, Reflector],
      useFactory: (config: ConfigService, reflector: Reflector) => {
        const ttl = Number(config.get('THROTTLE_GLOBAL_TTL'));
        const limit = Number(config.get('THROTTLE_GLOBAL_LIMIT'));

        return [
          // Applies to every route (unless @SkipThrottle).
          {
            name: 'default',
            ttl,
            limit,
          },
          // Applies only to routes marked with @RegistrationThrottle(); skipped everywhere else.
          {
            name: REGISTRATION_THROTTLER,
            ttl: 60_000,
            limit: Number(config.get('REGISTRATION_RATE_LIMIT')),
            skipIf: (context) =>
              !reflector.getAllAndOverride<boolean>(REGISTRATION_THROTTLE_KEY, [
                context.getHandler(),
                context.getClass(),
              ]),
          },
          // Applies only to routes marked with @AuthThrottle() (login, refresh).
          {
            name: AUTH_THROTTLER,
            ttl: 60_000,
            limit: Number(config.get('AUTH_RATE_LIMIT')),
            skipIf: (context) =>
              !reflector.getAllAndOverride<boolean>(AUTH_THROTTLE_KEY, [
                context.getHandler(),
                context.getClass(),
              ]),
          },
          // Applies only to routes marked with @DeletionStatusThrottle().
          {
            name: DELETION_STATUS_THROTTLER,
            ttl: 60_000,
            limit: Number(config.get('DELETION_STATUS_RATE_LIMIT')),
            skipIf: (context) =>
              !reflector.getAllAndOverride<boolean>(
                DELETION_STATUS_THROTTLE_KEY,
                [context.getHandler(), context.getClass()],
              ),
          },
          // Applies only to routes marked with @UserListThrottle() (GET /admin/users).
          {
            name: USER_LIST_THROTTLER,
            ttl: 60_000,
            limit: Number(config.get('USER_LIST_RATE_LIMIT_IP')),
            skipIf: (context) =>
              !reflector.getAllAndOverride<boolean>(USER_LIST_THROTTLE_KEY, [
                context.getHandler(),
                context.getClass(),
              ]),
          },
        ];
      },
    }),
  ],
  providers: [{ provide: APP_GUARD, useClass: LoggingThrottlerGuard }],
  exports: [NestThrottlerModule],
})
export class ThrottlerModule {}
