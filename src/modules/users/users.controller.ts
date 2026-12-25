import {
  applyDecorators,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Patch,
  Post,
  Put,
  Req,
  Res,
  StreamableFile,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiAcceptedResponse,
  ApiBody,
  ApiConsumes,
  ApiNoContentResponse,
  ApiPayloadTooLargeResponse,
  ApiUnsupportedMediaTypeResponse,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { isUUID } from 'class-validator';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { ConfigService } from '@/core/config/config.service';
import { ApiException, type ErrorCode } from '@/core/http/api-exception';
import { ErrorResponseDto } from '@/core/http/error-response.dto';
import { StrictJsonBodyInterceptor } from '@/core/http/strict-json-body.interceptor';
import {
  StorageAdapter,
  type StorageReadResult,
} from '@/core/storage/storage.adapter';
import { CurrentUser } from '@/modules/auth/decorators/current-user.decorator';
import { ACCESS_TOKEN_COOKIE } from '@/modules/auth/token.constants';
import type { AuthenticatedUser } from '@/modules/auth/types/authenticated-user';
import { ChallengeMethod } from '@/modules/auth/entities/registration-challenge.entity';
import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';
import { OwnershipService } from '@/modules/rbac/ownership.service';

import {
  ConfirmEmailChangeDto,
  EmailChangeAcceptedDto,
  ResendEmailChangeDto,
  StartEmailChangeDto,
} from './dto/email-change.dto';
import {
  isPhotoVisible,
  SafeProfileDto,
  toSafeProfile,
} from './dto/safe-profile.dto';
import {
  ADMIN_ONLY_FIELDS,
  sentFields,
  type UpdatableField,
  UpdateUserDto,
} from './dto/update-user.dto';
import { UserIdParamDto } from './dto/user-id-param.dto';
import {
  EmailChangeService,
  type SubmittedSecret,
} from './email-change.service';
import {
  EMAIL_CHANGE_BUCKET,
  PROFILE_READ_BUCKET,
  PROFILE_WRITE_BUCKET,
  UserThrottle,
} from './guards/user-throttle.guard';
import { normalizePhoto, type PhotoRejection } from './photo/photo-processor';
import { PHOTO_FIELD, readPhotoUpload } from './photo/photo-upload';
import { UserPhotoService } from './user-photo.service';
import { type ProfileChanges, UserUpdateService } from './user-update.service';
import { UsersService } from './users.service';

/** The `op=` of the audit line: which of the two read operations ran. */
export type ReadOp = 'profile' | 'photo';

/** The `result=` of the audit line. Denials, 429s and 503s have their own lines elsewhere. */
export type ReadResult = 'ok' | 'not_found';

/** The `result=` of the `users.update` audit line. 400s and 403s are logged elsewhere (pipe / ownership). */
export type UpdateResult = 'ok' | 'unchanged' | 'not_found' | 'conflict';

/** Service rejections that get their own `users.update` result. Partial: other codes are not audited here. */
const REJECTED: Partial<Record<ErrorCode, UpdateResult>> = {
  not_found: 'not_found',
  conflict: 'conflict',
};

/** Photos are stored as WebP only (the upload converts them); the type is fixed, never sniffed. */
export const PHOTO_CONTENT_TYPE = 'image/webp';

/** Private: the photo is behind auth, so a shared cache (CDN, proxy) must never keep it. */
export const PHOTO_CACHE_CONTROL = 'private, max-age=300';

/**
 * Profiles (spec §4, viewing doc 1.3).
 * `GET /users/{userId}`:       200 | 400 | 401 | 403 | 404 | 429 | 503.
 * `GET /users/{userId}/photo`: 200 (image/webp) | 400 | 401 | 403 | 404 | 429 | 503.
 *
 * `PATCH /users/{userId}`:     200 | 400 | 401 | 403 | 404 | 409 | 429 | 503 (update doc 1.3.1).
 * `POST …/email-change` (+ `/resend`): 202 | 400 | 401 | 403 | 409 | 429 | 503 (update doc 1.3.2).
 * `POST …/email-change/confirm`: 200 | 400 | 401 | 403 | 409 | 429 | 503 (update doc 1.3.3).
 * `PUT /users/{userId}/photo`: 200 | 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 503 (1.3.4).
 * `DELETE /users/{userId}/photo`: 204 | 400 | 401 | 403 | 404 | 409 | 429 | 503 (1.3.5).
 *
 * `@UserThrottle(PROFILE_READ_BUCKET)` on both GETs: they share one per-user READ budget (self / foreign). A
 * route guard runs after every global guard, so it sees `request.user` and only counts callers that
 * passed `users@read`; it runs before the param pipe, so a 400 still costs one request.
 * It is per method, not on the class, so writes never spend the read budget: PATCH + photo writes share
 * PROFILE_WRITE_BUCKET (30/h), email-change initiate + resend share EMAIL_CHANGE_BUCKET (5/h).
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
@Controller('users')
export class UsersController {
  private readonly logger = new Logger(UsersController.name);

  constructor(
    private readonly users: UsersService,
    private readonly ownership: OwnershipService,
    private readonly config: ConfigService,
    private readonly storage: StorageAdapter,
    private readonly userUpdate: UserUpdateService,
    private readonly emailChange: EmailChangeService,
    private readonly photos: UserPhotoService,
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
  @UserThrottle(PROFILE_READ_BUCKET)
  @ApiReadForbidden()
  @ApiReadTooManyRequests()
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
  @UserThrottle(PROFILE_READ_BUCKET)
  @ApiReadForbidden()
  @ApiReadTooManyRequests()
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
   * `PATCH /users/{userId}` (update doc 1.3.1 steps 1–13, plan "Request order").
   *   PermissionGuard `users@update` (403)                         — global guard
   *   → StrictJsonBodyInterceptor: JSON object, no repeated key (400)
   *   → UserIdParamDto + UpdateUserDto: format, unknown fields, displayName rules (400) — pipes
   *   → empty body (400): still before any lookup, it depends only on the request
   *   → ownership: someone else's id, or `email` / `status` in the body, needs `users@update_any`
   *     (403), BEFORE the lookup
   *   → not a UUID → 404 without a query
   *   → UserUpdateService: [policy lock] → user lock → 404 / 409 → write only what differs
   *     → challenges → admin invariant (409) → 200 safe profile.
   */
  @Patch(':userId')
  @RequirePermission('users', 'update')
  @UserThrottle(PROFILE_WRITE_BUCKET)
  @ApiWriteTooManyRequests()
  @UseInterceptors(StrictJsonBodyInterceptor)
  @ApiOkResponse({ type: SafeProfileDto })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description:
      'bad_request: invalid userId; body not a JSON object, a repeated key, an unknown field, ' +
      'an empty body, an invalid displayName or email, a status other than active/blocked, or ' +
      'email/status set to null',
  })
  @ApiForbiddenResponse({
    type: ErrorResponseDto,
    description:
      "permission_denied: no users@update; someone else's id, or email/status in the body " +
      '(even for your own id), without users@update_any',
  })
  @ApiNotFoundResponse({
    type: ErrorResponseDto,
    description:
      'not_found: no such user (only for callers allowed to update it)',
  })
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description:
      'conflict: the account is pending, deleting or deleted; the email belongs to another ' +
      'user; or blocking would leave no active user with rbac@manage',
  })
  async update(
    @CurrentUser() actor: AuthenticatedUser,
    @Param() { userId }: UserIdParamDto,
    @Body() body: UpdateUserDto,
  ): Promise<SafeProfileDto> {
    const fields = sentFields(body);
    if (fields.length === 0) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'bad_request',
        'Request body must contain at least one field',
      );
    }

    // Doc 1.3.1 steps 4–5, both BEFORE the lookup (same 403 whether the id exists or not):
    // someone else's id → `update_any`; `email` / `status` → `update_any` even on the own id.
    // Both demand the same pair, so one check covers whichever applies.
    const check = {
      actorUserId: actor.userId,
      permission: 'users',
      anyAction: 'update_any',
      op: `${UsersController.name}.update`,
    };
    if (fields.some((field) => ADMIN_ONLY_FIELDS.has(field))) {
      await this.ownership.assertAny(check);
    } else {
      await this.ownership.assertOwnerOrAny({ ...check, ownerUserId: userId });
    }

    if (!isUUID(userId)) {
      this.auditUpdate(actor.userId, userId, fields, 'not_found');
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        'not_found',
        'User not found',
      );
    }

    // Copy only the sent fields: the DTO instance also carries `undefined` for the rest.
    const changes = Object.fromEntries(
      fields.map((field) => [field, body[field]]),
    ) as ProfileChanges;

    try {
      const { row, changed, statusChange } =
        await this.userUpdate.updateProfile(userId, changes);
      this.auditUpdate(
        actor.userId,
        userId,
        fields,
        changed ? 'ok' : 'unchanged',
      );
      if (statusChange) {
        // Doc 1.5: "the transition active ↔ blocked" has its own line; statuses are not personal data.
        this.logger.log(
          `users.status_changed actorUserId=${actor.userId} targetUserId=${userId} ` +
            `from=${statusChange.from} to=${statusChange.to}`,
        );
      }
      return toSafeProfile(row, this.config.get('PUBLIC_API_BASE_URL'));
    } catch (error) {
      // The service's 404 / 409 get a `users.update` line too (doc 1.5: "a rejected PATCH").
      // Anything else (a DB outage…) is logged by the exception filter; rethrow unchanged.
      const result =
        error instanceof ApiException ? REJECTED[error.code] : undefined;
      if (result) {
        this.auditUpdate(actor.userId, userId, fields, result);
      }
      throw error;
    }
  }

  /**
   * `POST /users/{userId}/email-change` (update doc 1.3.2): 202 | 400 | 401 | 403 | 409 | 429 | 503.
   *   PermissionGuard `users@update` → DTO (400) → Self only (403, before any lookup)
   *   → lock user → current/taken email (409) → 60 s pause (429) → replace + insert → COMMIT
   *   → message to the new address (SMTP failure → 503 with challengeId).
   */
  @Post(':userId/email-change')
  @RequirePermission('users', 'update')
  @UserThrottle(EMAIL_CHANGE_BUCKET)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiAcceptedResponse({ type: EmailChangeAcceptedDto })
  @ApiEmailChangeErrors()
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description:
      'conflict: the new address is your current one or belongs to another user',
  })
  async startEmailChange(
    @CurrentUser() actor: AuthenticatedUser,
    @Param() { userId }: UserIdParamDto,
    @Body() body: StartEmailChangeDto,
  ): Promise<EmailChangeAcceptedDto> {
    this.assertSelf(actor, userId, 'startEmailChange');
    return this.emailChange.start(actor.userId, body.newEmail);
  }

  /** `POST /users/{userId}/email-change/resend` (update doc 1.3.2 "Resend logic"). Same answers. */
  @Post(':userId/email-change/resend')
  @RequirePermission('users', 'update')
  @UserThrottle(EMAIL_CHANGE_BUCKET)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiAcceptedResponse({ type: EmailChangeAcceptedDto })
  @ApiEmailChangeErrors()
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description:
      'conflict: the challenge was cancelled by an administrator or lost an email conflict',
  })
  async resendEmailChange(
    @CurrentUser() actor: AuthenticatedUser,
    @Param() { userId }: UserIdParamDto,
    @Body() body: ResendEmailChangeDto,
  ): Promise<EmailChangeAcceptedDto> {
    this.assertSelf(actor, userId, 'resendEmailChange');
    return this.emailChange.resend(
      actor.userId,
      body.challengeId.toLowerCase(),
    );
  }

  /**
   * `POST /users/{userId}/email-change/confirm` (update doc 1.3.3): 200 | 400 | 401 | 403 | 409 | 429 | 503.
   * The session cookie AND the secret: the challenge proves the mailbox, the session proves the user.
   */
  @Post(':userId/email-change/confirm')
  @RequirePermission('users', 'update')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: SafeProfileDto })
  @ApiEmailChangeErrors()
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description:
      'conflict: the address was taken by another user first (the challenge is now consumed), ' +
      'or an administrator changed the email directly',
  })
  async confirmEmailChange(
    @CurrentUser() actor: AuthenticatedUser,
    @Param() { userId }: UserIdParamDto,
    @Body() body: ConfirmEmailChangeDto,
  ): Promise<SafeProfileDto> {
    this.assertSelf(actor, userId, 'confirmEmailChange');
    const row = await this.emailChange.confirm(
      actor.userId,
      toSubmittedSecret(body),
    );
    return toSafeProfile(row, this.config.get('PUBLIC_API_BASE_URL'));
  }

  /**
   * `PUT /users/{userId}/photo` (update doc 1.3.4): 200 | 400 | 401 | 403 | 404 | 409 | 413 | 415 | 503.
   *   PermissionGuard `users@update` → param (400) → ownership: foreign id needs `update_any` (403)
   *   → multipart: one `file` part ≤ 5 MiB (415 / 413 / 400) — read only AFTER the 403, so a caller
   *     without permission never makes us read 5 MiB
   *   → signature + MIME (415) → decode / limits / re-encode (400)
   *   → not a UUID → 404 → UserPhotoService: pre-check (404/409) → write object (503) → swap (404/409).
   * Everything that depends only on the request is checked before the database is touched.
   */
  @Put(':userId/photo')
  @RequirePermission('users', 'update')
  @UserThrottle(PROFILE_WRITE_BUCKET)
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: [PHOTO_FIELD],
      properties: {
        [PHOTO_FIELD]: {
          type: 'string',
          format: 'binary',
          description:
            'One JPEG, PNG or WebP, ≤ 5 MiB, 64–4096 px per side, not animated. Re-encoded to WebP ' +
            '(fits 1024×1024, all metadata removed). No other multipart fields.',
        },
      },
    },
  })
  @ApiOkResponse({ type: SafeProfileDto })
  @ApiPhotoWriteErrors()
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description:
      'bad_request: invalid userId; not exactly one `file` part, or extra fields; a damaged, ' +
      'animated, too small or too large image, or one that cannot fit 2 MiB as WebP',
  })
  @ApiPayloadTooLargeResponse({
    type: ErrorResponseDto,
    description: 'payload_too_large: the file is over 5 MiB',
  })
  @ApiUnsupportedMediaTypeResponse({
    type: ErrorResponseDto,
    description:
      'unsupported_media_type: not multipart/form-data, not JPEG/PNG/WebP by content, or the ' +
      "declared type doesn't match the content",
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'authorization_unavailable, or service_unavailable: the photo storage failed (profile unchanged)',
  })
  async uploadPhoto(
    @CurrentUser() actor: AuthenticatedUser,
    @Param() { userId }: UserIdParamDto,
    @Req() request: FastifyRequest,
  ): Promise<SafeProfileDto> {
    await this.assertMayEditPhoto(actor, userId, 'uploadPhoto');

    const upload = await readPhotoUpload(request);
    const photo = await normalizePhoto(upload.bytes, upload.declaredMime);
    if (!photo.ok) {
      this.logger.log(
        `users.photo.rejected actorUserId=${actor.userId} targetUserId=${userId} reason=${photo.reason}`,
      );
      throw photoRejected(photo.reason);
    }
    if (!isUUID(userId)) throw userNotFound();

    const { row, replaced } = await this.photos.replace(userId, photo.webp);
    // Doc 1.5: the event and who, never the bytes, the name, the metadata or the object key.
    this.logger.log(
      `users.photo.${replaced ? 'replaced' : 'uploaded'} actorUserId=${actor.userId} targetUserId=${userId}`,
    );
    return toSafeProfile(row, this.config.get('PUBLIC_API_BASE_URL'));
  }

  /**
   * `DELETE /users/{userId}/photo` (update doc 1.3.5): 204 | 400 | 401 | 403 | 404 | 409 | 503.
   * No photo → 204 without a write. A photo → `photo_key = null` + a cleanup job → 204.
   */
  @Delete(':userId/photo')
  @RequirePermission('users', 'update')
  @UserThrottle(PROFILE_WRITE_BUCKET)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({
    description: 'The photo is gone (or there was none)',
  })
  @ApiPhotoWriteErrors()
  async clearPhoto(
    @CurrentUser() actor: AuthenticatedUser,
    @Param() { userId }: UserIdParamDto,
  ): Promise<void> {
    await this.assertMayEditPhoto(actor, userId, 'clearPhoto');
    if (!isUUID(userId)) throw userNotFound();

    if (await this.photos.clear(userId)) {
      this.logger.log(
        `users.photo.cleared actorUserId=${actor.userId} targetUserId=${userId}`,
      );
    }
  }

  /** Own photo: `users@update` (already checked). Someone else's: also `users@update_any`, before any lookup. */
  private assertMayEditPhoto(
    actor: AuthenticatedUser,
    userId: string,
    handler: 'uploadPhoto' | 'clearPhoto',
  ): Promise<void> {
    return this.ownership.assertOwnerOrAny({
      actorUserId: actor.userId,
      ownerUserId: userId,
      permission: 'users',
      anyAction: 'update_any',
      op: `${UsersController.name}.${handler}`,
    });
  }

  /**
   * Self-only routes (update doc 1.3.2 step 2): someone else's id → 403 BEFORE any lookup, whatever
   * the caller's permissions. No `*_any` exists here on purpose: an admin changes an email directly
   * with PATCH. Same code and message as every other 403, so the client can't tell which check refused.
   */
  private assertSelf(
    actor: AuthenticatedUser,
    userId: string,
    handler: string,
  ): void {
    if (actor.userId === userId) return;
    this.logger.warn(
      `ownership.denied actorUserId=${actor.userId} op=${UsersController.name}.${handler} reason=self_only`,
    );
    throw new ApiException(
      HttpStatus.FORBIDDEN,
      'permission_denied',
      'Access to this resource is denied',
    );
  }

  /**
   * `users.update actorUserId=… targetUserId=… fields=displayName result=…` (update doc 1.5):
   * field NAMES only, never the old or new values. Only reached after ownership passed, and the id
   * already matched `[A-Za-z0-9_-]{1,128}`, so it cannot inject `key=value` pairs or newlines.
   */
  private auditUpdate(
    actorUserId: string,
    targetUserId: string,
    fields: UpdatableField[],
    result: UpdateResult,
  ): void {
    this.logger.log(
      `users.update actorUserId=${actorUserId} targetUserId=${targetUserId} ` +
        `fields=${fields.join(',')} result=${result}`,
    );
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
    // Compared as sent, like OwnershipService and UserThrottleGuard: `ABC…` is foreign for `abc…`.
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

const userNotFound = () =>
  new ApiException(HttpStatus.NOT_FOUND, 'not_found', 'User not found');

/** Doc 1.4: an unsupported container → 415; damaged, animated, wrong size, too big as WebP → 400. */
function photoRejected(reason: PhotoRejection): ApiException {
  if (reason === 'unsupported_type') {
    return new ApiException(
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      'unsupported_media_type',
      'Only JPEG, PNG and WebP images are accepted',
    );
  }
  const messages: Record<
    Exclude<PhotoRejection, 'unsupported_type'>,
    string
  > = {
    invalid_image: 'The image could not be decoded',
    animated: 'Animated images are not accepted',
    bad_dimensions: 'The image must be 64 to 4096 pixels on each side',
    output_too_large: 'The image is too complex to store',
  };
  return new ApiException(
    HttpStatus.BAD_REQUEST,
    'bad_request',
    messages[reason],
  );
}

/** The error answers both photo writes share. */
function ApiPhotoWriteErrors() {
  return applyDecorators(
    ApiForbiddenResponse({
      type: ErrorResponseDto,
      description:
        "permission_denied: no users@update, or someone else's id without users@update_any",
    }),
    ApiNotFoundResponse({
      type: ErrorResponseDto,
      description:
        'not_found: no such user (only for callers allowed to edit it)',
    }),
    ApiConflictResponse({
      type: ErrorResponseDto,
      description: 'conflict: the account is pending, deleting or deleted',
    }),
    ApiWriteTooManyRequests(),
  );
}

/** 429 of PATCH + photo PUT/DELETE: one shared per-user budget (update doc 1.6). */
function ApiWriteTooManyRequests() {
  return ApiTooManyRequestsResponse({
    type: ErrorResponseDto,
    description:
      'rate_limit_exceeded: too many profile changes (PATCH + photo uploads/removals) by this ' +
      'user in the last hour; see Retry-After',
  });
}

/** The DTO guarantees exactly one variant; the token's shape is validated (`uuid.43 chars`). */
function toSubmittedSecret(dto: ConfirmEmailChangeDto): SubmittedSecret {
  if (dto.token !== undefined) {
    const [challengeId, secret] = dto.token.split('.');
    return {
      challengeId: challengeId.toLowerCase(),
      method: ChallengeMethod.MagicLink,
      secret,
    };
  }
  return {
    challengeId: dto.challengeId!.toLowerCase(),
    method: ChallengeMethod.Otp,
    secret: dto.code!,
  };
}

/** The error answers the three email-change routes share. */
function ApiEmailChangeErrors() {
  return applyDecorators(
    ApiBadRequestResponse({
      type: ErrorResponseDto,
      description:
        'bad_request: invalid userId or body; a challenge that is unknown, replaced, already ' +
        'confirmed, cancelled by blocking, expired, or a wrong code/link',
    }),
    ApiForbiddenResponse({
      type: ErrorResponseDto,
      description:
        "permission_denied: no users@update, or someone else's id (Self only, even for admins)",
    }),
    ApiTooManyRequestsResponse({
      type: ErrorResponseDto,
      description:
        'rate_limit_exceeded: a message was sent less than 60 s ago, the code was entered ' +
        'wrongly five times, or too many messages this hour; see Retry-After',
    }),
    ApiServiceUnavailableResponse({
      type: ErrorResponseDto,
      description:
        'authorization_unavailable, or service_unavailable: SMTP rejected the message after the ' +
        'challenge was saved (the body then carries confirmationRequired, method, challengeId)',
    }),
  );
}

/** 403 of the read routes (moved off the class: PATCH documents its own pair). */
function ApiReadForbidden() {
  return ApiForbiddenResponse({
    type: ErrorResponseDto,
    description:
      "permission_denied: no users@read, or someone else's id without users@read_any",
  });
}

/** 429 of the read routes, from UserThrottleGuard (PROFILE_READ_BUCKET). */
function ApiReadTooManyRequests() {
  return ApiTooManyRequestsResponse({
    type: ErrorResponseDto,
    description:
      'rate_limit_exceeded: too many profile/photo reads by this user in the last minute ' +
      '(separate limits for your own id and for other ids); see Retry-After',
  });
}
