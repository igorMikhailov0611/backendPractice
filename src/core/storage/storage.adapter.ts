import type { Readable } from 'node:stream';

/** The object exists: its bytes, to be streamed to the client without buffering the whole file. */
export interface StorageFound {
  status: 'found';
  stream: Readable;
  /** Bytes, for `Content-Length`. */
  size: number;
}

/** Nothing is stored under this key (or the key cannot address anything inside the storage). */
export interface StorageNotFound {
  status: 'not_found';
}

/** The storage itself failed (permissions, disk, network, credentials). Says nothing about the key. */
export interface StorageUnavailable {
  status: 'unavailable';
}

export type StorageReadResult =
  | StorageFound
  | StorageNotFound
  | StorageUnavailable;

export type StorageDeleteResult =
  | { status: 'deleted' }
  | StorageNotFound
  | StorageUnavailable;

/**
 * The key shape every driver accepts (the first layer of `resolveKey`, now shared). Keys come from
 * our own DB, but a bad row must address nothing, on any driver, so the contract is the same:
 * - not empty, not absolute (`/x`), no backslash (a separator on Windows), no NUL (ends a C string);
 * - no `..` SEGMENT. On disk it would climb out of the root; on S3 it is a different key that some
 *   stores normalize and others refuse (400). Either way, one object has exactly one spelling.
 *   `a..b.webp` is a normal name and passes.
 */
export function isWellFormedKey(key: string): boolean {
  return (
    key !== '' &&
    !key.startsWith('/') &&
    !key.includes('\\') &&
    !key.includes('\0') &&
    !key.split('/').includes('..')
  );
}

/**
 * The photo storage boundary (viewing doc 1.3.4): `read(key)` and `delete(key)` with unambiguous
 * results. Callers never see a path, a bucket, a driver error or its message, so the implementation
 * (local disk now, S3 later) can change without touching the HTTP contract or the schema.
 *
 * An abstract class, not an interface: interfaces are erased at runtime, a class is not, so this
 * is both the type AND the Nest DI token (`constructor(private readonly storage: StorageAdapter)`).
 *
 * Implementations never throw for an expected outcome; they return a result. They must not log the
 * key, the path or a raw driver message (Node fs messages contain the full path).
 */
export abstract class StorageAdapter {
  abstract read(key: string): Promise<StorageReadResult>;
  abstract delete(key: string): Promise<StorageDeleteResult>;
}
