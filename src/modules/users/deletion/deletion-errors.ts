import { HttpStatus } from '@nestjs/common';

import { ApiException } from '@/core/http/api-exception';

import { DELETION_CONSUMED_STATUS } from '../challenges/challenge-decision';
import { DeletionConsumedReason } from '../entities/deletion-challenge.entity';

/** Not found, another user's, another method, expired, wrong secret: one generic 400. */
export const invalidDeletionChallenge = () =>
  new ApiException(
    HttpStatus.BAD_REQUEST,
    'bad_request',
    'Invalid or expired confirmation',
  );

/** The access check passed, but the status changed before our lock (blocked, deletion started). */
export const inactiveSession = () =>
  new ApiException(
    HttpStatus.UNAUTHORIZED,
    'invalid_session',
    'Session is not valid',
  );

/** Deletion doc 1.3.1 step 3 / resend `job_exists`: deletion is already accepted. */
export const deletionAlreadyAccepted = () =>
  new ApiException(
    HttpStatus.CONFLICT,
    'conflict',
    'Deletion of this account is already in progress',
  );

/** Deletion doc 1.3.2 step 2 / 1.3.3 step 5: the `Idempotency-Key` names another target's job. */
export const idempotencyKeyConflict = () =>
  new ApiException(
    HttpStatus.CONFLICT,
    'conflict',
    'This Idempotency-Key is already used for another request',
  );

export const userNotFound = () =>
  new ApiException(HttpStatus.NOT_FOUND, 'not_found', 'User not found');

export const jobNotFound = () =>
  new ApiException(HttpStatus.NOT_FOUND, 'not_found', 'Deletion job not found');

/** Deletion doc 1.4: `deleting`/`deleted` without a job, or the acceptance did not commit. */
export const deletionUnavailable = () =>
  new ApiException(
    HttpStatus.SERVICE_UNAVAILABLE,
    'service_unavailable',
    'Deletion is temporarily unavailable',
  );

export function cooldown(retryAfterSeconds: number): ApiException {
  return new ApiException(
    HttpStatus.TOO_MANY_REQUESTS,
    'rate_limit_exceeded',
    'A message was sent recently. Try again later.',
    { retryAfterSeconds },
  );
}

/** A consumed deletion challenge → its HTTP answer, through `DELETION_CONSUMED_STATUS`. */
export function consumedDeletionChallengeError(
  reason: DeletionConsumedReason,
): ApiException {
  switch (DELETION_CONSUMED_STATUS[reason]) {
    case 429:
      return new ApiException(
        HttpStatus.TOO_MANY_REQUESTS,
        'rate_limit_exceeded',
        'Too many attempts. Request a new confirmation.',
      );
    case 409:
      return deletionAlreadyAccepted();
    case 400:
      return invalidDeletionChallenge();
  }
}
