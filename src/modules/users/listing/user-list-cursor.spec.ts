import { createHmac } from 'node:crypto';

import { ApiException } from '@/core/http/api-exception';

import { UserStatus } from '../entities/user.entity';
import {
  CURSOR_TTL_MS,
  type ListPosition,
  type ListWalk,
  UserListCursor,
} from './user-list-cursor';
import type { NormalizedListQuery } from './user-list.types';

const KEY_1 = Buffer.alloc(32, 1);
const KEY_2 = Buffer.alloc(32, 2);
const T0 = Date.parse('2026-12-25T12:00:00.000Z');

const QUERY: NormalizedListQuery = {
  limit: 20,
  searchBy: 'email',
  q: 'adm',
  status: UserStatus.Active,
  sort: 'createdAt',
  order: 'desc',
};
const SNAPSHOT = '2026-12-25T11:59:59.987654Z';
const POSITION: ListPosition = {
  lastSortValue: '2026-12-25T10:00:00.123456Z',
  lastTieBreaker: '0b7e7a3c-1f2d-4c5b-9a8e-6d5c4b3a2f10',
};

/** A cursor service over a mutable clock, so a test can move time after signing. */
const setup = (ring = new Map([['k1', KEY_1]]), activeKid = 'k1') => {
  const clock = { now: T0 };
  const cursor = new UserListCursor(ring, activeKid, () => clock.now);
  return { clock, cursor };
};

const issue = (cursor: UserListCursor, query = QUERY): string =>
  cursor.sign(query, cursor.startWalk(SNAPSHOT), POSITION);

/** Asserts the generic 400 invalid_cursor with no detail. */
const expectInvalid = (fn: () => unknown) => {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ApiException);
  const error = thrown as ApiException;
  expect(error.getStatus()).toBe(400);
  expect(error.code).toBe('invalid_cursor');
  expect(error.details).toBeUndefined();
};

/** Decodes a cursor's payload, lets a test change it, and re-encodes it. */
const editPayload = (
  raw: string,
  edit: (payload: Record<string, unknown>) => void,
): string => {
  const [encoded, signature] = raw.split('.');
  const payload = JSON.parse(
    Buffer.from(encoded, 'base64url').toString('utf8'),
  ) as Record<string, unknown>;
  edit(payload);
  return `${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${signature}`;
};

/** Re-signs an edited payload with a real key: proves the FIELD checks, not just the signature. */
const resign = (raw: string, key: Buffer): string => {
  const [encoded] = raw.split('.');
  const signature = createHmac('sha256', key)
    .update(`users-list-cursor${encoded}`)
    .digest('base64url');
  return `${encoded}.${signature}`;
};

