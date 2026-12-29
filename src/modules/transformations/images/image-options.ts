import { HttpStatus } from '@nestjs/common';

import { ApiException } from '@/core/http/api-exception';
import { hasDuplicateJsonKey } from '@/core/http/duplicate-json-keys';

import type { TransformParams } from '../transformer';
import type { Direction } from '../transformer-registry';
import { IMAGE_MAX_SIDE } from './image-formats';

/** What the JPEG encoder needs, defaults filled in (image doc 1.3.2). */
export type JpegParams = { quality: number; background: string };

/** Requested size of a rendered SVG, in pixels. Neither → its own size. */
export type SvgSizeParams = { width?: number; height?: number };

export const JPEG_DEFAULTS: Readonly<JpegParams> = {
  quality: 85,
  background: '#ffffff',
};

interface OptionRule {
  appliesTo: (direction: Direction) => boolean;
  isValid: (value: unknown) => boolean;
  expected: string;
}

const isIntegerUpTo = (max: number) => (value: unknown) =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= max;

/** A raster source keeps its size: resizing photos is not part of the assignment. */
const SIDE_RULE: OptionRule = {
  appliesTo: ({ source }) => source === 'svg',
  isValid: isIntegerUpTo(IMAGE_MAX_SIDE),
  expected: `an integer from 1 to ${IMAGE_MAX_SIDE}`,
};

const RULES = new Map<string, OptionRule>([
  [
    'quality',
    {
      appliesTo: ({ target }) => target === 'jpeg',
      isValid: isIntegerUpTo(100),
      expected: 'an integer from 1 to 100',
    },
  ],
  [
    'background',
    {
      appliesTo: ({ target }) => target === 'jpeg',
      isValid: (value) =>
        typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value),
      expected: 'a color like #ffffff',
    },
  ],
  ['width', SIDE_RULE],
  ['height', SIDE_RULE],
]);

const badRequest = (message: string) =>
  new ApiException(HttpStatus.BAD_REQUEST, 'bad_request', message);

/**
 * The `options` text field → converter parameters (image doc 1.3.2). An unknown or inapplicable key is
 * refused, not ignored: `quality` for a PNG would otherwise look as if it had worked.
 *
 * The messages never repeat a client's key: only names from RULES are quoted.
 */
export function parseImageOptions(
  raw: string | undefined,
  direction: Direction,
): TransformParams {
  const given = raw === undefined ? {} : parseObject(raw);

  for (const [name, value] of Object.entries(given)) {
    const rule = RULES.get(name);
    if (!rule) throw badRequest('"options" contains an unknown field');
    if (!rule.appliesTo(direction)) {
      throw badRequest(`"${name}" does not apply to this conversion`);
    }
    if (!rule.isValid(value)) {
      throw badRequest(`"${name}" must be ${rule.expected}`);
    }
  }
  return direction.target === 'jpeg' ? { ...JPEG_DEFAULTS, ...given } : given;
}

function parseObject(raw: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw badRequest('"options" must be a JSON object');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw badRequest('"options" must be a JSON object');
  }
  // `JSON.parse` silently keeps the last copy of a repeated key.
  if (hasDuplicateJsonKey(raw)) {
    throw badRequest('"options" repeats a field');
  }
  return value as Record<string, unknown>;
}
