import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

import { ErrorResponseDto } from '@/core/http/error-response.dto';

import { HistoryPageDto } from '../dto/history-page.dto';

const binary = { schema: { type: 'string', format: 'binary' } } as const;

/** What the own and the admin routes document alike; `action` is the permission the route needs. */
const ApiAccessResponses = (action: string) =>
  applyDecorators(
    ApiUnauthorizedResponse({
      type: ErrorResponseDto,
      description: 'invalid_session',
    }),
    ApiForbiddenResponse({
      type: ErrorResponseDto,
      description: `permission_denied: no transformations@${action}`,
    }),
  );

export const ApiHistoryPageResponses = (action: string) =>
  applyDecorators(
    ApiAccessResponses(action),
    ApiOkResponse({ type: HistoryPageDto }),
    ApiBadRequestResponse({
      type: ErrorResponseDto,
      description:
        'bad_request: unknown, repeated or invalid parameter; invalid_cursor: damaged or for other parameters',
    }),
    ApiTooManyRequestsResponse({
      type: ErrorResponseDto,
      description:
        'rate_limit_exceeded: too many history reads by this caller in a minute (60 unless configured ' +
        'otherwise), own and admin together; see Retry-After',
    }),
    ApiServiceUnavailableResponse({
      type: ErrorResponseDto,
      description:
        'authorization_unavailable; service_unavailable: database down or the 2 s query timeout',
    }),
  );

export const ApiSavedResultResponses = (action: string) =>
  applyDecorators(
    ApiAccessResponses(action),
    ApiOkResponse({
      description: 'The saved result as `converted.<ext>`',
      content: {
        'text/csv': binary,
        'application/json': binary,
        'application/xml': binary,
        'application/yaml': binary,
        'image/png': binary,
        'image/jpeg': binary,
      },
    }),
    ApiBadRequestResponse({
      type: ErrorResponseDto,
      description: 'bad_request: an impossible id, or any query parameter',
    }),
    ApiNotFoundResponse({
      type: ErrorResponseDto,
      description:
        'not_found: this user has no such conversion, or its result was not saved or has expired',
    }),
    ApiConflictResponse({
      type: ErrorResponseDto,
      description:
        'file_not_ready: the result is still being saved, try again later',
    }),
    ApiServiceUnavailableResponse({
      type: ErrorResponseDto,
      description:
        'authorization_unavailable; service_unavailable: database or storage unavailable, or the saved ' +
        'file is missing there',
    }),
  );
