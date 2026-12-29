/* eslint-disable @typescript-eslint/no-require-imports --
   `require` inside a function loads a library only when a job needs it, so a CSV job never pays for the
   start-up time of the others. `import()` would do the same, but not under Jest or ts-node here. */
import type { TextReader, TextWriter } from '../text/text-document';
import type { Transformer } from '../transformer';
import type { TransformerLoader } from './child-runtime';

const TEXT_READERS: Readonly<Record<string, () => TextReader>> = {
  csv: () =>
    (require('../text/csv.reader') as typeof import('../text/csv.reader'))
      .csvReader,
  json: () =>
    (require('../text/json.reader') as typeof import('../text/json.reader'))
      .jsonReader,
  xml: () =>
    (require('../text/xml.reader') as typeof import('../text/xml.reader'))
      .xmlReader,
  yaml: () =>
    (require('../text/yaml.reader') as typeof import('../text/yaml.reader'))
      .yamlReader,
};

const TEXT_WRITERS: Readonly<Record<string, () => TextWriter>> = {
  csv: () =>
    (require('../text/csv.writer') as typeof import('../text/csv.writer'))
      .csvWriter,
  json: () =>
    (require('../text/json.writer') as typeof import('../text/json.writer'))
      .jsonWriter,
  xml: () =>
    (require('../text/xml.writer') as typeof import('../text/xml.writer'))
      .xmlWriter,
  yaml: () =>
    (require('../text/yaml.writer') as typeof import('../text/yaml.writer'))
      .yamlWriter,
};

const loadRaster = () =>
  (
    require('../images/raster.transformer') as typeof import('../images/raster.transformer')
  ).rasterTransformer;

const loadSvg = () =>
  (
    require('../images/svg.transformer') as typeof import('../images/svg.transformer')
  ).svgTransformer;

/** Images have no shared document model: a whole pair maps to one converter. */
const IMAGE_TRANSFORMERS: Readonly<Record<string, () => Transformer>> = {
  'png:jpeg': () => loadRaster()('png', 'jpeg'),
  'jpeg:png': () => loadRaster()('jpeg', 'png'),
  'svg:png': () => loadSvg()('png'),
  'svg:jpeg': () => loadSvg()('jpeg'),
};

/** Pair → converter, child process only. Any text reader works with any writer through TextDocument. */
export const loadTransformer: TransformerLoader = (source, target) => {
  const image = IMAGE_TRANSFORMERS[`${source}:${target}`];
  if (image) return image();

  const reader = TEXT_READERS[source]?.();
  const writer = TEXT_WRITERS[target]?.();
  if (!reader || !writer) return undefined;
  return {
    async transform(input, _params, output) {
      await writer.write(await reader.read(input), output);
    },
  };
};
