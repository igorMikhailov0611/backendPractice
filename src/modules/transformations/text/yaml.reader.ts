import {
  type Alias,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  type ParsedNode,
  parseDocument,
} from 'yaml';

import { TransformFailure } from '../transformer';
import { readText } from './decode-text';
import { MAX_DEPTH, type TextReader } from './text-document';

const invalid = () => new TransformFailure('invalid_syntax');
const mismatch = () => new TransformFailure('structure_mismatch');

/** The only explicit tags allowed: the plain JSON types, `!!str` and so on. */
const PLAIN_TAGS = new Set(
  ['str', 'int', 'float', 'bool', 'null', 'map', 'seq'].map(
    (name) => `tag:yaml.org,2002:${name}`,
  ),
);

/**
 * Size of the document with every alias written out, in characters plus one per value. An uploaded file
 * cannot reach it without aliases; with them, 1 KB can stand for gigabytes ("billion laughs").
 */
const MAX_EXPANDED_SIZE = 50 * 1024 * 1024;

interface Built {
  value: unknown;
  /** See MAX_EXPANDED_SIZE. */
  size: number;
  /** Levels of containers below this one; -1 for a plain value. */
  height: number;
}

/**
 * YAML 1.2 → tree (text doc "JSON and YAML"). One document, only JSON types: `yes` and `2020-01-01`
 * stay strings.
 *
 * The library only parses. Its own duplicate check compares every key with every other one, which takes
 * minutes on a large flat file, so `uniqueKeys` is off and TreeBuilder does it.
 */
export const yamlReader: TextReader = {
  async read(input) {
    const text = await readText(input);
    try {
      const document = parseDocument(text, {
        schema: 'core',
        intAsBigInt: true,
        uniqueKeys: false,
        // Its messages quote the file, and nobody may see them.
        prettyErrors: false,
      });
      // A second document is an error too. `contents` is null for a file with only comments.
      if (document.errors.length > 0 || document.contents === null) {
        throw invalid();
      }
      // YAML 1.1 reads the same text differently (`yes` = true, `017` = 15): refuse, don't guess.
      if (document.directives.yaml.version !== '1.2') throw invalid();

      const { value } = new TreeBuilder().build(document.contents);
      // Left over: a plain tag that does not fit its value, such as `!!int abc`.
      if (document.warnings.some((w) => w.code === 'TAG_RESOLVE_FAILED')) {
        throw invalid();
      }
      return { kind: 'tree', value };
    } catch (error) {
      if (error instanceof TransformFailure) throw error;
      // The parser ran out of stack.
      if (error instanceof RangeError) throw invalid();
      throw error;
    }
  },
};

/** Parsed nodes → plain values, in one pass, in document order. */
class TreeBuilder {
  /** Finished anchors; `null` while the anchored node itself is still being built. */
  private readonly anchors = new Map<string, Built | null>();

  build(node: ParsedNode | null): Built {
    if (node === null) return { value: null, size: 1, height: -1 };
    if (isAlias(node)) return this.resolve(node.source);

    // Covers `!!js/function`, but also `!!binary`, `!!timestamp` and `!!set`, which the library knows.
    if (node.tag && node.tag !== '!' && !PLAIN_TAGS.has(node.tag)) {
      throw new TransformFailure('unsafe_content');
    }

    if (node.anchor) this.anchors.set(node.anchor, null);
    const built = this.buildContent(node);
    if (node.anchor) this.anchors.set(node.anchor, built);
    return built;
  }

  /** The same object again, not a copy: 1000 aliases of a big list cost nothing here. */
  private resolve(anchor: string): Built {
    const built = this.anchors.get(anchor);
    if (built === undefined) throw invalid(); // no such anchor so far
    if (built === null) throw mismatch(); // it contains itself: endless
    return built;
  }

  private buildContent(node: Exclude<ParsedNode, Alias.Parsed>): Built {
    if (isScalar(node)) {
      const value = toPlain(node.value);
      return {
        value,
        size: typeof value === 'string' ? value.length + 1 : 1,
        height: -1,
      };
    }

    let size = 1;
    let height = 0;
    const add = (child: Built) => {
      size += child.size;
      height = Math.max(height, child.height + 1);
      if (size > MAX_EXPANDED_SIZE) {
        throw new TransformFailure('output_too_large');
      }
      if (height > MAX_DEPTH) throw mismatch();
      return child.value;
    };

    if (isSeq(node)) {
      const value = node.items.map((item) => add(this.build(item)));
      return { value, size, height };
    }
    if (isMap(node)) {
      const entries = new Map<string, unknown>();
      for (const pair of node.items) {
        const key = toKey(add(this.build(pair.key)));
        if (entries.has(key)) throw invalid();
        entries.set(key, add(this.build(pair.value)));
      }
      // Not `object[key] = …`: that would lose a key named `__proto__`.
      return { value: Object.fromEntries(entries), size, height };
    }
    throw mismatch();
  }
}

/** Integers arrive as bigint; only those JS would round stay so. `.inf` and `.nan` fit no target. */
function toPlain(value: unknown): unknown {
  if (typeof value === 'bigint') {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) throw mismatch();
  return value;
}

/** YAML keys may be anything, ours are text: `1:` becomes "1". A list or null has no obvious name. */
function toKey(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'bigint':
    case 'boolean':
      return String(value);
    default:
      throw mismatch();
  }
}
