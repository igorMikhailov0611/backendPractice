import { Readable } from 'node:stream';

import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Logger } from '@nestjs/common';

import type { ConfigService } from '@/core/config/config.service';

import {
  isFolderPrefix,
  isWellFormedKey,
  StorageAdapter,
  type StorageDeleteResult,
  type StorageListResult,
  type StorageNotFound,
  type StorageReadResult,
  type StorageUnavailable,
  type StorageWriteResult,
} from './storage.adapter';

type Op = 'read' | 'delete' | 'write' | 'list';

const NOT_FOUND: StorageNotFound = { status: 'not_found' };
const UNAVAILABLE: StorageUnavailable = { status: 'unavailable' };

/**
 * The SDK's defaults are NO timeouts: a store that accepts the connection and then hangs would hold
 * every photo request (and its socket) forever. These turn a hung store into a fast 503.
 * - connectionTimeout: TCP connect. A healthy store in the same network answers in milliseconds.
 * - socketTimeout: no byte in either direction for this long → abort. It is an IDLE timeout, so a
 *   large photo that keeps streaming is never cut off; a stalled one is.
 * - maxAttempts 2: one retry for a transient blip. The SDK default (3) multiplies the wait on an outage.
 */
export const S3_CONNECTION_TIMEOUT_MS = 1000;
export const S3_SOCKET_TIMEOUT_MS = 5000;
export const S3_MAX_ATTEMPTS = 2;

/** Builds the client from config (StorageModule, STORAGE_DRIVER=s3). Config is already Joi-validated. */
export function createS3Client(config: ConfigService): S3Client {
  const accessKeyId = config.get('S3_ACCESS_KEY_ID');
  return new S3Client({
    region: config.get('S3_REGION'),
    // `|| undefined`: unset means "AWS itself"; the SDK then derives the endpoint from the region.
    endpoint: config.get('S3_ENDPOINT') || undefined,
    // ConfigService.get() is typed string; Joi has already turned "true"/"false" into a boolean.
    forcePathStyle: String(config.get('S3_FORCE_PATH_STYLE')) === 'true',
    // No keys → undefined → the SDK's default chain (env, profile, IAM role). Joi pairs the two keys.
    credentials: accessKeyId
      ? {
          accessKeyId,
          secretAccessKey: config.get('S3_SECRET_ACCESS_KEY'),
        }
      : undefined,
    maxAttempts: S3_MAX_ATTEMPTS,
    requestHandler: {
      connectionTimeout: S3_CONNECTION_TIMEOUT_MS,
      socketTimeout: S3_SOCKET_TIMEOUT_MS,
    },
  });
}

/**
 * `StorageAdapter` on any S3-compatible object store (spec §1 `s3-storage`: production; viewing doc
 * 1.3.4: "suitable for several API instances"). The key is the object key inside one bucket.
 *
 * Same contract as LocalStorageAdapter (storage-adapter.contract.ts runs against both), except
 * `delete` of a missing key: S3's DeleteObject is idempotent and answers 204 either way, so this
 * driver reports `deleted`. Callers (the future cleanup worker) must treat `deleted` and
 * `not_found` alike: "the object is not there any more".
 *
 * Never logged: the key, the bucket, the endpoint, the error message (S3 messages and SDK errors can
 * carry the key, the bucket or the request URL). Only the error NAME, which is a fixed S3 code.
 */
export class S3StorageAdapter extends StorageAdapter {
  private readonly logger = new Logger(S3StorageAdapter.name);

  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {
    super();
  }

  async read(key: string): Promise<StorageReadResult> {
    if (!this.accepts(key, 'read')) return NOT_FOUND;

    try {
      const out = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      // In Node the body is an http.IncomingMessage (a Readable). Anything else means a different
      // runtime or a broken response: we could not stream it, so the storage "failed".
      if (!(out.Body instanceof Readable) || out.ContentLength === undefined) {
        // Release the socket: an unread body keeps the connection busy until the server gives up.
        (out.Body as Readable | undefined)?.destroy?.();
        this.logger.warn(`storage.error driver=s3 op=read code=bad_response`);
        return UNAVAILABLE;
      }
      return { status: 'found', stream: out.Body, size: out.ContentLength };
    } catch (error) {
      return this.failure('read', error);
    }
  }

