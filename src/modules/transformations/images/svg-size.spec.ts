import type { SvgSizeParams } from './image-options';
import { layOutSvg } from './svg-size';

const layOut = (
  attributes: Record<string, string>,
  options: SvgSizeParams = {},
) => {
  const root = new Map(Object.entries(attributes));
  return { ...layOutSvg(root, options), root: Object.fromEntries(root) };
};
const canvasOf = (
  attributes: Record<string, string>,
  options?: SvgSizeParams,
) => {
  const { canvas } = layOut(attributes, options);
  return [canvas.width, canvas.height];
};

describe('layOutSvg (image doc 1.3.2)', () => {
  describe('no options: the size of the SVG itself', () => {
    it.each<[string, Record<string, string>, number[]]>([
      ['width and height', { width: '30', height: '20' }, [30, 20]],
      ['units', { width: '1in', height: '2.54CM' }, [96, 96]],
      ['points and picas', { width: '72pt', height: ' 6pc ' }, [96, 96]],
      ['an exponent', { width: '3e1', height: '.2e2px' }, [30, 20]],
      ['fractions are rounded', { width: '10.4', height: '10.6' }, [10, 11]],
      ['never less than a pixel', { width: '9', height: '0.1' }, [9, 1]],
      [
        'attributes before viewBox',
        { width: '9', height: '8', viewBox: '0 0 30 20' },
        [9, 8],
      ],
      ['only a viewBox', { viewBox: '-5,-5, 30 20' }, [30, 20]],
      ['viewBox + width', { viewBox: '0 0 30 20', width: '60' }, [60, 40]],
      ['viewBox + height', { viewBox: '0 0 30 20', height: '60' }, [90, 60]],
      [
        'percent',
        { viewBox: '0 0 30 20', width: '100%', height: '100%' },
        [30, 20],
      ],
      ['em', { viewBox: '0 0 24 24', width: '1em', height: '1em' }, [24, 24]],
    ])('%s', (_name, attributes, expected) => {
      expect(canvasOf(attributes)).toEqual(expected);
    });

    it.each<[string, Record<string, string>]>([
      ['nothing at all', {}],
      ['only one side', { width: '30' }],
      ['percent', { width: '50%', height: '50%' }],
      ['zero', { width: '0', height: '10' }],
      ['negative', { width: '-5', height: '10' }],
      ['words', { width: 'auto', height: 'auto' }],
      ['an empty viewBox', { viewBox: '0 0 0 0' }],
      ['a short viewBox', { viewBox: '0 0 10' }],
      ['a long viewBox', { viewBox: '0 0 10 10 10' }],
      ['a broken viewBox', { viewBox: 'a b c d' }],
    ])('%s → 1024×1024', (_name, attributes) => {
      expect(canvasOf(attributes)).toEqual([1024, 1024]);
    });
  });

  describe('options', () => {
    const own = { width: '30', height: '20' };

    it('one side keeps the ratio', () => {
      expect(canvasOf(own, { width: 60 })).toEqual([60, 40]);
      expect(canvasOf(own, { height: 60 })).toEqual([90, 60]);
      expect(canvasOf({}, { width: 60 })).toEqual([60, 60]);
    });

    it('both sides give that canvas; the drawing keeps its ratio inside', () => {
      expect(layOut(own, { width: 100, height: 100 })).toMatchObject({
        canvas: { width: 100, height: 100 },
        drawing: { width: 100, height: 67 },
      });
      expect(layOut(own, { width: 300, height: 20 })).toMatchObject({
        canvas: { width: 300, height: 20 },
        drawing: { width: 30, height: 20 },
      });
    });

    it('make an SVG that is too large on its own acceptable', () => {
      const huge = { width: '1e9', height: '1e9' };
      expect(canvasOf(huge, { width: 50 })).toEqual([50, 50]);
      expect(canvasOf(huge, { width: 50, height: 20 })).toEqual([50, 20]);
    });
  });

  it.each<[string, Record<string, string>, SvgSizeParams]>([
    ['too wide', { width: '4097', height: '1' }, {}],
    ['too high', { viewBox: '0 0 1 4097' }, {}],
    ['absurd', { width: '1e300', height: '1e300' }, {}],
    ['the side that follows', { viewBox: '0 0 1 2' }, { width: 4096 }],
    ['an extreme ratio', { width: '1e-300', height: '1e300' }, { width: 1 }],
  ])('%s → invalid_dimensions', (_name, attributes, options) => {
    expect(() => layOut(attributes, options)).toThrow(
      expect.objectContaining({ code: 'invalid_dimensions' }) as Error,
    );
  });

  it('exactly 4096×4096 is allowed', () => {
    expect(canvasOf({ width: '4096', height: '4096' })).toEqual([4096, 4096]);
  });

  describe('what is written into the root', () => {
    it('no viewBox: one is added, or the drawing would not scale', () => {
      expect(
        layOut({ width: '30', height: '20', fill: 'red' }, { width: 60 }).root,
      ).toEqual({
        width: '60',
        height: '40',
        fill: 'red',
        viewBox: '0 0 30 20',
        preserveAspectRatio: 'none',
      });
    });

    it('a viewBox of another shape keeps the alignment its author chose', () => {
      expect(
        layOut({
          width: '30',
          height: '30',
          viewBox: '0 0 30 20',
          preserveAspectRatio: 'xMinYMin',
        }).root,
      ).toMatchObject({
        viewBox: '0 0 30 20',
        preserveAspectRatio: 'xMinYMin',
      });
    });
  });
});
