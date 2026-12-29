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
import { ImageUploadRules } from './image-upload.rules';

const binary = { schema: { type: 'string', format: 'binary' } } as const;

/** Images (image doc 1.3.1, 1.3.4). HTTP only, like ConvertController. */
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
@Controller('api/images/convert')
export class ConvertImagesController {
  constructor(
    private readonly transformations: TransformationsService,
    private readonly rules: ImageUploadRules,
    private readonly registry: TransformerRegistry,
  ) {}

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
          description: 'One PNG, JPEG or SVG, at most 4096 pixels per side',
        },
        targetFormat: { type: 'string', enum: ['png', 'jpeg'] },
        options: {
          type: 'string',
          example: '{"quality":85,"background":"#ffffff"}',
          description:
            'A JSON object of at most 1 KiB. For a JPEG result: `quality` (integer 1–100, default 85) ' +
            'and `background` (`#RRGGBB`, default `#ffffff`, replaces transparency). For an SVG source: ' +
            '`width` and `height` (integers 1–4096). One of them keeps the ratio; both give exactly that ' +
            'canvas with the drawing centered, never stretched; none gives the size of the SVG, or ' +
            '1024×1024 if it has none. An unknown or inapplicable field answers 400',
        },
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
      'The converted image as `converted.<ext>`, with the EXIF orientation applied and all metadata ' +
      'removed. Text in an SVG is drawn with the fonts of the server',
    content: { 'image/png': binary, 'image/jpeg': binary },
  })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description:
      'bad_request: invalid multipart, fields or options, an empty or damaged file, an unsafe ' +
      'SVG (DTD, script, event handler, external or embedded resource), or dimensions outside the limit',
  })
  @ApiPayloadTooLargeResponse({
    type: ErrorResponseDto,
    description: 'payload_too_large: the file or the result is over its limit',
  })
  @ApiUnsupportedMediaTypeResponse({
    type: ErrorResponseDto,
    description:
      'unsupported_media_type: the source, the target or the pair is not supported, or the content ' +
      'does not match the declared format',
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
