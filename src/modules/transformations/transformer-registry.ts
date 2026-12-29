/** `file` = `/api/convert`, `image` = `/api/images/convert`. Also the `type` column of the history. */
export type DirectionType = 'file' | 'image';

/** One supported conversion and what its result is served as. */
export interface Direction {
  type: DirectionType;
  source: string;
  target: string;
  contentType: string;
  /** Extension of the downloaded `converted.<extension>`. */
  extension: string;
}

/** One line of the `/formats` answer (text doc 1.3.3, image doc 1.3.4). */
export interface FormatTargets {
  source: string;
  target: string[];
}

/**
 * Which conversions exist (common doc "Registry"). Facts only, no converter code: the API process
 * decides and answers from here, and only a child process loads a parsing library.
 *
 * The `/formats` lists are built from the same data that accepts requests, so they cannot promise a
 * direction the server would refuse.
 */
export class TransformerRegistry {
  constructor(private readonly directions: readonly Direction[]) {
    const seen = new Set<string>();
    for (const { type, source, target } of directions) {
      const key = `${type}:${source}:${target}`;
      // "One transformer is registered for each direction" (1.1): a wiring mistake, stop the boot.
      if (seen.has(key)) throw new Error(`Duplicate direction ${key}`);
      seen.add(key);
    }
  }

  find(
    type: DirectionType,
    source: string,
    target: string,
  ): Direction | undefined {
    return this.directions.find(
      (d) => d.type === type && d.source === source && d.target === target,
    );
  }

  /** Grouped by source, in registration order. */
  formats(type: DirectionType): FormatTargets[] {
    const bySource = new Map<string, string[]>();
    for (const direction of this.directions) {
      if (direction.type !== type) continue;
      const targets = bySource.get(direction.source) ?? [];
      targets.push(direction.target);
      bySource.set(direction.source, targets);
    }
    return [...bySource].map(([source, target]) => ({ source, target }));
  }
}
