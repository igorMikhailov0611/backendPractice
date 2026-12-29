import { TransformFailure } from '../transformer';
import { IMAGE_MAX_SIDE } from './image-formats';
import type { SvgSizeParams } from './image-options';

export interface Size {
  width: number;
  height: number;
}

/** Whole pixels. `drawing` always fits inside `canvas`; the rest is empty margin. */
export interface SvgLayout {
  canvas: Size;
  drawing: Size;
}

/** Image doc 1.3.2: "If that size is absent, 1024×1024 is used." */
const DEFAULT_SIDE = 1024;

/** CSS units in pixels. `em` and `%` depend on a surrounding page, and a file has none: no size. */
const PIXELS_PER_UNIT = new Map([
  ['', 1],
  ['px', 1],
  ['in', 96],
  ['cm', 96 / 2.54],
  ['mm', 96 / 25.4],
  ['q', 96 / 101.6],
  ['pt', 96 / 72],
  ['pc', 16],
]);
const LENGTH = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)([a-z]*)$/i;

/**
 * Decides the size of the result and writes it into the root element (image doc 1.3.2). Called before
 * anything is drawn: the renderer allocates width × height × 4 bytes, and dies on an absurd size.
 *
 * @param root attributes of the outermost `<svg>`; changed in place.
 */
export function layOutSvg(
  root: Map<string, string>,
  options: SvgSizeParams,
): SvgLayout {
  const viewBox = parseViewBox(root.get('viewBox'));
  const own = ownSize(root, viewBox);
  const layout = fit(own, options);

  root.set('width', String(layout.drawing.width));
  root.set('height', String(layout.drawing.height));
  if (!viewBox) {
    // Without it, a new width would show more empty space around the drawing, not a larger drawing.
    root.set('viewBox', `0 0 ${own.width} ${own.height}`);
  }
  if (!viewBox || sameRatio(viewBox, own)) {
    // The drawing fills its box anyway. Whole pixels change the ratio a little (341.33 → 341), and this
    // spreads the difference, where the default would leave a thin transparent line at the edge.
    root.set('preserveAspectRatio', 'none');
  }
  return layout;
}

/** Both attributes → those. Otherwise the `viewBox`, with at most one side given. Otherwise the default. */
function ownSize(root: Map<string, string>, viewBox: Size | undefined): Size {
  const width = parseLength(root.get('width'));
  const height = parseLength(root.get('height'));
  if (width && height) return { width, height };
  if (!viewBox) return { width: DEFAULT_SIDE, height: DEFAULT_SIDE };

  const ratio = viewBox.width / viewBox.height;
  if (width) return { width, height: width / ratio };
  if (height) return { width: height * ratio, height };
  return viewBox;
}

function fit(own: Size, { width, height }: SvgSizeParams): SvgLayout {
  const ratio = own.width / own.height;

  if (width && height) {
    // The largest drawing with its own ratio that fits the requested canvas.
    const drawing =
      width / height > ratio
        ? { width: height * ratio, height }
        : { width, height: width / ratio };
    return { canvas: { width, height }, drawing: wholePixels(drawing) };
  }

  let size = own;
  if (width) size = { width, height: width / ratio };
  else if (height) size = { width: height * ratio, height };
  const whole = wholePixels(size);
  return { canvas: whole, drawing: whole };
}

/** Each side ≤ 4096 also keeps the total within 16,777,216 = 4096². */
function wholePixels({ width, height }: Size): Size {
  const size = {
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
  };
  if (Math.max(size.width, size.height) > IMAGE_MAX_SIDE) {
    throw new TransformFailure('invalid_dimensions');
  }
  return size;
}

/** @returns undefined for anything that gives no size: missing, `50%`, `auto`, zero, negative. */
function parseLength(value: string | undefined): number | undefined {
  const [, number, unit] = LENGTH.exec(value?.trim() ?? '') ?? [];
  if (number === undefined) return undefined;
  const pixels =
    Number(number) * (PIXELS_PER_UNIT.get(unit.toLowerCase()) ?? NaN);
  return isUsable(pixels) ? pixels : undefined;
}

/** `min-x min-y width height`. Only the size matters here; the original text stays in the file. */
function parseViewBox(value: string | undefined): Size | undefined {
  const numbers = (value ?? '')
    .trim()
    .split(/[\s,]+/, 5)
    .map(Number);
  if (numbers.length !== 4 || !numbers.every(Number.isFinite)) return undefined;
  const [, , width, height] = numbers;
  return isUsable(width) && isUsable(height) ? { width, height } : undefined;
}

const isUsable = (side: number) => Number.isFinite(side) && side > 0;

const sameRatio = (a: Size, b: Size) =>
  Math.abs((a.width * b.height) / (a.height * b.width) - 1) < 0.001;
