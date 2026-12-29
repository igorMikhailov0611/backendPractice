import { HttpStatus } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';

import type { CursorKeyRing } from '@/core/config/config.validation';
import { ApiException } from '@/core/http/api-exception';

export const LIST_SORTS = ['createdAt', 'id'] as const;
export type ListSort = (typeof LIST_SORTS)[number];

export const LIST_ORDERS = ['asc', 'desc'] as const;
export type ListOrder = (typeof LIST_ORDERS)[number];

/** What every list has. A list adds its own filters and puts them into `canonicalQuery`. */
export interface CursorQuery {
  sort: ListSort;
  order: ListOrder;
}

/** What makes one list's cursors useless for every other list. */
export interface CursorPurpose<Q extends CursorQuery> {
  /**
   * Domain prefixes (listing doc 1.3.2): one key serves several purposes, so a queryTag can never be
   * replayed as a signature, nor one list's cursor on another list. Fixed strings, and none may be
   * the beginning of another: then plain concatenation is unambiguous.
   */
  signatureDomain: string;
  queryTagDomain: string;
  /** Everything that must stay the same during a walk, in a fixed order; `null` = absent. */
  canonicalQuery: (query: Q) => unknown[];
}

/** Listing doc 1.3.2: a walk lasts 15 minutes from the FIRST page and is never extended. */
export const CURSOR_TTL_MS = 15 * 60 * 1000;
/** Tolerated clock difference between app instances for `issuedAt` (same 30 s as the JWT check). */
export const CURSOR_CLOCK_SKEW_MS = 30 * 1000;
/** Hard cap before any decoding: a real cursor is ~450 chars; this stops a huge JSON.parse. */
const MAX_CURSOR_LENGTH = 1024;

const VERSION = 1;

/** A timestamptz in UTC with all 6 fraction digits, as CURSOR_TIMESTAMP_SQL prints it. */
const DB_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
/** `Date#toISOString()`: the app's own clock, milliseconds. */
const APP_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** A row id as Postgres prints a uuid: lowercase. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Fixed for the whole walk: set on the first page, copied unchanged into every next cursor. */
export interface ListWalk {
  /** The moment of the first page, from the clock that sets `created_at`. Newer rows stay out of the walk. */
  snapshotAt: string;
  issuedAt: string;
  expiresAt: string;
}

/** The keyset position: the last returned row's sort value and its tie-breaker. */
export interface ListPosition {
  /** `created_at` (DB_TIMESTAMP) when sort = createdAt, `id` when sort = id. */
  lastSortValue: string;
  /** `id` when sort = createdAt, `created_at` when sort = id. */
  lastTieBreaker: string;
}

export interface VerifiedCursor {
  walk: ListWalk;
  position: ListPosition;
}

/** The signed payload, keys in canonical order (listing doc 1.3.2). */
interface CursorPayload extends ListWalk, ListPosition {
  v: number;
  kid: string;
  sort: ListSort;
  order: ListOrder;
  queryTag: string;
}

const PAYLOAD_KEYS = [
  'v',
  'kid',
  'sort',
  'order',
  'snapshotAt',
  'lastSortValue',
  'lastTieBreaker',
  'queryTag',
  'issuedAt',
  'expiresAt',
] as const satisfies readonly (keyof CursorPayload)[];

/** One generic 400 for every failure (listing doc 1.3.2): no detail tells an attacker which check hit. */
export const invalidCursor = (): ApiException =>
  new ApiException(HttpStatus.BAD_REQUEST, 'invalid_cursor', 'Invalid cursor');

/** A DB timestamp that is also a real instant (rejects `2026-02-30…`). */
const isDbTimestamp = (value: string): boolean =>
  DB_TIMESTAMP.test(value) &&
  new Date(`${value.slice(0, 23)}Z`).toISOString() === `${value.slice(0, 23)}Z`;

const isAppTimestamp = (value: string): boolean =>
  APP_TIMESTAMP.test(value) && new Date(value).toISOString() === value;

/**
 * Signs and verifies the cursors of keyset lists: `base64url(canonical JSON) . base64url(HMAC)`.
 *
 * Pure: the key ring, the active kid and the clock come from the constructor, so tests can rotate
 * keys and move time without Nest. Each list has a small subclass that states its purpose.
 *
 * The cursor proves only "this server issued this position for this exact query". It grants no
 * access: every page still passes the session and permission checks before reaching this class.
 */
export class SignedListCursor<Q extends CursorQuery> {
  constructor(
    private readonly purpose: CursorPurpose<Q>,
    private readonly ring: CursorKeyRing,
    private readonly activeKid: string,
    private readonly now: () => number = Date.now,
  ) {
    // config.validation.ts already guarantees this at boot; a second check keeps tests honest.
    if (!ring.has(activeKid)) {
      throw new Error('activeKid must be present in the key ring');
    }
  }

  /** First page: a new 15-minute walk around the snapshot. */
  startWalk(snapshotAt: string): ListWalk {
    const issuedAt = this.now();
    return {
      snapshotAt,
      issuedAt: new Date(issuedAt).toISOString(),
      expiresAt: new Date(issuedAt + CURSOR_TTL_MS).toISOString(),
    };
  }

