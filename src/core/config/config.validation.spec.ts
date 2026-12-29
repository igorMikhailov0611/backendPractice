import Joi from 'joi';

import { Config } from './config.types';
import {
  configValidationSchema,
  parseCursorKeyRing,
  parseTrustedOrigins,
} from './config.validation';

/** base64 of `n` copies of `char`: a cursor key that decodes to exactly `n` bytes. */
const b64 = (char: string, n = 32) =>
  Buffer.from(char.repeat(n)).toString('base64');

/** Minimal env that satisfies every required key. */
const validEnv = {
  PORT: '3000',
  NODE_ENV: 'development',
  COOKIE_SECRET: 'cookie-secret',
  POSTGRES_HOST: 'localhost',
  POSTGRES_PORT: '5432',
  POSTGRES_USER: 'postgres',
  POSTGRES_PASSWORD: 'postgres',
  POSTGRES_DB: 'backend_practice',
  LOGIN_CHALLENGE_HMAC_KEY: 'k'.repeat(32),
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'r'.repeat(32),
  AUDIT_EMAIL_HMAC_KEY: 'e'.repeat(32),
  EMAIL_CHANGE_HMAC_KEY: 'm'.repeat(32),
  DELETION_CHALLENGE_HMAC_KEY: 'd'.repeat(32),
  JWT_ISSUER: 'backend-practice-api',
  JWT_AUDIENCE: 'backend-practice-web',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
  SMTP_FROM: 'Backend Practice <no-reply@localhost>',
  FRONTEND_BASE_URL: 'http://localhost:4200',
  PUBLIC_API_BASE_URL: 'http://localhost:3000',
  USER_LIST_CURSOR_ACTIVE_KEY_ID: 'k1',
  USER_LIST_CURSOR_HMAC_KEYS: `k1:${b64('c')}`,
};

const validate = (
  overrides: Record<string, unknown> = {},
): Joi.ValidationResult<Config> =>
  configValidationSchema.validate({ ...validEnv, ...overrides });

const errorPaths = (overrides: Record<string, unknown>) =>
  validate(overrides).error?.details.map((d) => d.path.join('.'));

