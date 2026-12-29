import type { Config } from '@/core/config/config.types';

import type { Direction } from '../transformer-registry';

interface TextFormat {
  extensions: readonly string[];
  /** Declared types accepted for this format, besides GENERIC_TYPES. */
  mimeTypes: readonly string[];
  contentType: string;
  maxBytesKey: keyof Config;
}

/**
 * The text formats of `/api/convert`, in the order `/formats` lists them. Adding one here opens every
 * direction to and from it; its reader and writer go into `transformer-loader.ts`.
 */
export const TEXT_FORMATS: Readonly<Record<string, TextFormat>> = {
  csv: {
    extensions: ['csv'],
    // Windows browsers with Excel installed declare a .csv as application/vnd.ms-excel.
    mimeTypes: ['text/csv', 'application/csv', 'application/vnd.ms-excel'],
    contentType: 'text/csv; charset=utf-8',
    maxBytesKey: 'TRANSFORM_MAX_INPUT_BYTES_CSV',
  },
  json: {
    extensions: ['json'],
    mimeTypes: ['application/json', 'text/json'],
    contentType: 'application/json; charset=utf-8',
    maxBytesKey: 'TRANSFORM_MAX_INPUT_BYTES_JSON',
  },
  xml: {
    extensions: ['xml'],
    mimeTypes: ['application/xml', 'text/xml'],
    contentType: 'application/xml; charset=utf-8',
    maxBytesKey: 'TRANSFORM_MAX_INPUT_BYTES_XML',
  },
  yaml: {
    extensions: ['yaml', 'yml'],
    // The first is the registered one (RFC 9512); the others are older and still common.
    mimeTypes: [
      'application/yaml',
      'application/x-yaml',
      'text/yaml',
      'text/x-yaml',
      'text/vnd.yaml',
    ],
    contentType: 'application/yaml; charset=utf-8',
    maxBytesKey: 'TRANSFORM_MAX_INPUT_BYTES_YAML',
  },
};

/** What clients send when they don't know better. The content is checked by the parser either way. */
export const GENERIC_TYPES: readonly string[] = [
  'text/plain',
  'application/octet-stream',
];

/** Every format to every OTHER format. */
export const TEXT_DIRECTIONS: readonly Direction[] = Object.keys(
  TEXT_FORMATS,
).flatMap((source) =>
  Object.keys(TEXT_FORMATS)
    .filter((target) => target !== source)
    .map((target) => ({
      type: 'file' as const,
      source,
      target,
      contentType: TEXT_FORMATS[target].contentType,
      extension: target,
    })),
);