  /**
   * The next-page cursor. Always signed with the ACTIVE key, even when the previous page came with a
   * rotated-out one; `walk` is copied as-is, so a walk can't outlive its first 15 minutes.
   */
  sign(query: Q, walk: ListWalk, position: ListPosition): string {
    const kid = this.activeKid;
    const payload: CursorPayload = {
      v: VERSION,
      kid,
      sort: query.sort,
      order: query.order,
      snapshotAt: walk.snapshotAt,
      lastSortValue: position.lastSortValue,
      lastTieBreaker: position.lastTieBreaker,
      queryTag: this.queryTag(kid, query),
      issuedAt: walk.issuedAt,
      expiresAt: walk.expiresAt,
    };
    // An object literal keeps insertion order, and JSON.stringify follows it: canonical by construction.
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${encoded}.${this.signature(kid, encoded).toString('base64url')}`;
  }

  /**
   * Checks a cursor against the CURRENT normalized query. Every failure throws the same
   * `invalidCursor()`. Order: shape → kid → signature (constant time) → fields → time → queryTag.
   */
  verify(raw: string, query: Q): VerifiedCursor {
    if (raw.length > MAX_CURSOR_LENGTH) throw invalidCursor();
    const parts = raw.split('.');
    if (parts.length !== 2) throw invalidCursor();
    const [encoded, sent] = parts;

    const payload = this.decode(encoded);
    if (!payload) throw invalidCursor();

    // An unknown kid is rejected outright; we never try other keys (listing doc "Cursor integrity").
    const kid = payload.kid;
    if (typeof kid !== 'string' || !this.ring.has(kid)) throw invalidCursor();

    const sentBytes = this.decodeBase64url(sent);
    const expected = this.signature(kid, encoded);
    if (
      !sentBytes ||
      sentBytes.length !== expected.length ||
      !timingSafeEqual(sentBytes, expected)
    ) {
      throw invalidCursor();
    }

    // Authentic from here on, but still checked: a bug in an older build could have signed bad values.
    const cursor = this.parseFields(payload);
    if (!cursor) throw invalidCursor();
    if (cursor.sort !== query.sort || cursor.order !== query.order) {
      throw invalidCursor();
    }

    const now = this.now();
    const issuedAt = Date.parse(cursor.issuedAt);
    const expiresAt = Date.parse(cursor.expiresAt);
    if (
      issuedAt > now + CURSOR_CLOCK_SKEW_MS ||
      expiresAt - issuedAt !== CURSOR_TTL_MS ||
      now >= expiresAt
    ) {
      throw invalidCursor();
    }

    // Same params as the first page (limit included), or this position means nothing for this query.
    const tag = Buffer.from(cursor.queryTag, 'base64url');
    const expectedTag = Buffer.from(this.queryTag(kid, query), 'base64url');
    if (
      tag.length !== expectedTag.length ||
      !timingSafeEqual(tag, expectedTag)
    ) {
      throw invalidCursor();
    }

    return {
      walk: {
        snapshotAt: cursor.snapshotAt,
        issuedAt: cursor.issuedAt,
        expiresAt: cursor.expiresAt,
      },
      position: {
        lastSortValue: cursor.lastSortValue,
        lastTieBreaker: cursor.lastTieBreaker,
      },
    };
  }

  /**
   * Keyed hash of the normalized query (listing doc "Cursor integrity"): keyed, not plain SHA-256,
   * because a short email prefix in `q` could be found offline by hashing a dictionary.
   */
  queryTag(kid: string, query: Q): string {
    const canonical = JSON.stringify(this.purpose.canonicalQuery(query));
    return this.hmac(kid, this.purpose.queryTagDomain + canonical).toString(
      'base64url',
    );
  }

  private signature(kid: string, encodedPayload: string): Buffer {
    return this.hmac(kid, this.purpose.signatureDomain + encodedPayload);
  }

  private hmac(kid: string, data: string): Buffer {
    return createHmac('sha256', this.ring.get(kid)!).update(data).digest();
  }

  /** Strict base64url: `Buffer.from` would silently skip bad characters, so round-trip it. */
  private decodeBase64url(value: string): Buffer | null {
    if (!BASE64URL.test(value)) return null;
    const bytes = Buffer.from(value, 'base64url');
    return bytes.toString('base64url') === value ? bytes : null;
  }

  /** base64url → JSON object, or null. Nothing in it is trusted until the signature matches. */
  private decode(encoded: string): Record<string, unknown> | null {
    const bytes = this.decodeBase64url(encoded);
    if (!bytes) return null;
    try {
      const parsed: unknown = JSON.parse(bytes.toString('utf8'));
      return parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  /** Exactly the 10 payload keys with legal values for this version, or null. */
  private parseFields(payload: Record<string, unknown>): CursorPayload | null {
    const keys = Object.keys(payload);
    if (
      keys.length !== PAYLOAD_KEYS.length ||
      !PAYLOAD_KEYS.every((key) => keys.includes(key))
    ) {
      return null;
    }
    const p = payload as unknown as CursorPayload;
    if (p.v !== VERSION) return null;
    if (!LIST_SORTS.includes(p.sort) || !LIST_ORDERS.includes(p.order)) {
      return null;
    }
    const strings = [
      p.snapshotAt,
      p.lastSortValue,
      p.lastTieBreaker,
      p.queryTag,
      p.issuedAt,
      p.expiresAt,
    ];
    if (!strings.every((value) => typeof value === 'string')) return null;

    // sort = createdAt → (created_at, id); sort = id → (id, created_at).
    const [timestamp, id] =
      p.sort === 'createdAt'
        ? [p.lastSortValue, p.lastTieBreaker]
        : [p.lastTieBreaker, p.lastSortValue];
    if (!isDbTimestamp(timestamp) || !UUID.test(id)) return null;
    if (!isDbTimestamp(p.snapshotAt)) return null;
    if (!isAppTimestamp(p.issuedAt) || !isAppTimestamp(p.expiresAt))
      return null;
    if (!this.decodeBase64url(p.queryTag)) return null;
    return p;
  }
}
