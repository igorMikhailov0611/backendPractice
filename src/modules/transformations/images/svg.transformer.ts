import { type RenderedImage, Resvg } from '@resvg/resvg-js';
import sharp from 'sharp';

import { TransformFailure, type Transformer } from '../transformer';
import { encodeAs } from './encode-image';
import type { ImageTarget } from './image-formats';
import type { JpegParams, SvgSizeParams } from './image-options';
import { sanitizeSvg } from './svg-sanitizer';
import { layOutSvg, type SvgLayout } from './svg-size';

/**
 * SVG → PNG / JPEG (image doc 1.2). Runs in the child process only.
 *
 * check and rebuild (svg-sanitizer) → size (svg-size) → pixels (resvg) → file (sharp). resvg has no
 * network code, and it only ever sees the rebuilt SVG, never the upload.
 */
export const svgTransformer = (target: ImageTarget): Transformer => ({
  async transform(input, params, output) {
    let layout: SvgLayout | undefined;
    const svg = await sanitizeSvg(input, (root) => {
      layout = layOutSvg(root, params as SvgSizeParams);
    });
    const { canvas, drawing } = layout!; // set with the root, and there is no SVG without a root

    const rendered = render(svg);
    const image = sharp(rendered.pixels, {
      raw: {
        width: rendered.width,
        height: rendered.height,
        channels: 4,
        // resvg has already multiplied the colors by their alpha. Unsaid, soft edges would come out dark.
        premultiplied: true,
      },
    });

    // Centered; an odd pixel goes to the right and the bottom.
    const left = Math.floor((canvas.width - drawing.width) / 2);
    const top = Math.floor((canvas.height - drawing.height) / 2);
    image.extend({
      left,
      top,
      right: canvas.width - drawing.width - left,
      bottom: canvas.height - drawing.height - top,
      // sharp flattens BEFORE it extends, so for a JPEG the margin needs the background itself.
      background:
        target === 'jpeg'
          ? (params as JpegParams).background
          : { r: 0, g: 0, b: 0, alpha: 0 },
    });

    const { data, info } = await encodeAs(image, target, params).toBuffer({
      resolveWithObject: true,
    });
    output.end(data);
    return { width: info.width, height: info.height };
  },
});

function render(svg: string): RenderedImage {
  try {
    return new Resvg(svg, {
      // Text needs the fonts installed on the server. Reading them all takes about 100 ms, so only when
      // there is text: the sanitizer writes the tag in exactly this form.
      font: { loadSystemFonts: svg.includes('<text') },
      logLevel: 'off',
    }).render();
  } catch {
    // Library messages can quote the file; they stay here.
    throw new TransformFailure('invalid_image');
  }
}