  async delete(key: string): Promise<StorageDeleteResult> {
    if (!this.accepts(key, 'delete')) return NOT_FOUND;

    try {
      await this.client.send(
        new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return { status: 'deleted' };
    } catch (error) {
      return this.failure('delete', error);
    }
  }

  /**
   * PutObject is atomic on S3: readers see the old state or the complete new object, never a part.
   * `ContentType` is stored with the object, so a direct download is never sniffed as HTML.
   */
  async write(
    key: string,
    bytes: Buffer,
    contentType: string,
  ): Promise<StorageWriteResult> {
    if (!this.accepts(key, 'write')) return UNAVAILABLE;

    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: bytes,
          ContentType: contentType,
          ContentLength: bytes.length,
        }),
      );
      return { status: 'written' };
    } catch (error) {
      this.logFailure('write', error);
      return UNAVAILABLE;
    }
  }

  /**
   * ListObjectsV2 pages through at most 1000 keys per call; `ContinuationToken` fetches the next page.
   * `LastModified` is the time of the last PUT (S3 objects are immutable, so it never moves later).
   */
  async listOlderThan(
    prefix: string,
    cutoff: Date,
  ): Promise<StorageListResult> {
    if (!isFolderPrefix(prefix)) {
      this.logger.warn(`storage.invalid_key driver=s3 op=list`);
      return UNAVAILABLE;
    }

    const keys: string[] = [];
    let token: string | undefined;
    try {
      do {
        const page = await this.client.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: prefix,
            ContinuationToken: token,
          }),
        );
        for (const object of page.Contents ?? []) {
          if (
            object.Key &&
            object.LastModified &&
            object.LastModified < cutoff
          ) {
            keys.push(object.Key);
          }
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
      return { status: 'listed', keys };
    } catch (error) {
      this.logFailure('list', error);
      return UNAVAILABLE;
    }
  }

  /** The shared key shape + an audit line for a refused key (same line as the local driver). */
  private accepts(key: string, op: Op): boolean {
    if (isWellFormedKey(key)) return true;
    this.logger.warn(`storage.invalid_key driver=s3 op=${op}`);
    return false;
  }

  /**
   * Maps an SDK error to a result: "there is no such object" (not_found) vs "the storage failed"
   * (unavailable, plus one log line). The caller turns not_found into the 503 `photo_inconsistent`
   * and unavailable into the 503 `storage.unavailable`, so this decides which alarm goes off.
   *
   * What an error looks like (probed against the dev store):
   *   missing key            → name 'NoSuchKey',             $metadata.httpStatusCode 404
   *   missing bucket         → name 'NoSuchBucket',          404
   *   wrong secret           → name 'SignatureDoesNotMatch', 403
   *   no permission          → name 'AccessDenied',          403
   *   store down / timeout   → name e.g. 'AggregateError' / 'TimeoutError', no httpStatusCode
   */
  private failure(
    op: 'read' | 'delete',
    error: unknown,
  ): StorageNotFound | StorageUnavailable {
    // The NAME, not the status: NoSuchBucket is a 404 too, but it means "misconfigured", and AWS
    // answers 403 for a missing key when the policy lacks s3:ListBucket. Only this one name says
    // "this key has no object".
    const name = error instanceof Error ? error.name : undefined;
    if (name === 'NoSuchKey') {
      return NOT_FOUND;
    }
    this.logFailure(op, error);
    return UNAVAILABLE;
  }

  /** The error NAME only: a fixed S3 / SDK code. Never `error.message` (it can carry the key or bucket). */
  private logFailure(op: Op, error: unknown): void {
    const name = error instanceof Error ? error.name : undefined;
    this.logger.warn(
      `storage.error driver=s3 op=${op} code=${name ?? 'unknown'}`,
    );
  }
}
