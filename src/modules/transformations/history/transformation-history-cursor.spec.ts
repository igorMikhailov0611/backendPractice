import { UserListCursor } from '@/modules/users/listing/user-list-cursor';

import {
  type HistoryQuery,
  TransformationHistoryCursor,
} from './transformation-history-cursor';

const RING = new Map([['k1', Buffer.alloc(32, 1)]]);
const SNAPSHOT = '2026-12-29T12:00:00.000000Z';
const POSITION = {
  lastSortValue: '2026-12-29T10:00:00.123000Z',
  lastTieBreaker: '0b7e7a3c-1f2d-4c5b-9a8e-6d5c4b3a2f10',
};
const QUERY: HistoryQuery = {
  userId: '11111111-1111-4111-8111-111111111111',
  limit: 20,
  sort: 'createdAt',
  order: 'desc',
};

/** The mechanism itself is tested in user-list-cursor.spec.ts; here only what this list adds. */
describe('TransformationHistoryCursor', () => {
  const cursor = new TransformationHistoryCursor(RING, 'k1');
  const issue = () => cursor.sign(QUERY, cursor.startWalk(SNAPSHOT), POSITION);
  const invalid = expect.objectContaining({ code: 'invalid_cursor' }) as Error;

  it('gives back the position it signed', () => {
    expect(cursor.verify(issue(), QUERY)).toMatchObject({
      walk: { snapshotAt: SNAPSHOT },
      position: POSITION,
    });
  });

  it.each([
    ['user', { userId: '22222222-2222-4222-8222-222222222222' }],
    ['limit', { limit: 21 }],
  ])('is refused for another %s', (_name, change) => {
    expect(() => cursor.verify(issue(), { ...QUERY, ...change })).toThrow(
      invalid,
    );
  });

  it('is refused by the user list, and the other way round, with the same key', () => {
    const users = new UserListCursor(RING, 'k1');
    const query = { limit: 20, sort: 'createdAt', order: 'desc' } as const;
    const fromUsers = users.sign(query, users.startWalk(SNAPSHOT), POSITION);

    expect(() => users.verify(issue(), query)).toThrow(invalid);
    expect(() => cursor.verify(fromUsers, QUERY)).toThrow(invalid);
  });
});
