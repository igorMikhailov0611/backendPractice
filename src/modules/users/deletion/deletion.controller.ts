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
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { ApiException } from '@/core/http/api-exception';
import { ErrorResponseDto } from '@/core/http/error-response.dto';
import { DeletionStatusThrottle } from '@/core/throttler/throttler.decorators';
import { ProtectedChain } from '@/modules/auth/access/protected-chain.service';
import { AuthCookies } from '@/modules/auth/auth-cookies.service';
import { CurrentUser } from '@/modules/auth/decorators/current-user.decorator';
import { ACCESS_TOKEN_COOKIE } from '@/modules/auth/token.constants';
import type { AuthenticatedUser } from '@/modules/auth/types/authenticated-user';
import { OmitActorFromLogs } from '@/modules/rbac/decorators/omit-actor-from-logs.decorator';
import { ReceiptHeader } from '@/modules/rbac/decorators/receipt-header.decorator';
import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';
import { OwnershipService } from '@/modules/rbac/ownership.service';
import '@/modules/rbac/types/route-access';

import { toSubmittedSecret } from '../challenges/submitted-secret';
import {
  ConfirmDeletionDto,
  DeletionAcceptedDto,
  DeletionChallengeAcceptedDto,
  DeletionStatusDto,
  ResendDeletionChallengeDto,
} from '../dto/deletion.dto';
import { UserIdParamDto } from '../dto/user-id-param.dto';
import { DeletionJob, JOB_ID_PATTERN } from '../entities/deletion-job.entity';
import {
  DELETION_CHALLENGE_BUCKET,
  UserThrottle,
} from '../guards/user-throttle.guard';
import { DeletionChallengeService } from './deletion-challenge.service';
import { DeletionService } from './deletion.service';

/** The two receipt headers (authorization doc 1.3.2: "a route opened by a receipt header"). */
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';
export const DELETION_RECEIPT_HEADER = 'Deletion-Receipt';

/** The pair every deletion route is declared with, and the one the confirm handler checks itself. */
const USERS_DELETE = { permission: 'users', action: 'delete' } as const;

/**
 * User deletion (deletion doc 1.3, plan "Endpoints"). Its own controller under the same `/users`
 * prefix: the routes have their own declarations (receipt routes), errors and audit rules.
 *
 * `POST …/deletion-challenge` (+ `/resend`): 202 | 400 | 401 | 403 | 409 | 429 | 503 (doc 1.3.1).
 * `POST …/deletion-confirm`:       202 | 400 | 401 | 403 | 409 | 429 | 503 (doc 1.3.2).
 * `DELETE /users/{userId}`:         202 | 400 | 401 | 403 | 404 | 409 | 503 (doc 1.3.3).
 * `GET …/deletion-status`:          200 | 400 | 401 | 403 | 404 | 429 | 503 (doc 1.3.4).
 *
 * Audit (doc 1.5): event + safe result only. No user id, job id, key, receipt, email or IP.
 */
@ApiTags('users')
@ApiCookieAuth(ACCESS_TOKEN_COOKIE)
@Controller('users')
// Deletion doc 1.5: no actor id in this feature's logs. Covers PermissionGuard's `rbac.denied`;
// the in-handler chain and the ownership checks below pass the same flag explicitly.
@OmitActorFromLogs()
export class DeletionController {
  private readonly logger = new Logger(DeletionController.name);

  constructor(
    private readonly challenges: DeletionChallengeService,
    private readonly deletion: DeletionService,
    private readonly chain: ProtectedChain,
    private readonly ownership: OwnershipService,
    private readonly cookies: AuthCookies,
  ) {}

  /**
   * `POST /users/{userId}/deletion-challenge` (doc 1.3.1 "Initiation logic"):
   *   global chain (access, active, CSRF, `users@delete`) → param (400) → Self only (403, before any
   *   lookup) → lock user → job exists (409) → 60 s pause (429) → replace + insert → COMMIT → mail.
   */
  @Post(':userId/deletion-challenge')
  @RequirePermission('users', 'delete')
  @UserThrottle(DELETION_CHALLENGE_BUCKET)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiAcceptedResponse({ type: DeletionChallengeAcceptedDto })
  @ApiDeletionChallengeErrors()
  async startChallenge(
    @CurrentUser() actor: AuthenticatedUser,
    @Param() { userId }: UserIdParamDto,
  ): Promise<DeletionChallengeAcceptedDto> {
    this.assertSelf(actor, userId, 'startChallenge');
    return this.challenges.start(actor.userId);
  }

