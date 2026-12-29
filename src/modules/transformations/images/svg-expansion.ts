import { TransformFailure } from '../transformer';

/** Counted after every `<use>` is replaced by a copy of its target. Large maps have tens of thousands. */
export const SVG_MAX_ELEMENTS = 100_000;
/** Nesting, also counted after expansion. Renderers are recursive: too deep would crash them. */
export const SVG_MAX_DEPTH = 256;

/** One element that will be rendered. */
export interface SvgNode {
  children: SvgNode[];
  /** For `<use>`: the id it copies. */
  copies?: string;
}

interface Size {
  elements: number;
  depth: number;
}

const unsafe = () => new TransformFailure('unsafe_content');

/**
 * Refuses an SVG that is small as a file and huge once drawn: ten `<use>` of a group with ten `<use>` of
 * a group with ten… is 10^n elements ("billion laughs" without entities).
 *
 * The total is calculated, never built: each element is measured once and the result remembered, so the
 * check itself takes linear time whatever the total is.
 */
export function assertBoundedExpansion(
  root: SvgNode,
  byId: ReadonlyMap<string, SvgNode>,
): void {
  const measured = new Map<SvgNode, Size | 'in progress'>();

  const measure = (node: SvgNode, level: number): Size => {
    const known = measured.get(node);
    // Met again before it was finished: it contains itself. SVG calls that an error.
    if (known === 'in progress' || level > SVG_MAX_DEPTH) throw unsafe();
    if (known) return known;
    measured.set(node, 'in progress');

    const copied =
      node.copies === undefined ? undefined : byId.get(node.copies);
    const size: Size = { elements: 1, depth: 1 };
    for (const part of copied ? [...node.children, copied] : node.children) {
      const { elements, depth } = measure(part, level + 1);
      size.elements += elements;
      size.depth = Math.max(size.depth, depth + 1);
    }
    // At every level, so the sum never grows past what a number holds. `depth` again, besides `level`:
    // a target measured earlier returns at once, and its own depth would go unnoticed.
    if (size.elements > SVG_MAX_ELEMENTS || size.depth > SVG_MAX_DEPTH) {
      throw unsafe();
    }
    measured.set(node, size);
    return size;
  };

  measure(root, 1);
}
