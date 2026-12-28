import { HttpStatus, Injectable } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import type { DeclaredFile } from '@/core/http/multipart-upload';

import type { AcceptedUpload, UploadRules } from '../transformations.service';
import { GENERIC_TYPES, TEXT_FORMATS } from './text-formats';

/** Which files `/api/convert` takes: the extension decides the format, the declared type must agree. */
@Injectable()
export class TextUploadRules implements UploadRules {
  readonly type = 'file';

  constructor(private readonly config: ConfigService) {}

  accept({ extension, mimeType }: DeclaredFile): AcceptedUpload {
    const format = Object.entries(TEXT_FORMATS).find(([, { extensions }]) =>
      extensions.includes(extension),
    );
    if (
      !format ||
      ![...format[1].mimeTypes, ...GENERIC_TYPES].includes(mimeType)
    ) {
      throw new ApiException(
        HttpStatus.UNSUPPORTED_MEDIA_TYPE,
        'unsupported_media_type',
        'The file type is not supported',
      );
    }
    return {
      file: format[0],
      maxBytes: Number(this.config.get(format[1].maxBytesKey)),
    };
  }
}