  /** `POST /users/{userId}/deletion-challenge/resend` (doc 1.3.1 "Resend logic"). Same answers. */
  @Post(':userId/deletion-challenge/resend')
  @RequirePermission('users', 'delete')
  @UserThrottle(DELETION_CHALLENGE_BUCKET)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiAcceptedResponse({ type: DeletionChallengeAcceptedDto })
  @ApiDeletionChallengeErrors()
  async resendChallenge(
    @CurrentUser() actor: AuthenticatedUser,
    @Param() { userId }: UserIdParamDto,
    @Body() body: ResendDeletionChallengeDto,
  ): Promise<DeletionChallengeAcceptedDto> {
    this.assertSelf(actor, userId, 'resendChallenge');
    return this.challenges.resend(actor.userId, body.challengeId.toLowerCase());
  }

  /**
   * `POST /users/{userId}/deletion-confirm` (doc 1.3.2). Declared as a RECEIPT route on
   * `Idempotency-Key` with the `users@delete` fallback:
   * - header present (every real client): the global access/RBAC guards stand aside, so the handler
   *   can answer an idempotent repeat BEFORE authentication (step 2: the session is already dead once
   *   the user is `deleting`). A new acceptance then runs the SAME chain itself (`ProtectedChain`);
   * - header absent: the ordinary chain runs (401 / 403 first), then this handler answers 400.
   * CsrfGuard runs either way (it is never skipped).
   *
   *   body + param (400, pipes) → key (400) → repeat: same target 202 / other target 409
   *   → chain: access (401) → CSRF (403) → `users@delete` (403) → Self (403)
   *   → tx: policy lock → user → job → challenge → decision (400 / 401 / 429 / 202 existing)
   *   → job + `deleting` + roles dropped + version bump + admin invariant (409) + challenges
   *   → COMMIT → cookies cleared → 202.
   */
  @Post(':userId/deletion-confirm')
  @ReceiptHeader(IDEMPOTENCY_KEY_HEADER)
  @RequirePermission(USERS_DELETE.permission, USERS_DELETE.action)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiIdempotencyKey()
  @ApiAcceptedResponse({ type: DeletionAcceptedDto })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description:
      'bad_request: invalid userId, body or Idempotency-Key; a challenge that is unknown, ' +
      'expired, replaced, already confirmed or cancelled; a wrong code or link',
  })
  @ApiUnauthorizedResponse({
    type: ErrorResponseDto,
    description: 'invalid_session (also when the account stopped being active)',
  })
  @ApiForbiddenResponse({
    type: ErrorResponseDto,
    description:
      "permission_denied: no users@delete, or someone else's id; csrf_rejected",
  })
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description:
      'conflict: the Idempotency-Key belongs to another target, or deleting this account ' +
      'would leave no active user with rbac@manage',
  })
  @ApiTooManyRequestsResponse({
    type: ErrorResponseDto,
    description:
      'rate_limit_exceeded: five wrong codes; request a new challenge',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'authorization_unavailable, or service_unavailable: the acceptance did not commit',
  })
  async confirm(
    @Param() { userId }: UserIdParamDto,
    @Body() body: ConfirmDeletionDto,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DeletionAcceptedDto> {
    const jobId = idempotencyKey(request);

    const repeat = await this.deletion.findRepeat(userId, jobId, 'self');
    if (repeat) {
      // The first response (with the expired cookies) may be exactly what got lost.
      this.cookies.clearAuthCookies(reply);
      return accepted(repeat, userId);
    }

    // Header present → the guards skipped access + RBAC: run them here. (Header absent never gets
    // this far: `idempotencyKey` answered 400, after the guards ran with the fallback pair.)
    const actorUserId =
      request.user?.userId ??
      (await this.chain.run(
        request,
        USERS_DELETE,
        `${DeletionController.name}.confirm`,
        { omitActorFromLog: true },
      ));
    this.assertSelf({ userId: actorUserId }, userId, 'confirm');

    const { job } = await this.deletion.confirm(
      actorUserId,
      jobId,
      toSubmittedSecret(body),
    );
    // Step 12: AFTER the commit. Same attributes as when they were set, or the browser keeps them.
    this.cookies.clearAuthCookies(reply);
    return accepted(job, userId);
  }

  /**
   * `DELETE /users/{userId}` (doc 1.3.3): an admin deletes ANOTHER user, without a challenge.
   *   global chain: access (401) → CSRF (403) → `users@delete` (403) → param (400) → key (400)
   *   → own id → 403 `self_confirmation_required` (the own account goes through the challenge)
   *   → `users@delete_any` (403), BEFORE the lookup → key on another target (409)
   *   → tx: policy lock → user (404) → existing job: 202 (failed → requeued)
   *   → deleting/deleted without a job: 503 → job + `deleting` + roles + version + invariant (409).
   */
  @Delete(':userId')
  @RequirePermission(USERS_DELETE.permission, USERS_DELETE.action)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiIdempotencyKey()
  @ApiAcceptedResponse({ type: DeletionAcceptedDto })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description:
      'bad_request: invalid userId, missing or invalid Idempotency-Key',
  })
  @ApiUnauthorizedResponse({
    type: ErrorResponseDto,
    description: 'invalid_session',
  })
  @ApiForbiddenResponse({
    type: ErrorResponseDto,
    description:
      'permission_denied: no users@delete or users@delete_any; self_confirmation_required: ' +
      'your own id (use the deletion challenge); csrf_rejected',
  })
  @ApiNotFoundResponse({
    type: ErrorResponseDto,
    description:
      'not_found: no such user (only for callers allowed to delete it)',
  })
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description:
      'conflict: the Idempotency-Key belongs to another target, or the deletion would leave ' +
      'no active user with rbac@manage',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'authorization_unavailable, or service_unavailable: the account is deleting/deleted ' +
      'without a deletion job (consistency violation), or the acceptance did not commit',
  })
  async adminDelete(
    @CurrentUser() actor: AuthenticatedUser,
    @Param() { userId }: UserIdParamDto,
    @Req() request: FastifyRequest,
  ): Promise<DeletionAcceptedDto> {
    const jobId = idempotencyKey(request);

    if (actor.userId === userId) {
      this.logger.warn(
        `ownership.denied op=${DeletionController.name}.adminDelete reason=self_confirmation_required`,
      );
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'self_confirmation_required',
        'Delete your own account through the email confirmation',
      );
    }
    await this.ownership.assertAny({
      actorUserId: actor.userId,
      permission: USERS_DELETE.permission,
      anyAction: 'delete_any',
      // Deletion doc 1.5: no actor id in any log line of this feature.
      omitActorFromLog: true,
      op: `${DeletionController.name}.adminDelete`,
    });

    const { job } = await this.deletion.adminDelete(userId, jobId);
    return accepted(job, userId);
  }

  /**
   * `GET /users/{userId}/deletion-status` (doc 1.3.4). A receipt route on `Deletion-Receipt` with the
   * `users@delete` fallback:
   * - header present → Self branch: no cookie is read (even if sent); the receipt alone allows a READ
   *   of the minimal status. Unknown, malformed, or another target's receipt → the same 404;
   * - header absent → Admin branch: access + `users@delete` (guards) → own id 403 (use the receipt)
   *   → `users@delete_any` (403) before the lookup → 404 for no user / no job.
   * Per-IP limit (DELETION_STATUS_RATE_LIMIT/min) against receipt guessing, on both branches.
   */
  @Get(':userId/deletion-status')
  @ReceiptHeader(DELETION_RECEIPT_HEADER)
  @RequirePermission(USERS_DELETE.permission, USERS_DELETE.action)
  @DeletionStatusThrottle()
  @ApiHeader({
    name: DELETION_RECEIPT_HEADER,
    required: false,
    description:
      'Self: the `jobId` (= your Idempotency-Key), 32 lowercase hex. Without it the request is ' +
      'an administrator status check and needs a session with users@delete + users@delete_any.',
  })
  @ApiOkResponse({ type: DeletionStatusDto })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description: 'bad_request: invalid userId',
  })
  @ApiUnauthorizedResponse({
    type: ErrorResponseDto,
    description: 'invalid_session (admin branch only)',
  })
  @ApiForbiddenResponse({
    type: ErrorResponseDto,
    description:
      'permission_denied (admin branch): no users@delete or users@delete_any, or your own id',
  })
  @ApiNotFoundResponse({
    type: ErrorResponseDto,
    description:
      'not_found: unknown user or job; an unknown, malformed or mismatched receipt',
  })
  @ApiTooManyRequestsResponse({
    type: ErrorResponseDto,
    description:
      'rate_limit_exceeded: too many status checks from this IP; see Retry-After',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'authorization_unavailable (admin branch): the users DB or the RBAC policy is unavailable',
  })
  async status(
    @Param() { userId }: UserIdParamDto,
    @Req() request: FastifyRequest,
  ): Promise<DeletionStatusDto> {
    // The branch the route-declaration guard chose: one source of truth with the guards.
    if (request.routeAccess?.skipAccessCheck === true) {
      const receipt = singleHeader(
        request.headers[DELETION_RECEIPT_HEADER.toLowerCase()],
      );
      if (!receipt || !JOB_ID_PATTERN.test(receipt)) {
        // A malformed receipt names no job: the same 404 as an unknown one (no format oracle).
        throw new ApiException(
          HttpStatus.NOT_FOUND,
          'not_found',
          'Deletion job not found',
        );
      }
      return toStatus(await this.deletion.statusByReceipt(userId, receipt));
    }

    const actor = request.user!;
    if (actor.userId === userId) {
      // Your own status goes through the receipt (doc 1.3.4): no admin path to your own account.
      this.logger.warn(
        `ownership.denied op=${DeletionController.name}.status reason=self_receipt_required`,
      );
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'permission_denied',
        'Access to this resource is denied',
      );
    }
    await this.ownership.assertAny({
      actorUserId: actor.userId,
      permission: USERS_DELETE.permission,
      anyAction: 'delete_any',
      // Deletion doc 1.5: no actor id in any log line of this feature.
      omitActorFromLog: true,
      op: `${DeletionController.name}.status`,
    });
    return toStatus(await this.deletion.statusForAdmin(userId));
  }

  /**
   * Self-only routes (doc 1.3.1 step 2): someone else's id → 403 BEFORE any lookup, whatever the
   * caller's permissions. An admin deletes another user with `DELETE`, never through a challenge.
   * The log line has no actor id (doc 1.5), only the operation.
   */
  private assertSelf(
    actor: AuthenticatedUser,
    userId: string,
    handler: string,
  ): void {
    if (actor.userId === userId) return;
    this.logger.warn(
      `ownership.denied op=${DeletionController.name}.${handler} reason=self_only`,
    );
    throw new ApiException(
      HttpStatus.FORBIDDEN,
      'permission_denied',
      'Access to this resource is denied',
    );
  }
}

