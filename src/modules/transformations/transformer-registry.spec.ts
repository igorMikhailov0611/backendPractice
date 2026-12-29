import { transformErrorResponse } from './transform-error-response';
import { TRANSFORM_ERROR_CODES } from './transformer';
import {
  type Direction,
  type DirectionType,
  TransformerRegistry,
} from './transformer-registry';

const direction = (
  type: DirectionType,
  source: string,
  target: string,
): Direction => ({
  type,
  source,
  target,
  contentType: 'x/y',
  extension: target,
});

describe('TransformerRegistry', () => {
  const registry = new TransformerRegistry([
    direction('file', 'csv', 'json'),
    direction('image', 'png', 'jpeg'),
    direction('file', 'json', 'csv'),
    direction('file', 'csv', 'xml'),
  ]);

  it('finds a pair only within its own type', () => {
    expect(registry.find('file', 'csv', 'xml')).toMatchObject({
      extension: 'xml',
    });
    expect(registry.find('image', 'csv', 'xml')).toBeUndefined();
    expect(registry.find('file', 'xml', 'csv')).toBeUndefined();
  });

  it('lists targets grouped by source, per type', () => {
    expect(registry.formats('file')).toEqual([
      { source: 'csv', target: ['json', 'xml'] },
      { source: 'json', target: ['csv'] },
    ]);
    expect(registry.formats('image')).toEqual([
      { source: 'png', target: ['jpeg'] },
    ]);
  });

  it('the same pair registered twice stops the boot', () => {
    expect(
      () =>
        new TransformerRegistry([
          direction('file', 'csv', 'json'),
          direction('file', 'csv', 'json'),
        ]),
    ).toThrow('Duplicate direction file:csv:json');
  });
});

describe('transformErrorResponse (common doc 1.4)', () => {
  it.each([
    [400, 'invalid_syntax'],
    [400, 'invalid_encoding'],
    [400, 'structure_mismatch'],
    [400, 'unsafe_content'],
    [400, 'invalid_image'],
    [400, 'invalid_dimensions'],
    [415, 'content_mismatch'],
    [413, 'output_too_large'],
    [504, 'timeout'],
    [503, 'engine_busy'],
    [503, 'engine_failed'],
  ] as const)('%i for %s', (status, code) => {
    expect(transformErrorResponse(code).getStatus()).toBe(status);
  });

  it('every code fits the history column (CHK_transformations_error_code)', () => {
    for (const code of TRANSFORM_ERROR_CODES) {
      expect(code).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
    }
  });
});
