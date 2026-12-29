import { HttpStatus } from '@nestjs/common';

import { ApiException, type ErrorCode } from '@/core/http/api-exception';

import type { TransformErrorCode } from './transformer';

const BAD_REQUEST = [HttpStatus.BAD_REQUEST, 'bad_request'] as const;
const UNAVAILABLE = [
  HttpStatus.SERVICE_UNAVAILABLE,
  'service_unavailable',
] as const;

/**
 * Failure → HTTP answer (common doc 1.4). A `Record`, so a new code without an answer does not compile.
 * The texts are ours: a library message could quote the file's content.
 */
const RESPONSES: Record<
  TransformErrorCode,
  readonly [status: HttpStatus, code: ErrorCode, message: string]
> = {
  invalid_syntax: [...BAD_REQUEST, 'The file is not valid for its format'],
  invalid_encoding: [...BAD_REQUEST, 'The file must be encoded as UTF-8'],
  structure_mismatch: [
    ...BAD_REQUEST,
    'The structure of the file cannot be written in the target format',
  ],
  unsafe_content: [...BAD_REQUEST, 'The file contains forbidden constructs'],
  invalid_image: [...BAD_REQUEST, 'The image is damaged or not supported'],
  invalid_dimensions: [
    ...BAD_REQUEST,
    'The image dimensions are outside the allowed range',
  ],
  content_mismatch: [
    HttpStatus.UNSUPPORTED_MEDIA_TYPE,
    'unsupported_media_type',
    'The content of the file does not match its extension',
  ],
  output_too_large: [
    HttpStatus.PAYLOAD_TOO_LARGE,
    'payload_too_large',
    'The converted file is too large',
  ],
  timeout: [
    HttpStatus.GATEWAY_TIMEOUT,
    'gateway_timeout',
    'The conversion took too long',
  ],
  engine_busy: [...UNAVAILABLE, 'Too many conversions are running, try later'],
  engine_failed: [...UNAVAILABLE, 'The conversion failed'],
  // Nobody is left to read it; an answer is still needed to end the request.
  client_aborted: [...BAD_REQUEST, 'The request was aborted'],
};

export function transformErrorResponse(code: TransformErrorCode): ApiException {
  return new ApiException(...RESPONSES[code]);
}
