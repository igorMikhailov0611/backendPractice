import { QueryFailedError } from 'typeorm';

import {
  isDatabaseUnavailable,
  isQueryCanceled,
  isUniqueViolation,
} from './postgres-errors';

/** What TypeORM throws when Postgres rejects a query: the pg error is kept as `driverError`. */
const queryFailed = (driverError: Record<string, unknown>) =>
  new QueryFailedError(
    'INSERT INTO "users" ...',
    [],
    Object.assign(new Error('pg error'), driverError),
  );

describe('isUniqueViolation', () => {
  it('is true for a QueryFailedError with Postgres code 23505', () => {
    expect(
      isUniqueViolation(
        queryFailed({
          code: '23505',
          constraint: 'UQ_97672ac88f789774dd47f7c8be3',
        }),
      ),
    ).toBe(true);
  });

  it('is false for other Postgres errors (e.g. 23514 check violation)', () => {
    expect(isUniqueViolation(queryFailed({ code: '23514' }))).toBe(false);
  });

  it('is false for a QueryFailedError without a code', () => {
    expect(isUniqueViolation(queryFailed({}))).toBe(false);
  });

  it('is false for a plain Error, even one with code 23505', () => {
    expect(
      isUniqueViolation(Object.assign(new Error('x'), { code: '23505' })),
    ).toBe(false);
  });

  it.each([undefined, null, '23505', 23505])(
    'is false for non-errors (%p) without throwing',
    (value) => {
      expect(isUniqueViolation(value)).toBe(false);
    },
  );
});

describe('isDatabaseUnavailable', () => {
  const sysError = (code: string) =>
    Object.assign(new Error(`connect ${code} 127.0.0.1:5432`), { code });

  it.each(['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND'])(
    'is true for a raw socket error %s',
    (code) => {
      expect(isDatabaseUnavailable(sysError(code))).toBe(true);
    },
  );

  it('is true for an AggregateError from a dual-stack (IPv4 + IPv6) connect', () => {
    const error = new AggregateError(
      [sysError('ECONNREFUSED'), sysError('ECONNREFUSED')],
      'connect failed',
    );

    expect(isDatabaseUnavailable(error)).toBe(true);
  });

  it.each(['08006', '08001', '57P01', '57P03', '53300'])(
    'is true for a QueryFailedError with connection-class SQLSTATE %s',
    (code) => {
      expect(isDatabaseUnavailable(queryFailed({ code }))).toBe(true);
    },
  );

  it.each([
    'Connection terminated unexpectedly',
    'timeout exceeded when trying to connect',
  ])('is true for the code-less pg error "%s"', (message) => {
    expect(isDatabaseUnavailable(new Error(message))).toBe(true);
  });

  it.each(['23505', '23514', '42601', '22P02'])(
    'is false for a query the database rejected (%s)',
    (code) => {
      expect(isDatabaseUnavailable(queryFailed({ code }))).toBe(false);
    },
  );

  it('is false for an unrelated error', () => {
    expect(isDatabaseUnavailable(new Error('boom'))).toBe(false);
  });

  it.each([undefined, null, 'ECONNREFUSED', { code: 'ECONNREFUSED' }])(
    'is false for non-Error values (%p)',
    (value) => {
      expect(isDatabaseUnavailable(value)).toBe(false);
    },
  );
});

describe('isQueryCanceled', () => {
  it('is true for a QueryFailedError with 57014 (statement_timeout)', () => {
    expect(isQueryCanceled(queryFailed({ code: '57014' }))).toBe(true);
  });

  it.each([
    ['another SQLSTATE', queryFailed({ code: '57P01' })],
    ['no driverError code', queryFailed({})],
    [
      'a bare error with the code on itself',
      Object.assign(new Error('x'), { code: '57014' }),
    ],
    ['not an Error', { driverError: { code: '57014' } }],
  ])('is false for %s', (_label, value) => {
    expect(isQueryCanceled(value)).toBe(false);
  });

  it('a timeout is not "database unavailable" (it is a slow query, handled by the caller)', () => {
    expect(isDatabaseUnavailable(queryFailed({ code: '57014' }))).toBe(false);
  });
});
