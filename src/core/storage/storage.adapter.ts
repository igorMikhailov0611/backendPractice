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