describe('configValidationSchema', () => {
  it('accepts a minimal valid env and applies registration defaults', () => {
    const result = validate();

    expect(result.error).toBeUndefined();
    expect(result.value as Config).toMatchObject({
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: false,
      REGISTRATION_CONFIRMATION_METHOD: 'otp',
      REGISTRATION_RATE_LIMIT: 10,
    });
  });

  describe('LOGIN_CHALLENGE_HMAC_KEY (spec §1: >= 32 bytes or boot halts)', () => {
    it('rejects a missing key', () => {
      expect(errorPaths({ LOGIN_CHALLENGE_HMAC_KEY: undefined })).toEqual([
        'LOGIN_CHALLENGE_HMAC_KEY',
      ]);
    });

    it('rejects a 31-byte key', () => {
      expect(errorPaths({ LOGIN_CHALLENGE_HMAC_KEY: 'k'.repeat(31) })).toEqual([
        'LOGIN_CHALLENGE_HMAC_KEY',
      ]);
    });

    it('counts UTF-8 bytes, not characters', () => {
      // 'й' is 2 bytes in UTF-8: 16 chars = 32 bytes (ok), 15 chars = 30 bytes (too short)
      expect(
        validate({ LOGIN_CHALLENGE_HMAC_KEY: 'й'.repeat(16) }).error,
      ).toBeUndefined();
      expect(errorPaths({ LOGIN_CHALLENGE_HMAC_KEY: 'й'.repeat(15) })).toEqual([
        'LOGIN_CHALLENGE_HMAC_KEY',
      ]);
    });

    it('explains the failure without echoing the secret', () => {
      const message = validate({ LOGIN_CHALLENGE_HMAC_KEY: 'k'.repeat(31) })
        .error?.message;

      expect(message).toContain('must be at least 32 bytes (got 31)');
      expect(message).not.toContain('k'.repeat(31));
    });

    it('accepts a 32-byte key and keeps it unchanged', () => {
      const key = 'k'.repeat(32);
      const result = validate({ LOGIN_CHALLENGE_HMAC_KEY: key });

      expect(result.error).toBeUndefined();
      expect((result.value as Config).LOGIN_CHALLENGE_HMAC_KEY).toBe(key);
    });
  });

  it('rejects an unknown confirmation method', () => {
    expect(errorPaths({ REGISTRATION_CONFIRMATION_METHOD: 'sms' })).toEqual([
      'REGISTRATION_CONFIRMATION_METHOD',
    ]);
  });

  it('rejects a non-positive REGISTRATION_RATE_LIMIT', () => {
    expect(errorPaths({ REGISTRATION_RATE_LIMIT: '0' })).toEqual([
      'REGISTRATION_RATE_LIMIT',
    ]);
  });

  it('requires SMTP_USER and SMTP_PASS together', () => {
    expect(validate({ SMTP_USER: 'user' }).error).toBeDefined();
    expect(
      validate({ SMTP_USER: 'user', SMTP_PASS: 'pass' }).error,
    ).toBeUndefined();
  });

  describe('authentication keys (mentor 1.1)', () => {
    it('applies auth defaults', () => {
      expect(validate().value as Config).toMatchObject({
        LOGIN_EMAIL_CONFIRMATION_ENABLED: false,
        LOGIN_EMAIL_CONFIRMATION_METHOD: 'otp',
        TRUSTED_ORIGINS: '',
        AUTH_COOKIE_CROSS_SITE: false,
        AUTH_RATE_LIMIT: 30,
      });
    });

    it.each([
      'JWT_ACCESS_SECRET',
      'JWT_REFRESH_SECRET',
      'AUDIT_EMAIL_HMAC_KEY',
      'JWT_ISSUER',
      'JWT_AUDIENCE',
    ])('rejects a missing %s (no default value)', (key) => {
      expect(errorPaths({ [key]: undefined })).toEqual([key]);
    });

    it.each([
      'JWT_ACCESS_SECRET',
      'JWT_REFRESH_SECRET',
      'AUDIT_EMAIL_HMAC_KEY',
    ])('rejects a 31-byte %s', (key) => {
      expect(errorPaths({ [key]: 'x'.repeat(31) })).toEqual([key]);
    });

    it('rejects an unknown login confirmation method', () => {
      expect(errorPaths({ LOGIN_EMAIL_CONFIRMATION_METHOD: 'sms' })).toEqual([
        'LOGIN_EMAIL_CONFIRMATION_METHOD',
      ]);
    });
  });

  describe('distinct crypto keys (mentor 1.1: a shared key is forbidden)', () => {
    it('accepts five different keys', () => {
      expect(validate().error).toBeUndefined();
    });

    it.each([
      ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'],
      ['JWT_ACCESS_SECRET', 'LOGIN_CHALLENGE_HMAC_KEY'],
      ['JWT_REFRESH_SECRET', 'AUDIT_EMAIL_HMAC_KEY'],
      ['LOGIN_CHALLENGE_HMAC_KEY', 'AUDIT_EMAIL_HMAC_KEY'],
      // update doc 1.1: the email-change key stays separate from JWT, registration and login keys
      ['LOGIN_CHALLENGE_HMAC_KEY', 'EMAIL_CHANGE_HMAC_KEY'],
      ['JWT_ACCESS_SECRET', 'EMAIL_CHANGE_HMAC_KEY'],
      ['AUDIT_EMAIL_HMAC_KEY', 'EMAIL_CHANGE_HMAC_KEY'],
      // deletion doc 1.1: distinct from the JWT, registration, login and email-change keys
      ['DELETION_CHALLENGE_HMAC_KEY', 'JWT_ACCESS_SECRET'],
      ['DELETION_CHALLENGE_HMAC_KEY', 'LOGIN_CHALLENGE_HMAC_KEY'],
      ['DELETION_CHALLENGE_HMAC_KEY', 'EMAIL_CHANGE_HMAC_KEY'],
    ])('rejects %s equal to %s, naming both keys', (first, second) => {
      const shared = 's'.repeat(40);
      const message = validate({ [first]: shared, [second]: shared }).error
        ?.message;

      expect(message).toContain(first);
      expect(message).toContain(second);
    });

    it('never echoes the shared value', () => {
      const shared = 's'.repeat(40);
      const message = validate({
        JWT_ACCESS_SECRET: shared,
        JWT_REFRESH_SECRET: shared,
      }).error?.message;

      expect(message).toBeDefined();
      expect(message).not.toContain(shared);
    });
  });

  describe('TRUSTED_ORIGINS', () => {
    it('accepts a comma-separated list of exact origins', () => {
      expect(
        validate({
          TRUSTED_ORIGINS: 'http://localhost:4200, https://app.example.com',
        }).error,
      ).toBeUndefined();
    });

    it.each([
      '*',
      'https://app.example.com/',
      'https://app.example.com/login',
      'ftp://app.example.com',
      'app.example.com',
    ])('rejects "%s"', (origin) => {
      expect(errorPaths({ TRUSTED_ORIGINS: origin })).toEqual([
        'TRUSTED_ORIGINS',
      ]);
    });

    it('parses the list the same way main.ts reads it', () => {
      expect(parseTrustedOrigins(' http://a.test ,, https://b.test ')).toEqual([
        'http://a.test',
        'https://b.test',
      ]);
      expect(parseTrustedOrigins('')).toEqual([]);
    });
  });

  it('rejects a FRONTEND_BASE_URL that is not http(s)', () => {
    expect(errorPaths({ FRONTEND_BASE_URL: 'javascript:alert(1)' })).toEqual([
      'FRONTEND_BASE_URL',
    ]);
  });

  describe('PUBLIC_API_BASE_URL (user viewing: absolute photoUrl)', () => {
    it('is required (no default)', () => {
      expect(errorPaths({ PUBLIC_API_BASE_URL: undefined })).toEqual([
        'PUBLIC_API_BASE_URL',
      ]);
    });

    it.each([
      'http://localhost:3000',
      'https://api.example.test',
      'https://example.test/api', // path prefix behind a reverse proxy
    ])('accepts %p outside production', (url) => {
      expect(errorPaths({ PUBLIC_API_BASE_URL: url })).toBeUndefined();
    });

    it.each([
      ['javascript:alert(1)', 'not http(s)'],
      ['api.example.test', 'no scheme'],
      ['https://api.example.test/', 'trailing slash → "//users/…"'],
      ['https://example.test/api/', 'trailing slash after a path'],
      ['https://api.example.test?v=1', 'query string'],
      ['https://api.example.test#x', 'fragment'],
      ['https://user:pass@api.example.test', 'credentials in every response'],
    ])('rejects %p (%s)', (url) => {
      expect(errorPaths({ PUBLIC_API_BASE_URL: url })).toEqual([
        'PUBLIC_API_BASE_URL',
      ]);
    });

    it('explains the failure without echoing the value (it may hold credentials)', () => {
      const message = validate({
        PUBLIC_API_BASE_URL: 'https://user:s3cret@api.example.test',
      }).error?.message;

      expect(message).toContain('must not contain credentials');
      expect(message).not.toContain('s3cret');
    });

    describe('NODE_ENV=production', () => {
      // A valid production storage config, so each case isolates the URL rule.
      const PROD_STORAGE = { STORAGE_DRIVER: 's3', S3_BUCKET: 'photos' };

      it('rejects http', () => {
        expect(
          errorPaths({
            ...PROD_STORAGE,
            NODE_ENV: 'production',
            PUBLIC_API_BASE_URL: 'http://api.example.test',
          }),
        ).toEqual(['PUBLIC_API_BASE_URL']);
      });

      it('accepts https', () => {
        expect(
          errorPaths({
            ...PROD_STORAGE,
            NODE_ENV: 'production',
            PUBLIC_API_BASE_URL: 'https://api.example.test',
          }),
        ).toBeUndefined();
      });
    });
  });

  describe('PROFILE_RATE_LIMIT_SELF / _FOREIGN (viewing plan "Config")', () => {
    it('default to 120 and 60 per minute', () => {
      expect(validate().value).toMatchObject({
        PROFILE_RATE_LIMIT_SELF: 120,
        PROFILE_RATE_LIMIT_FOREIGN: 60,
      });
    });

    it('convert a string from the environment to a number', () => {
      expect(
        (validate({ PROFILE_RATE_LIMIT_FOREIGN: '5' }).value as Config)
          .PROFILE_RATE_LIMIT_FOREIGN,
      ).toBe(5);
    });

    it.each(['PROFILE_RATE_LIMIT_SELF', 'PROFILE_RATE_LIMIT_FOREIGN'])(
      'rejects 0, a negative and a fraction for %s',
      (key) => {
        for (const bad of ['0', '-1', '1.5', 'many']) {
          expect(errorPaths({ [key]: bad })).toEqual([key]);
        }
      },
    );
  });

  describe('user update keys (update doc 1.1, 1.6)', () => {
    it('apply defaults: otp, 30 writes/h, 5 messages/h, jobs on', () => {
      expect(validate().value).toMatchObject({
        EMAIL_CHANGE_METHOD: 'otp',
        PROFILE_WRITE_RATE_LIMIT: 30,
        EMAIL_CHANGE_RATE_LIMIT: 5,
        JOBS_ENABLED: true,
      });
    });

    it.each<[string | undefined, string]>([
      [undefined, 'missing'],
      ['', 'empty'],
      ['m'.repeat(31), '31 bytes'],
    ])('rejects EMAIL_CHANGE_HMAC_KEY %p (%s)', (key) => {
      expect(errorPaths({ EMAIL_CHANGE_HMAC_KEY: key })).toEqual([
        'EMAIL_CHANGE_HMAC_KEY',
      ]);
    });

    it('explains a short key without echoing it', () => {
      const message = validate({ EMAIL_CHANGE_HMAC_KEY: 'm'.repeat(31) }).error
        ?.message;

      expect(message).toContain('must be at least 32 bytes (got 31)');
      expect(message).not.toContain('m'.repeat(31));
    });

    it('accepts magic_link and rejects an unknown method', () => {
      expect(errorPaths({ EMAIL_CHANGE_METHOD: 'magic_link' })).toBeUndefined();
      expect(errorPaths({ EMAIL_CHANGE_METHOD: 'sms' })).toEqual([
        'EMAIL_CHANGE_METHOD',
      ]);
    });

    it.each(['PROFILE_WRITE_RATE_LIMIT', 'EMAIL_CHANGE_RATE_LIMIT'])(
      'converts %s from a string and rejects 0, a negative and a fraction',
      (key) => {
        expect(validate({ [key]: '7' }).value).toMatchObject({ [key]: 7 });
        for (const bad of ['0', '-1', '1.5', 'many']) {
          expect(errorPaths({ [key]: bad })).toEqual([key]);
        }
      },
    );

    it("reads JOBS_ENABLED='false' as a boolean (e2e turns the workers off)", () => {
      expect(
        (validate({ JOBS_ENABLED: 'false' }).value as Config).JOBS_ENABLED,
      ).toBe(false);
    });
  });

  describe('user deletion keys (deletion doc 1.1, 1.6)', () => {
    it('apply defaults: otp, 300 s lease, 5 messages/h, 60 status reads/min', () => {
      expect(validate().value).toMatchObject({
        DELETION_CONFIRMATION_METHOD: 'otp',
        DELETION_WORKER_LEASE_SECONDS: 300,
        DELETION_CHALLENGE_RATE_LIMIT: 5,
        DELETION_STATUS_RATE_LIMIT: 60,
      });
    });

    it.each<[string | undefined, string]>([
      [undefined, 'missing'],
      ['', 'empty'],
      ['d'.repeat(31), '31 bytes'],
    ])('rejects DELETION_CHALLENGE_HMAC_KEY %p (%s)', (key) => {
      expect(errorPaths({ DELETION_CHALLENGE_HMAC_KEY: key })).toEqual([
        'DELETION_CHALLENGE_HMAC_KEY',
      ]);
    });

    it('accepts magic_link and rejects an unknown method', () => {
      expect(
        errorPaths({ DELETION_CONFIRMATION_METHOD: 'magic_link' }),
      ).toBeUndefined();
      expect(errorPaths({ DELETION_CONFIRMATION_METHOD: 'sms' })).toEqual([
        'DELETION_CONFIRMATION_METHOD',
      ]);
    });

    it.each([
      'DELETION_CHALLENGE_RATE_LIMIT',
      'DELETION_STATUS_RATE_LIMIT',
      'DELETION_WORKER_LEASE_SECONDS',
    ])(
      'converts %s from a string and rejects 0, a negative and a fraction',
      (key) => {
        expect(validate({ [key]: '70' }).value).toMatchObject({ [key]: 70 });
        for (const bad of ['0', '-1', '1.5', 'many']) {
          expect(errorPaths({ [key]: bad })).toEqual([key]);
        }
      },
    );
  });

  describe('user listing cursor key ring (listing plan "Config")', () => {
    const ringError = (overrides: Record<string, unknown>) =>
      validate(overrides).error?.message;

    it('applies the rate-limit defaults: 60 per user, 120 per IP', () => {
      expect(validate().value).toMatchObject({
        USER_LIST_RATE_LIMIT_USER: 60,
        USER_LIST_RATE_LIMIT_IP: 120,
      });
    });

    it.each(['USER_LIST_RATE_LIMIT_USER', 'USER_LIST_RATE_LIMIT_IP'])(
      'converts %s from a string and rejects 0, a negative and a fraction',
      (key) => {
        expect(validate({ [key]: '70' }).value).toMatchObject({ [key]: 70 });
        for (const bad of ['0', '-1', '1.5', 'many']) {
          expect(errorPaths({ [key]: bad })).toEqual([key]);
        }
      },
    );

    it('accepts a ring of two keys with the second one active (rotation)', () => {
      expect(
        validate({
          USER_LIST_CURSOR_HMAC_KEYS: `old:${b64('o')}, new-2:${b64('n')}`,
          USER_LIST_CURSOR_ACTIVE_KEY_ID: 'new-2',
        }).error,
      ).toBeUndefined();
    });

    it.each<[string | undefined, string]>([
      [undefined, 'missing'],
      ['', 'empty'],
    ])('rejects USER_LIST_CURSOR_HMAC_KEYS %p (%s)', (ring) => {
      expect(errorPaths({ USER_LIST_CURSOR_HMAC_KEYS: ring })).toEqual([
        'USER_LIST_CURSOR_HMAC_KEYS',
      ]);
    });

    it.each([
      [`k1:${b64('c', 31)}`, 'a key of 31 bytes'],
      [`k1:${b64('c')},k1:${b64('d')}`, 'a repeated kid'],
      [`k1:${b64('c')},k2:${b64('c')}`, 'two kids with the same key'],
      [b64('c'), 'no kid'],
      [`k1:`, 'no key'],
      [`k 1:${b64('c')}`, 'a kid with a space'],
      [`${'k'.repeat(33)}:${b64('c')}`, 'a kid of 33 chars'],
      [`k1:${b64('c')}!`, 'a character outside base64'],
      [`k1:${b64('c').replace(/=+$/, '')}`, 'unpadded base64'],
      [`k1:${b64('c')},`, 'a trailing comma'],
    ])('rejects a ring with %s → %s', (ring) => {
      expect(errorPaths({ USER_LIST_CURSOR_HMAC_KEYS: ring })).toEqual([
        'USER_LIST_CURSOR_HMAC_KEYS',
      ]);
    });

    it('never echoes a key in the error message', () => {
      const short = b64('z', 31);
      const message = ringError({ USER_LIST_CURSOR_HMAC_KEYS: `k1:${short}` });

      expect(message).toContain('k1');
      expect(message).not.toContain(short);
    });

    it.each<[string | undefined, string]>([
      [undefined, 'missing'],
      ['', 'empty'],
      ['k/1', 'outside [A-Za-z0-9_-]'],
    ])('rejects USER_LIST_CURSOR_ACTIVE_KEY_ID %p (%s)', (kid) => {
      expect(errorPaths({ USER_LIST_CURSOR_ACTIVE_KEY_ID: kid })).toEqual([
        'USER_LIST_CURSOR_ACTIVE_KEY_ID',
      ]);
    });

    it('rejects an active kid that is not in the ring', () => {
      expect(ringError({ USER_LIST_CURSOR_ACTIVE_KEY_ID: 'k2' })).toContain(
        'USER_LIST_CURSOR_ACTIVE_KEY_ID',
      );
    });

    it('rejects a cursor key whose bytes equal another crypto key', () => {
      const shared = 'j'.repeat(32);
      const message = ringError({
        JWT_ACCESS_SECRET: shared,
        USER_LIST_CURSOR_HMAC_KEYS: `k1:${Buffer.from(shared).toString('base64')}`,
      });

      expect(message).toContain('USER_LIST_CURSOR_HMAC_KEYS[k1]');
      expect(message).toContain('JWT_ACCESS_SECRET');
    });

    it('rejects a cursor key whose base64 text was reused as another key', () => {
      const text = b64('c');
      const message = ringError({
        AUDIT_EMAIL_HMAC_KEY: text,
        USER_LIST_CURSOR_HMAC_KEYS: `k1:${text}`,
      });

      expect(message).toContain('USER_LIST_CURSOR_HMAC_KEYS[k1]');
      expect(message).toContain('AUDIT_EMAIL_HMAC_KEY');
    });

    it('reports only the ring error when Nest validates with abortEarly: false', () => {
      const result = configValidationSchema.validate(
        { ...validEnv, USER_LIST_CURSOR_HMAC_KEYS: 'broken' },
        { abortEarly: false, allowUnknown: true },
      );

      expect(result.error?.details.map((d) => d.path.join('.'))).toEqual([
        'USER_LIST_CURSOR_HMAC_KEYS',
      ]);
    });

    describe('parseCursorKeyRing', () => {
      it('maps each kid to its decoded key bytes, trimming spaces', () => {
        const ring = parseCursorKeyRing(` a:${b64('a')} ,b:${b64('b', 40)}`);

        expect([...ring.keys()]).toEqual(['a', 'b']);
        expect(ring.get('a')).toEqual(Buffer.from('a'.repeat(32)));
        expect(ring.get('b')?.length).toBe(40);
      });
    });
  });

  describe('STORAGE_LOCAL_ROOT (viewing plan "Storage boundary")', () => {
    it("defaults to './storage' (git-ignored)", () => {
      expect((validate().value as Config).STORAGE_LOCAL_ROOT).toBe('./storage');
    });

    it('accepts an absolute path', () => {
      expect(
        (validate({ STORAGE_LOCAL_ROOT: '/srv/photos' }).value as Config)
          .STORAGE_LOCAL_ROOT,
      ).toBe('/srv/photos');
    });

    it('rejects an empty value (it would silently mean "the working directory")', () => {
      expect(errorPaths({ STORAGE_LOCAL_ROOT: '  ' })).toEqual([
        'STORAGE_LOCAL_ROOT',
      ]);
    });
  });

  describe('RBAC_BOOTSTRAP_ADMIN_USER_ID (rbac doc 1.1)', () => {
    it("defaults to '' (no bootstrap)", () => {
      expect((validate().value as Config).RBAC_BOOTSTRAP_ADMIN_USER_ID).toBe(
        '',
      );
    });

    it.each(['', '6f1c2d3e-0000-4000-8000-000000000042'])(
      'accepts %p',
      (value) => {
        expect(
          errorPaths({ RBAC_BOOTSTRAP_ADMIN_USER_ID: value }),
        ).toBeUndefined();
      },
    );

    it('rejects a malformed id: a typo must stop the boot, not silently skip the bootstrap', () => {
      expect(errorPaths({ RBAC_BOOTSTRAP_ADMIN_USER_ID: 'admin' })).toEqual([
        'RBAC_BOOTSTRAP_ADMIN_USER_ID',
      ]);
    });
  });

  describe('photo storage driver (viewing plan Step 10)', () => {
    const PROD = {
      NODE_ENV: 'production',
      PUBLIC_API_BASE_URL: 'https://api.example.test',
    };
    const S3 = { STORAGE_DRIVER: 's3', S3_BUCKET: 'photos' };

    it('defaults to local outside production, with S3 defaults that need no secrets', () => {
      expect(validate().value).toMatchObject({
        STORAGE_DRIVER: 'local',
        S3_REGION: 'us-east-1',
        S3_FORCE_PATH_STYLE: false,
      });
    });

    it('production: no default, the driver must be set', () => {
      expect(errorPaths(PROD)).toEqual(['STORAGE_DRIVER']);
    });

    it('production: local is refused (one instance only)', () => {
      expect(errorPaths({ ...PROD, STORAGE_DRIVER: 'local' })).toEqual([
        'STORAGE_DRIVER',
      ]);
    });

    it('production: s3 with a bucket and no keys (IAM role) is accepted', () => {
      expect(errorPaths({ ...PROD, ...S3 })).toBeUndefined();
    });

    it('s3 requires a bucket; local does not', () => {
      expect(errorPaths({ STORAGE_DRIVER: 's3' })).toEqual(['S3_BUCKET']);
      expect(errorPaths({ STORAGE_DRIVER: 'local' })).toBeUndefined();
    });

    it.each([
      ['Photos', 'upper case'],
      ['ph', 'too short'],
      ['-photos', 'starts with a dash'],
      ['photos/x', 'a slash'],
    ])('rejects the bucket name %p (%s)', (bucket) => {
      expect(errorPaths({ ...S3, S3_BUCKET: bucket })).toEqual(['S3_BUCKET']);
    });

    it('requires the two S3 keys together', () => {
      expect(validate({ ...S3, S3_ACCESS_KEY_ID: 'id' }).error).toBeDefined();
      expect(
        validate({ ...S3, S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 's' })
          .error,
      ).toBeUndefined();
    });

    it('rejects an endpoint that is not http(s), and an unknown driver', () => {
      expect(errorPaths({ ...S3, S3_ENDPOINT: 'ftp://x' })).toEqual([
        'S3_ENDPOINT',
      ]);
      expect(errorPaths({ STORAGE_DRIVER: 'gcs' })).toEqual(['STORAGE_DRIVER']);
    });
  });

  describe('file transformations (common doc §1.1)', () => {
    const SOURCES = ['CSV', 'JSON', 'XML', 'YAML', 'PNG', 'JPEG', 'SVG'];

    it("applies the docs' defaults: 10 MiB in, 50 MiB out, 30 s", () => {
      const value = validate().value as unknown as Record<string, unknown>;

      for (const source of SOURCES) {
        expect(value[`TRANSFORM_MAX_INPUT_BYTES_${source}`]).toBe(10485760);
      }
      expect(value).toMatchObject({
        TRANSFORM_MAX_OUTPUT_BYTES: 52428800,
        TRANSFORM_TIMEOUT_MS: 30000,
        TRANSFORM_MAX_CONCURRENCY: 2,
        TRANSFORM_QUEUE_LIMIT: 20,
      });
      expect(value.TRANSFORM_TEMP_DIR).toMatch(/backend-practice-transform$/);
    });

    it('the timeout can be shortened but never extended past 30 s', () => {
      expect(errorPaths({ TRANSFORM_TIMEOUT_MS: '500' })).toBeUndefined();
      expect(errorPaths({ TRANSFORM_TIMEOUT_MS: '30001' })).toEqual([
        'TRANSFORM_TIMEOUT_MS',
      ]);
    });

    it.each([
      ['TRANSFORM_MAX_INPUT_BYTES_CSV', '0'],
      ['TRANSFORM_MAX_INPUT_BYTES_SVG', '1.5'],
      ['TRANSFORM_MAX_OUTPUT_BYTES', '-1'],
      ['TRANSFORM_MAX_CONCURRENCY', '0'],
      ['TRANSFORM_QUEUE_LIMIT', '-1'],
      ['TRANSFORM_TEMP_DIR', '  '],
    ])('rejects %s=%p', (key, value) => {
      expect(errorPaths({ [key]: value })).toEqual([key]);
    });

    it('accepts an empty waiting line (TRANSFORM_QUEUE_LIMIT=0)', () => {
      expect(errorPaths({ TRANSFORM_QUEUE_LIMIT: '0' })).toBeUndefined();
    });

    it('history and saved results: 90 days each, 60 reads per minute', () => {
      expect(validate().value).toMatchObject({
        TRANSFORM_RESULT_RETENTION_DAYS: 90,
        TRANSFORM_HISTORY_RETENTION_DAYS: 90,
        TRANSFORM_HISTORY_RATE_LIMIT: 60,
      });
    });

    it.each([
      'TRANSFORM_RESULT_RETENTION_DAYS',
      'TRANSFORM_HISTORY_RETENTION_DAYS',
      'TRANSFORM_HISTORY_RATE_LIMIT',
    ])(
      'converts %s from a string and rejects 0, a negative and a fraction',
      (key) => {
        expect(validate({ [key]: '70' }).value).toMatchObject({ [key]: 70 });
        for (const bad of ['0', '-1', '1.5', 'many']) {
          expect(errorPaths({ [key]: bad })).toEqual([key]);
        }
      },
    );

    it.each([
      'TRANSFORM_RESULT_RETENTION_DAYS',
      'TRANSFORM_HISTORY_RETENTION_DAYS',
    ])('%s is at most 10 years: 7776000 was meant as seconds', (key) => {
      expect(errorPaths({ [key]: '3650' })).toBeUndefined();
      expect(errorPaths({ [key]: '7776000' })).toEqual([key]);
    });
  });
});
