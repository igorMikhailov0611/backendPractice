import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  type StreamableFile,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConsumes,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiGatewayTimeoutResponse,
  ApiOkResponse,
  ApiPayloadTooLargeResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnsupportedMediaTypeResponse,
} from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { ErrorResponseDto } from '@/core/http/error-response.dto';
import { CurrentUser } from '@/modules/auth/decorators/current-user.decorator';
import { ACCESS_TOKEN_COOKIE } from '@/modules/auth/token.constants';
import type { AuthenticatedUser } from '@/modules/auth/types/authenticated-user';
import { RequirePermission } from '@/modules/rbac/decorators/require-permission.decorator';

import { FormatTargetsDto } from '../dto/format-targets.dto';
import { TRANSFORMATIONS_PERMISSION } from '../permissions/transformation-permissions';
import {
  clientGoneSignal,
  CONVERSION_HEADERS,
  sendConversion,
} from '../send-converted-file';
import { TransformationsService } from '../transformations.service';
import { TransformerRegistry } from '../transformer-registry';
import { TEXT_FORMATS } from './text-formats';
import { TextUploadRules } from './text-upload.rules';

const binary = { schema: { type: 'string', format: 'binary' } } as const;

/** Text formats (text doc 1.3.1, 1.3.3). HTTP only: the process itself lives in TransformationsService. */
@ApiTags('transformations')
@ApiCookieAuth(ACCESS_TOKEN_COOKIE)
@ApiUnauthorizedResponse({
  type: ErrorResponseDto,
  description: 'invalid_session',
})
@ApiForbiddenResponse({
  type: ErrorResponseDto,
  description: 'permission_denied (transformations@convert), or csrf_rejected',
})
@Controller('api/convert')
export class ConvertController {
  constructor(
    private readonly transformations: TransformationsService,
    private readonly rules: TextUploadRules,
    private readonly registry: TransformerRegistry,
  ) {}

  /** The same permission as converting: the list is only useful to someone who may use it. */
  @Get('formats')
  @RequirePermission(TRANSFORMATIONS_PERMISSION, 'convert')
  @ApiOkResponse({
    type: [FormatTargetsDto],
    description: 'Every supported source format with its target formats',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description: 'authorization_unavailable',
  })
  formats(): FormatTargetsDto[] {
    return this.registry.formats(this.rules.type);
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  @RequirePermission(TRANSFORMATIONS_PERMISSION, 'convert')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file', 'targetFormat'],
      properties: {
        file: {
          type: 'string',
          format: 'binary',
          description: 'One UTF-8 text file; its extension names its format',
        },
        targetFormat: { type: 'string', enum: Object.keys(TEXT_FORMATS) },
        save: {
          type: 'string',
          enum: ['true', 'false'],
          description:
            'Keep a copy of the result for a limited time (90 days unless configured otherwise). It is ' +
            'stored after the response: see `storageStatus` and `fileExpiresAt` in the history. Default: false',
        },
      },
    },
  })
  @ApiOkResponse({
    headers: CONVERSION_HEADERS,
    description:
      'The converted file as `converted.<ext>`. CSV values stay strings; JSON and YAML become CSV only ' +
      'as a non-empty array of flat objects with the same keys. YAML is read as version 1.2.\n\n' +
      'XML: attributes are `@name`, text is `#text`, repeated elements are an array, all values are ' +
      'strings; one element alone is not an array, and the position of text between elements is lost. ' +
      'To XML, the document must be an object with exactly one key, the root element. ' +
      'CSV and XML convert as `<rows><row><field name="column">value</field></row></rows>`.',
    content: Object.fromEntries(
      Object.values(TEXT_FORMATS).map(({ contentType }) => [
        contentType.split(';')[0],
        binary,
      ]),
    ),
  })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description:
      'bad_request: invalid multipart or fields, an empty file, invalid syntax or encoding, or a ' +
      'structure the target cannot hold',
  })
  @ApiPayloadTooLargeResponse({
    type: ErrorResponseDto,
    description: 'payload_too_large: the file or the result is over its limit',
  })
  @ApiUnsupportedMediaTypeResponse({
    type: ErrorResponseDto,
    description:
      'unsupported_media_type: the source, the target or the pair is not supported, or the content ' +
      'is not text',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'authorization_unavailable, or service_unavailable: history, temporary storage or the ' +
      'conversion engine is unavailable or busy',
  })
  @ApiGatewayTimeoutResponse({
    type: ErrorResponseDto,
    description: 'gateway_timeout: not finished within 30 seconds',
  })
  async convert(
    @CurrentUser() user: AuthenticatedUser,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StreamableFile> {
    const file = await this.transformations.convert(
      this.rules,
      user.userId,
      request,
      clientGoneSignal(reply),
    );
    return sendConversion(file, reply);
  }
}
