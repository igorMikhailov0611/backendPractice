import { HttpStatus, Injectable } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { ApiException } from '@/core/http/api-exception';
import type { DeclaredFile } from '@/core/http/multipart-upload';

import type { AcceptedUpload, UploadRules } from '../transformations.service';
import type { TransformParams } from '../transformer';
import type { Direction } from '../transformer-registry';
import { IMAGE_SOURCES } from './image-formats';
import { parseImageOptions } from './image-options';

/**
 * Which files and options `/api/images/convert` takes. Extension and declared type must agree here; the
 * child then compares them with the real content.
 */
@Injectable()
export class ImageUploadRules implements UploadRules {
  readonly type = 'image';

  constructor(private readonly config: ConfigService) {}

  accept({ extension, mimeType }: DeclaredFile): AcceptedUpload {
    const source = Object.entries(IMAGE_SOURCES).find(
      ([, { extensions, mimeTypes }]) =>
        extensions.includes(extension) && mimeTypes.includes(mimeType),
    );
    if (!source) {
      throw new ApiException(
        HttpStatus.UNSUPPORTED_MEDIA_TYPE,
        'unsupported_media_type',
        'The file type is not supported',
      );
    }
    return {
      file: source[0],
      maxBytes: Number(this.config.get(source[1].maxBytesKey)),
    };
  }

  parseOptions(raw: string | undefined, direction: Direction): TransformParams {
    return parseImageOptions(raw, direction);
  }
}
