import { ApiProperty } from '@nestjs/swagger';

import { ChallengeMethod } from '@/modules/auth/entities/registration-challenge.entity';

import { DeletionJobStatus } from '../entities/deletion-job.entity';
import {
  ConfirmEmailChangeDto,
  EmailChangeAcceptedDto,
  ResendEmailChangeDto,
} from './email-change.dto';

/**
 * Body of `POST /users/{userId}/deletion-challenge/resend` (deletion doc 1.3.1): `challengeId` only.
 * Same rules as the email-change resend, so the class is reused (validators are inherited).
 */
export class ResendDeletionChallengeDto extends ResendEmailChangeDto {}

/**
 * Body of `POST /users/{userId}/deletion-confirm` (deletion doc 1.3.2): exactly one of
 * `{ challengeId, code }` (OTP) or `{ token }` (`challengeId.secret` from the link fragment).
 */
export class ConfirmDeletionDto extends ConfirmEmailChangeDto {}

/** 202 of initiate and resend: never the secret, never the address. */
export class DeletionChallengeAcceptedDto extends EmailChangeAcceptedDto {
  @ApiProperty({
    enum: ChallengeMethod,
    description:
      'Chosen by the server. `otp`: a code in the message; `magic_link`: a link.',
  })
  declare method: ChallengeMethod;
}

/**
 * 202 of `deletion-confirm` and admin `DELETE` (deletion doc 1.3.2–1.3.3 "Response"). No profile, no
 * email, no tombstone. `statusUrl` is the PATH only: the receipt never goes into a URL (logs, Referer).
 */
export class DeletionAcceptedDto {
  @ApiProperty({
    pattern: '^[0-9a-f]{32}$',
    description:
      'Your `Idempotency-Key` (or the key of the job that already existed).',
  })
  jobId: string;

  @ApiProperty({
    enum: DeletionJobStatus,
    description:
      '`queued` on the first acceptance; the current status on a repeat.',
  })
  status: DeletionJobStatus;

  @ApiProperty({ example: '/users/6f1c2d3e-…/deletion-status' })
  statusUrl: string;
}

/** 200 of `GET /users/{userId}/deletion-status` (deletion doc 1.3.4). Nothing about the user. */
export class DeletionStatusDto {
  @ApiProperty({ pattern: '^[0-9a-f]{32}$' })
  jobId: string;

  @ApiProperty({ enum: DeletionJobStatus })
  status: DeletionJobStatus;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;

  @ApiProperty({ format: 'date-time' })
  updatedAt: string;

  @ApiProperty({
    format: 'date-time',
    nullable: true,
    type: String,
    description: 'Set only for `succeeded`.',
  })
  finishedAt: string | null;
}
