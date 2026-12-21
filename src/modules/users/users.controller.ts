import {
  Controller,
  Get,
  HttpStatus,
  Logger,
  Param,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { isUUID } from 'class-validator';
import type { FastifyReply } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import { ErrorResponseDto } from '@/core/http/error-response.dto';
import {
  StorageAdapter,
  type StorageReadResult,
} from '@/core/storage/storage.adapter';
import { CurrentUser } from '@/modules/auth/decorators/current-user.decorator';
import { ACCESS_TOKEN_COOKIE } from '@/modules/auth/token.constants';
import type { AuthenticatedUser } from '@/modules/auth/types/authenticated-user';
import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';
import { OwnershipService } from '@/modules/rbac/ownership.service';

import {
  isPhotoVisible,
  SafeProfileDto,
  toSafeProfile,
} from './dto/safe-profile.dto';
import { UserIdParamDto } from './dto/user-id-param.dto';
import { ProfileThrottleGuard } from './guards/profile-throttle.guard';
import { UsersService } from './users.service';

/** The `op=` of the audit line: which of the two read operations ran. */
export type ReadOp = 'profile' | 'photo';

/** The `result=` of the audit line. Denials, 429s and 503s have their own lines elsewhere. */
export type ReadResult = 'ok' | 'not_found';

/** Photos are stored as WebP only (the upload converts them); the type is fixed, never sniffed. */
export const PHOTO_CONTENT_TYPE = 'image/webp';

/** Private: the photo is behind auth, so a shared cache (CDN, proxy) must never keep it. */
export const PHOTO_CACHE_CONTROL = 'private, max-age=300';

/**
 * Profiles (spec §4, viewing doc 1.3).
 * `GET /users/{userId}`:       200 | 400 | 401 | 403 | 404 | 429 | 503.
 * `GET /users/{userId}/photo`: 200 (image/webp) | 400 | 401 | 403 | 404 | 429 | 503.
 *
 * `ProfileThrottleGuard` on the class: both routes share one per-user budget (self / foreign). A
 * route guard runs after every global guard, so it sees `request.user` and only counts callers that
 * passed `users@read`; it runs before the param pipe, so a 400 still costs one request.
 */
@ApiTags('users')
@ApiCookieAuth(ACCESS_TOKEN_COOKIE)
@ApiUnauthorizedResponse({
  type: ErrorResponseDto,
  description: 'invalid_session',
})
@ApiServiceUnavailableResponse({
  type: ErrorResponseDto,
  description: 'authorization_unavailable',
})
@ApiBadRequestResponse({
  type: ErrorResponseDto,
  description: 'bad_request: userId is not 1–128 characters of [A-Za-z0-9_-]',
})
@ApiForbiddenResponse({
  type: ErrorResponseDto,
  description:
    "permission_denied: no users@read, or someone else's id without users@read_any",
})
@ApiTooManyRequestsResponse({
  type: ErrorResponseDto,
  description:
    'rate_limit_exceeded: too many profile/photo reads by this user in the last minute ' +
    '(separate limits for your own id and for other ids); see Retry-After',
})
@UseGuards(ProfileThrottleGuard)
@Controller('users')
export class UsersController {
  private readonly logger = new Logger(UsersController.name);

  constructor(
    private readonly users: UsersService,
    private readonly ownership: OwnershipService,
    private readonly config: ConfigService,
    private readonly storage: StorageAdapter,
  ) {}

  /**
   * The order is the security property (viewing doc 1.3.1, plan "Request order"):
   *   PermissionGuard `users@read` (403 permission_denied)        — global guard
   *   → UserIdParamDto: 1–128 `[A-Za-z0-9_-]` (400 bad_request)    — pipe, runs after every guard
   *   → ownership: someone else's id needs `users@read_any` (403 permission_denied)
   *   → not a UUID → 404 without a query (Postgres would raise 22P02 on the uuid column → 500)
   *   → `findProfileById` (404) → 7-field profile.
   * The 400 may come before ownership: it depends only on the string, never on whether the id exists.
   */
  @Get(':userId')
  @RequirePermission('users', 'read')
  @ApiOkResponse({ type: SafeProfileDto })
  @ApiNotFoundResponse({
    type: ErrorResponseDto,
    description:
      'not_found: no such user (only for callers allowed to read it)',
  })
  async getById(
    @CurrentUser() actor: AuthenticatedUser,
    @Param() { userId }: UserIdParamDto,
  ): Promise<SafeProfileDto> {
    const startedAt = performance.now();
    const row = (await this.canQuery(actor, userId, 'getById'))
      ? await this.users.findProfileById(userId)
      : null;
    if (!row) {
      this.audit('profile', actor.userId, userId, 'not_found', startedAt);
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'not_found',
        'User not found',
      );
    }
    this.audit('profile', actor.userId, userId, 'ok', startedAt);
    return toSafeProfile(row, this.config.get('PUBLIC_API_BASE_URL'));
  }

  /**
   * Same order as `getById` up to the lookup (viewing doc 1.3.2, plan "GET /users/{userId}/photo"), then:
   *   → no row / no key / deleting|deleted → 404 WITHOUT calling storage (`isPhotoVisible`, the same
   *     rule that makes `photoUrl` null, so the profile never advertises a URL that answers 404)
   *   → `storage.read(key)` → found: stream | not_found: 503 (key without object) | unavailable: 503.
   *
   * `@Res({ passthrough: true })`: we get the Fastify reply to set headers, but Nest still sends the
   * returned StreamableFile. Not `@Header()`: Nest applies those BEFORE the handler runs, so they
   * would stay on a 404/503 too, and `max-age=300` would let a browser cache the error.
   */
  @Get(':userId/photo')
  @RequirePermission('users', 'read')
  // `content` on the 200 only, NOT `@ApiProduces`: that sets the media type of every response
  // declared on this method, so the 404/503 below would claim image/webp while they send JSON.
  @ApiOkResponse({
    description: 'The photo bytes',
    content: {
      [PHOTO_CONTENT_TYPE]: { schema: { type: 'string', format: 'binary' } },
    },
  })
  @ApiNotFoundResponse({
    type: ErrorResponseDto,
    description:
      'not_found: no such user, no photo, or the account is deleting/deleted ' +
      '(only for callers allowed to read it)',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'authorization_unavailable, or service_unavailable: the photo storage failed',
  })
  async getPhoto(
    @CurrentUser() actor: AuthenticatedUser,
    @Param() { userId }: UserIdParamDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StreamableFile> {
    const startedAt = performance.now();
    const ref = (await this.canQuery(actor, userId, 'getPhoto'))
      ? await this.users.findPhotoRefById(userId)
      : null;
    if (!ref || !isPhotoVisible(ref)) {
      this.audit('photo', actor.userId, userId, 'not_found', startedAt);
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'not_found',
        'Photo not found',
      );
    }

    const result = await this.storage.read(ref.photoKey);
    // Throws the 503s (with their own log lines), so the audit below only runs for a found photo.
    const file = this.toPhotoResponse(result, reply, ref.id);
    this.audit('photo', actor.userId, userId, 'ok', startedAt);
    return file;
  }

  /**
   * The read audit line (viewing doc 1.5, plan "Audit"), written once the outcome is known:
   *   `users.read op=… scope=self|foreign actorUserId=… [targetUserId=…] result=ok|not_found durationMs=…`
   * `requestId=` is appended by AppLogger (request context), so it is not passed here.
   *
   * Only reached AFTER ownership passed, so `targetUserId` is an id the caller was allowed to look up
   * (doc: "targetUserId after admission to the lookup"). It already matched `[A-Za-z0-9_-]{1,128}`,
   * so it cannot inject a fake `key=value` or a newline into the line.
   * `startedAt` is `performance.now()` at handler entry: monotonic, unlike Date.now() (clock jumps).
   */
  private audit(
    op: ReadOp,
    actorUserId: string,
    targetUserId: string,
    result: ReadResult,
    startedAt: number,
  ): void {
    // Compared as sent, like OwnershipService and ProfileThrottleGuard: `ABC…` is foreign for `abc…`.
    const scope = actorUserId === targetUserId ? 'self' : 'foreign';
    // Own successes are routine (every page view loads the own avatar): logging them is noise.
    // An own 404 is not routine, so it is still logged.
    if (scope === 'self' && result === 'ok') return;

    const durationMs = Math.round(performance.now() - startedAt);
    this.logger.log(
      `users.read op=${op} scope=${scope} actorUserId=${actorUserId} ` +
        `targetUserId=${targetUserId} result=${result} durationMs=${durationMs}`,
    );
  }

  /**
   * The checks shared by both endpoints, in order: ownership (throws 403), then "can this id be a
   * row at all?". `false` → the caller answers 404 without a DB round trip.
   * No lowercasing: the id is compared as sent (doc 1.3.1). `ABC…` is "someone else" for its owner.
   */
  private async canQuery(
    actor: AuthenticatedUser,
    userId: string,
    handler: 'getById' | 'getPhoto',
  ): Promise<boolean> {
    await this.ownership.assertOwnerOrAny({
      actorUserId: actor.userId,
      ownerUserId: userId,
      permission: 'users',
      anyAction: 'read_any',
      op: `${UsersController.name}.${handler}`,
    });
    return isUUID(userId);
  }

  /**
   * Storage result → HTTP. Only reached for a visible photo of a user the caller may read.
   * `userId` is the row's id (canonical lowercase), safe to log; the key never is.
   */
  private toPhotoResponse(
    result: StorageReadResult,
    reply: FastifyReply,
    userId: string,
  ): StreamableFile {
    switch (result.status) {
      case 'found':
        // How the browser/caches must treat the response → on the reply. `nosniff`: the bytes come
        // from users, so the browser must never guess "this looks like HTML" and render it (XSS).
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('Cache-Control', PHOTO_CACHE_CONTROL);
        // What the body IS → on the file; the Fastify adapter turns these into the headers.
        return new StreamableFile(result.stream, {
          type: PHOTO_CONTENT_TYPE,
          length: result.size,
        });

      case 'not_found':
        // The row has a key but storage has no object: a consistency failure, not "no photo".
        this.logger.warn(
          `users.photo_inconsistent op=photo targetUserId=${userId}`,
        );
        throw new ApiException(
          HttpStatus.SERVICE_UNAVAILABLE,
          'service_unavailable',
          'Photo storage failed',
        );

      case 'unavailable':
        // The adapter already logged the cause (`storage.error … code=…`); this adds the user.
        this.logger.warn(`storage.unavailable op=photo targetUserId=${userId}`);
        throw new ApiException(
          HttpStatus.SERVICE_UNAVAILABLE,
          'service_unavailable',
          'Photo storage failed',
        );
    }
  }
}