describe('UserListCursor', () => {
  describe('sign → verify round trip', () => {
    it('returns the walk and the position that were signed', () => {
      const { cursor } = setup();
      const walk = cursor.startWalk(SNAPSHOT);

      expect(cursor.verify(cursor.sign(QUERY, walk, POSITION), QUERY)).toEqual({
        walk,
        position: POSITION,
      });
    });

    it('starts a 15-minute walk from the app clock', () => {
      const { cursor } = setup();

      expect(cursor.startWalk(SNAPSHOT)).toEqual<ListWalk>({
        snapshotAt: SNAPSHOT,
        issuedAt: '2026-12-25T12:00:00.000Z',
        expiresAt: '2026-12-25T12:15:00.000Z',
      });
    });

    it('accepts sort = id, where the tie-breaker is the timestamp', () => {
      const { cursor } = setup();
      const query = { ...QUERY, sort: 'id' as const, order: 'asc' as const };
      const position = {
        lastSortValue: POSITION.lastTieBreaker,
        lastTieBreaker: POSITION.lastSortValue,
      };
      const raw = cursor.sign(query, cursor.startWalk(SNAPSHOT), position);

      expect(cursor.verify(raw, query).position).toEqual(position);
    });

    it('accepts a query without search and status (nulls in the queryTag)', () => {
      const { cursor } = setup();
      const query: NormalizedListQuery = {
        limit: 20,
        sort: 'createdAt',
        order: 'desc',
      };

      expect(() => cursor.verify(issue(cursor, query), query)).not.toThrow();
    });

    it('produces a URL-safe `payload.signature` with no PII in it', () => {
      const { cursor } = setup();
      const raw = issue(cursor);

      expect(raw).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
      const payload = Buffer.from(raw.split('.')[0], 'base64url').toString();
      expect(payload).not.toContain('adm');
      expect(Object.keys(JSON.parse(payload) as object)).toEqual([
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
      ]);
    });

    it('keeps the microseconds of DB timestamps', () => {
      const { cursor } = setup();

      expect(cursor.verify(issue(cursor), QUERY).position.lastSortValue).toBe(
        '2026-12-25T10:00:00.123456Z',
      );
    });

    it('a next page keeps the first page’s issuedAt / expiresAt', () => {
      const { clock, cursor } = setup();
      const first = cursor.verify(issue(cursor), QUERY);
      clock.now = T0 + 10 * 60 * 1000;
      const second = cursor.sign(QUERY, first.walk, POSITION);

      expect(cursor.verify(second, QUERY).walk).toEqual(first.walk);
    });
  });

  describe('tampering', () => {
    it('rejects a changed payload field under the old signature', () => {
      const { cursor } = setup();
      const raw = editPayload(issue(cursor), (p) => {
        p.lastSortValue = '2026-12-25T11:00:00.000000Z';
      });

      expectInvalid(() => cursor.verify(raw, QUERY));
    });

    it('rejects a flipped signature character', () => {
      const { cursor } = setup();
      const raw = issue(cursor);
      const last = raw.at(-2) === 'A' ? 'B' : 'A';

      expectInvalid(() =>
        cursor.verify(`${raw.slice(0, -2)}${last}${raw.at(-1)}`, QUERY),
      );
    });

    it('rejects a cursor signed with a key outside the ring', () => {
      const { cursor } = setup();

      expectInvalid(() =>
        cursor.verify(resign(issue(cursor), Buffer.alloc(32, 9)), QUERY),
      );
    });

    it.each([
      ['an empty string', ''],
      ['no dot', 'abc'],
      ['three parts', 'a.b.c'],
      ['non-base64url characters', 'ab+c.de/f'],
      [
        'a payload that is not JSON',
        `${Buffer.from('nope').toString('base64url')}.x`,
      ],
      ['a JSON array', `${Buffer.from('[1]').toString('base64url')}.x`],
      ['more than 1024 characters', `${'a'.repeat(1025)}.b`],
    ])('rejects %s', (_label, raw) => {
      const { cursor } = setup();

      expectInvalid(() => cursor.verify(raw, QUERY));
    });
  });

  describe('field checks on an authentically signed payload', () => {
    it.each<[string, (p: Record<string, unknown>) => void]>([
      ['version 2', (p) => (p.v = 2)],
      ['an unknown sort', (p) => (p.sort = 'email')],
      ['an extra key', (p) => (p.extra = 1)],
      ['a missing key', (p) => delete p.queryTag],
      [
        'a millisecond lastSortValue',
        (p) => (p.lastSortValue = '2026-12-25T10:00:00.123Z'),
      ],
      [
        'an impossible date',
        (p) => (p.lastSortValue = '2026-02-30T10:00:00.000000Z'),
      ],
      [
        'an uppercase uuid',
        (p) => (p.lastTieBreaker = String(p.lastTieBreaker).toUpperCase()),
      ],
      ['a numeric snapshotAt', (p) => (p.snapshotAt = 1)],
      [
        'a TTL other than 15 minutes',
        (p) => (p.expiresAt = '2026-12-25T12:30:00.000Z'),
      ],
    ])('rejects %s', (_label, edit) => {
      const { cursor } = setup();

      expectInvalid(() =>
        cursor.verify(resign(editPayload(issue(cursor), edit), KEY_1), QUERY),
      );
    });
  });

  describe('time', () => {
    it('accepts a cursor one millisecond before expiry', () => {
      const { clock, cursor } = setup();
      const raw = issue(cursor);
      clock.now = T0 + CURSOR_TTL_MS - 1;

      expect(() => cursor.verify(raw, QUERY)).not.toThrow();
    });

    it('rejects a cursor at expiresAt', () => {
      const { clock, cursor } = setup();
      const raw = issue(cursor);
      clock.now = T0 + CURSOR_TTL_MS;

      expectInvalid(() => cursor.verify(raw, QUERY));
    });

    it('tolerates 30 s of clock skew for issuedAt, but not more', () => {
      const { clock, cursor } = setup();
      clock.now = T0 + 30_000;
      const withinSkew = issue(cursor);
      clock.now = T0 + 30_001;
      const tooFar = issue(cursor);
      clock.now = T0;

      expect(() => cursor.verify(withinSkew, QUERY)).not.toThrow();
      expectInvalid(() => cursor.verify(tooFar, QUERY));
    });
  });

  describe('queryTag (same params as the first page)', () => {
    it.each<[string, Partial<NormalizedListQuery>]>([
      ['limit', { limit: 21 }],
      ['searchBy', { searchBy: 'displayName' }],
      ['q', { q: 'adn' }],
      ['status', { status: UserStatus.Blocked }],
      ['status (removed)', { status: undefined }],
      ['sort', { sort: 'id' }],
      ['order', { order: 'asc' }],
    ])('rejects the old cursor when %s changes', (_label, change) => {
      const { cursor } = setup();

      expectInvalid(() =>
        cursor.verify(issue(cursor), { ...QUERY, ...change }),
      );
    });

    it('is keyed: two keys give two tags for the same query', () => {
      const { cursor } = setup(
        new Map([
          ['k1', KEY_1],
          ['k2', KEY_2],
        ]),
      );

      expect(cursor.queryTag('k1', QUERY)).not.toBe(
        cursor.queryTag('k2', QUERY),
      );
    });
  });

  describe('key ring and rotation', () => {
    it('rejects an unknown kid, even with a valid signature from a ring key', () => {
      const { cursor } = setup();
      const raw = resign(
        editPayload(issue(cursor), (p) => (p.kid = 'k9')),
        KEY_1,
      );

      expectInvalid(() => cursor.verify(raw, QUERY));
    });

    it('still accepts a cursor from a rotated-out (inactive) key in the ring', () => {
      const old = setup(new Map([['k1', KEY_1]]), 'k1').cursor;
      const raw = issue(old);
      const rotated = setup(
        new Map([
          ['k1', KEY_1],
          ['k2', KEY_2],
        ]),
        'k2',
      ).cursor;

      expect(() => rotated.verify(raw, QUERY)).not.toThrow();
    });

    it('signs the next page with the active key', () => {
      const { cursor } = setup(
        new Map([
          ['k1', KEY_1],
          ['k2', KEY_2],
        ]),
        'k2',
      );
      const [encoded] = issue(cursor).split('.');
      const payload = JSON.parse(
        Buffer.from(encoded, 'base64url').toString(),
      ) as { kid: string };

      expect(payload.kid).toBe('k2');
    });

    it('rejects a cursor once its key is removed from the ring', () => {
      const raw = issue(setup().cursor);
      const after = setup(new Map([['k2', KEY_2]]), 'k2').cursor;

      expectInvalid(() => after.verify(raw, QUERY));
    });

    it('refuses an active kid that is not in the ring', () => {
      expect(() => new UserListCursor(new Map([['k1', KEY_1]]), 'k2')).toThrow(
        'activeKid',
      );
    });
  });
});