/**
 * `Idempotency-Key`: exactly 32 lowercase hex characters (16 random bytes), sent once. Missing, sent
 * twice, uppercase or any other length → 400 (doc 1.3.2 step 1, 1.3.3 step 1).
 */
function idempotencyKey(request: FastifyRequest): string {
  const value = singleHeader(
    request.headers[IDEMPOTENCY_KEY_HEADER.toLowerCase()],
  );
  if (!value || !JOB_ID_PATTERN.test(value)) {
    throw new ApiException(
      HttpStatus.BAD_REQUEST,
      'bad_request',
      'Idempotency-Key must be 32 lowercase hex characters',
    );
  }
  return value;
}

/** A header sent twice arrives as an array: ambiguous, so it counts as absent. */
function singleHeader(
  value: string | string[] | undefined,
): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** The receipt: no profile, no email, no tombstone. `statusUrl` is a path with no receipt in it. */
function accepted(job: DeletionJob, userId: string): DeletionAcceptedDto {
  return {
    jobId: job.id,
    status: job.status,
    statusUrl: `/users/${userId}/deletion-status`,
  };
}

/** The minimal status (doc 1.3.4): no user id, attempts, error code or tombstone. */
function toStatus(job: DeletionJob): DeletionStatusDto {
  return {
    jobId: job.id,
    status: job.status,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
    finishedAt: job.finishedAt?.toISOString() ?? null,
  };
}

