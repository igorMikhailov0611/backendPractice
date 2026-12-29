import { IMAGE_DIRECTIONS } from './image-formats';
import { parseImageOptions as parse } from './image-options';

/** `source` matters for the size, `target` for quality and background. */
const parseImageOptions = (
  raw: string | undefined,
  target: string,
  source = target === 'jpeg' ? 'png' : 'jpeg',
) =>
  parse(
    raw,
    IMAGE_DIRECTIONS.find((d) => d.source === source && d.target === target)!,
  );

describe('parseImageOptions (image doc 1.3.2)', () => {
  it('JPEG: defaults for whatever is not given', () => {
    const defaults = { quality: 85, background: '#ffffff' };
    expect(parseImageOptions(undefined, 'jpeg')).toEqual(defaults);
    expect(parseImageOptions('{}', 'jpeg')).toEqual(defaults);
    expect(parseImageOptions('{"quality":1}', 'jpeg')).toEqual({
      ...defaults,
      quality: 1,
    });
    expect(
      parseImageOptions('{"quality":100,"background":"#00FFaa"}', 'jpeg'),
    ).toEqual({ quality: 100, background: '#00FFaa' });
  });

  it('PNG: nothing to set', () => {
    expect(parseImageOptions(undefined, 'png')).toEqual({});
    expect(parseImageOptions('{}', 'png')).toEqual({});
  });

  it.each([
    ['an empty string', ''],
    ['broken JSON', '{"quality":'],
    ['an array', '[]'],
    ['null', 'null'],
    ['a number', '85'],
    ['an unknown field', '{"blur":1}'],
    ['a name every object inherits', '{"toString":1}'],
    ['__proto__', '{"__proto__":{"quality":1}}'],
    ['a repeated field', '{"quality":1,"quality":2}'],
    ['quality 0', '{"quality":0}'],
    ['quality 101', '{"quality":101}'],
    ['a fraction', '{"quality":1.5}'],
    ['quality as a string', '{"quality":"85"}'],
    ['quality null', '{"quality":null}'],
    ['a color name', '{"background":"white"}'],
    ['a short color', '{"background":"#fff"}'],
    ['a color with alpha', '{"background":"#ffffff00"}'],
    ['a color with a line break', '{"background":"#ffffff\\n"}'],
    ['width for a raster source', '{"width":10}'],
    ['height for a raster source', '{"height":10}'],
  ])('%s → 400', (_name, raw) => {
    expect(() => parseImageOptions(raw, 'jpeg')).toThrow(
      expect.objectContaining({ status: 400 }) as Error,
    );
  });

  it.each(['{"quality":85}', '{"background":"#ffffff"}'])(
    '%s does not apply to PNG → 400',
    (raw) => {
      expect(() => parseImageOptions(raw, 'png')).toThrow('does not apply');
    },
  );

  describe('SVG source: width and height', () => {
    it('either, both or none, next to the JPEG options', () => {
      expect(parseImageOptions(undefined, 'png', 'svg')).toEqual({});
      expect(
        parseImageOptions('{"width":1,"height":4096}', 'png', 'svg'),
      ).toEqual({ width: 1, height: 4096 });
      expect(parseImageOptions('{"height":7}', 'jpeg', 'svg')).toEqual({
        quality: 85,
        background: '#ffffff',
        height: 7,
      });
    });

    it.each(['0', '4097', '-1', '1.5', '"100"', 'null', '1e9'])(
      '%s → 400',
      (value) => {
        for (const side of ['width', 'height']) {
          expect(() =>
            parseImageOptions(`{"${side}":${value}}`, 'png', 'svg'),
          ).toThrow(`"${side}" must be an integer from 1 to 4096`);
        }
      },
    );

    it('quality still needs a JPEG result', () => {
      expect(() => parseImageOptions('{"quality":85}', 'png', 'svg')).toThrow(
        'does not apply',
      );
    });
  });
});