function ApiIdempotencyKey() {
  return ApiHeader({
    name: IDEMPOTENCY_KEY_HEADER,
    required: true,
    description:
      '32 lowercase hex characters from 16 random bytes, created by the client. Becomes the ' +
      '`jobId`; send the same value on a retry. Self later reads the status with it as `Deletion-Receipt`.',
  });
}

/** The error answers initiate and resend share. */
function ApiDeletionChallengeErrors() {
  return applyDecorators(
    ApiBadRequestResponse({
      type: ErrorResponseDto,
      description:
        'bad_request: invalid userId or body; on resend, a challenge that is unknown, replaced, ' +
        'already confirmed or cancelled because the account became inactive',
    }),
    ApiUnauthorizedResponse({
      type: ErrorResponseDto,
      description: 'invalid_session',
    }),
    ApiForbiddenResponse({
      type: ErrorResponseDto,
      description:
        "permission_denied: no users@delete, or someone else's id (Self only, even for admins); " +
        'csrf_rejected',
    }),
    ApiConflictResponse({
      type: ErrorResponseDto,
      description: 'conflict: deletion of this account is already accepted',
    }),
    ApiTooManyRequestsResponse({
      type: ErrorResponseDto,
      description:
        'rate_limit_exceeded: a message was sent less than 60 s ago, five wrong codes, or too ' +
        'many messages this hour; see Retry-After',
    }),
    ApiServiceUnavailableResponse({
      type: ErrorResponseDto,
      description:
        'authorization_unavailable, or service_unavailable: SMTP rejected the message after the ' +
        'challenge was saved (the body then carries confirmationRequired, method, challengeId)',
    }),
  );
}
