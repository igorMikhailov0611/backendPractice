import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Joi from 'joi';

import { Config } from './config.types';

/**
 * Spec §1 "Cryptographic Keys": secrets must be >= `min` bytes (256 bits for 32),
 * otherwise bootstrap halts. Used as `Joi.string().custom(minBytes(32))`.
 *
 * Joi custom validator contract: return `value` when it is valid, or return
 * `helpers.message({ custom: '...' })` to fail with a readable message.
 */
export const minBytes =
  (min: number): Joi.CustomValidator<string> =>
  (value, helpers) => {
    const byteLength = Buffer.byteLength(value, 'utf8');
    if (byteLength < min) {
      return helpers.message({
        custom: `must be at least ${min} bytes (got ${byteLength})`,
      });
    }
    return value;
  };

/**
 * `TRUSTED_ORIGINS` → list of origins. Shared by the validator and `main.ts` (CORS),
 * so both always read the value the same way.
 */
export const parseTrustedOrigins = (raw: string | undefined): string[] =>
  (raw ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

/**
 * Every entry must be an exact http(s) origin: scheme + host (+ port), no path, no trailing
 * slash, no wildcard. The browser sends `Origin` in exactly this form, and CORS/CSRF compare
 * strings exactly, so `https://app.test/` would never match anything.
 */
const exactOrigins: Joi.CustomValidator<string> = (value, helpers) => {
  for (const origin of parseTrustedOrigins(value)) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return helpers.message({ custom: `"${origin}" is not a valid origin` });
    }
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.origin !== origin
    ) {
      return helpers.message({
        custom: `"${origin}" must be an exact origin like https://app.example.com`,
      });
    }
  }
  return value;
};

/**
 * `PUBLIC_API_BASE_URL` shape. The scheme (http/https, https-only in production) is already checked by
 * `.uri()` inside `.when('NODE_ENV')`; this validator checks the rest of the value, which is glued in
 * front of `/users/{id}/photo`, so anything after the host/path would corrupt every photoUrl.
 *
 * Contract: return `value` when it is valid, otherwise `helpers.message({ custom: '...' })`.
 */
export const apiBaseUrl: Joi.CustomValidator<string> = (value, helpers) => {
  // Never echo `value` in a message: it may hold credentials, and boot errors end up in CI/container logs.
  // `new URL` normalizes `https://api.test` to pathname '/', so the trailing slash is checked on the raw string.
  if (value.endsWith('/')) {
    return helpers.message({ custom: 'must not end with a slash' });
  }
  const parsed = new URL(value);
  if (parsed.username || parsed.password) {
    return helpers.message({ custom: 'must not contain credentials' });
  }
  if (parsed.search || parsed.hash) {
    return helpers.message({
      custom: 'must not contain a query string or a fragment',
    });
  }
  // A path prefix (https://example.com/api, behind a reverse proxy) is allowed.
  return value;
};

/** `kid` = short, non-secret label written into every cursor payload (listing doc "Cursor integrity"). */
export const CURSOR_KID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/** Canonical padded base64 only: `Buffer.from(…, 'base64')` silently skips bad characters, so it can't be trusted alone. */
const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export type CursorKeyRing = ReadonlyMap<string, Buffer>;

/**
 * `USER_LIST_CURSOR_HMAC_KEYS` = `kid:base64,kid:base64` → kid → raw key bytes. Shared by the validator
 * below and by `UserListCursor` (step C3), so boot and runtime read the ring the same way.
 *
 * Throws on the first bad entry. The message names the entry's position or `kid`, never a key value,
 * because boot errors end up in CI and container logs.
 */
export const parseCursorKeyRing = (raw: string): CursorKeyRing => {
  const ring = new Map<string, Buffer>();
  const entries = raw.split(',').map((entry) => entry.trim());
  entries.forEach((entry, index) => {
    const separator = entry.indexOf(':');
    const kid = separator === -1 ? '' : entry.slice(0, separator);
    const encoded = separator === -1 ? '' : entry.slice(separator + 1);
    if (!CURSOR_KID_PATTERN.test(kid) || !BASE64_PATTERN.test(encoded)) {
      throw new Error(
        `entry #${index + 1} must look like kid:base64 (kid = 1-32 of [A-Za-z0-9_-])`,
      );
    }
    if (ring.has(kid)) {
      throw new Error(`kid "${kid}" appears more than once`);
    }
    const key = Buffer.from(encoded, 'base64');
    if (key.length < 32) {
      throw new Error(
        `key "${kid}" must decode to at least 32 bytes (got ${key.length})`,
      );
    }
    for (const [otherKid, otherKey] of ring) {
      if (otherKey.equals(key)) {
        throw new Error(`key "${kid}" must differ from key "${otherKid}"`);
      }
    }
    ring.set(kid, key);
  });
  return ring;
};

/** Joi wrapper around `parseCursorKeyRing`: turns its throw into a readable boot error. */
const cursorKeyRing: Joi.CustomValidator<string> = (value, helpers) => {
  try {
    parseCursorKeyRing(value);
  } catch (error) {
    return helpers.message({ custom: (error as Error).message });
  }
  return value;
};

/** Crypto keys that must all hold different values (mentor 1.1: "общий ключ … запрещён"). */
export const DISTINCT_SECRET_KEYS = [
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
  'LOGIN_CHALLENGE_HMAC_KEY',
  'AUDIT_EMAIL_HMAC_KEY',
  'EMAIL_CHANGE_HMAC_KEY',
  'DELETION_CHALLENGE_HMAC_KEY',
] as const satisfies readonly (keyof Config)[];

/**
 * Object-level rule: runs after every single key has passed its own checks, and sees the
 * whole config at once. Per-key rules can't do this, because each one sees only its own value.
 *
 * Contract: return `value` if all DISTINCT_SECRET_KEYS differ, otherwise
 * `helpers.message({ custom: '...' })` naming the clashing keys, never their values.
 */
export const distinctSecrets: Joi.CustomValidator<Config> = (
  value,
  helpers,
) => {
  // Compared as bytes (hex): the string secrets are used as UTF-8, the cursor keys as decoded base64.
  const seen = new Map<string, string>();
  const clash = (bytes: Buffer, name: string) => {
    const hex = bytes.toString('hex');
    const other = seen.get(hex);
    if (other !== undefined) {
      return helpers.message({ custom: `${name} must differ from ${other}` });
    }
    seen.set(hex, name);
    return undefined;
  };

  for (const key of DISTINCT_SECRET_KEYS) {
    const error = clash(Buffer.from(String(value[key]), 'utf8'), key);
    if (error) return error;
  }

  // Listing plan "Config": every cursor key differs from every other crypto key. Both the decoded
  // bytes and the base64 text itself count, so pasting one string into two variables is caught.
  let ring: CursorKeyRing;
  try {
    ring = parseCursorKeyRing(String(value.USER_LIST_CURSOR_HMAC_KEYS));
  } catch {
    // Already reported by the per-key `cursorKeyRing` rule; nothing more to compare.
    return value;
  }
  for (const entry of value.USER_LIST_CURSOR_HMAC_KEYS.split(',')) {
    const [kid, encoded] = entry.trim().split(':');
    const name = `USER_LIST_CURSOR_HMAC_KEYS[${kid}]`;
    const error =
      clash(ring.get(kid)!, name) ?? clash(Buffer.from(encoded, 'utf8'), name);
    if (error) return error;
  }

  // Listing plan "Config": the active kid must exist in the ring, or the first page couldn't be signed.
  if (!ring.has(value.USER_LIST_CURSOR_ACTIVE_KEY_ID)) {
    return helpers.message({
      custom:
        'USER_LIST_CURSOR_ACTIVE_KEY_ID must name a kid from USER_LIST_CURSOR_HMAC_KEYS',
    });
  }

  return value;
};

const MIB = 1024 * 1024;

/** A size limit in whole bytes. At least 1: `0` would refuse every file, which is never intended. */
const byteLimit = (defaultBytes: number) =>
  Joi.number().integer().min(1).optional().default(defaultBytes);

/** The hard limit from spec §1 (504 row). Config may shorten it (tests do), never extend it. */
const TRANSFORM_MAX_TIMEOUT_MS = 30_000;

/**
 * A retention period in whole days. At least 1: `0` would delete everything at the next cleanup. The
 * upper bound (10 years) catches a value meant as seconds or milliseconds, which would keep data for ever.
 */
const retentionDays = () =>
  Joi.number().integer().min(1).max(3650).optional().default(90);

export const configValidationSchema = Joi.object<Config>({
  PORT: Joi.number().port().required(),
  // 'test': Jest always sets NODE_ENV=test, and real env vars win over .env.
  NODE_ENV: Joi.string().valid('development', 'production', 'test').required(),

  /**
   * Cookie secret
   */
  COOKIE_SECRET: Joi.string().required(),

  /**
   * Health check options
   */
  HEALTH_CHECK_ENABLED: Joi.boolean().optional().default(false),

  /**
   * Throttler options
   */
  THROTTLE_GLOBAL_TTL: Joi.number().optional().default(10000),
  THROTTLE_GLOBAL_LIMIT: Joi.number().optional().default(10),

  /**
   * PostgreSQL database options
   */
  POSTGRES_HOST: Joi.string().hostname().required(),
  POSTGRES_PORT: Joi.number().port().required(),
  POSTGRES_USER: Joi.string().required(),
  POSTGRES_PASSWORD: Joi.string().required(),
  POSTGRES_DB: Joi.string().required(),
  POSTGRES_SYNCHRONIZE: Joi.boolean().optional().default(false),
  POSTGRES_LOGGING: Joi.boolean().optional().default(false),
  POSTGRES_MIGRATIONS_RUN: Joi.boolean().optional().default(false),

  /**
   * API docs at /docs. Off unless asked for: a public map of every endpoint helps attackers more than users.
   */
  API_DOCS_ENABLED: Joi.boolean().optional().default(false),

  /** Structured logs (mentor 1.5): one JSON object per line. Text is easier to read locally. */
  LOG_JSON: Joi.boolean().optional().default(false),

  /**
   * Registration (spec §2 "Registration Flow")
   */
  REGISTRATION_EMAIL_CONFIRMATION_ENABLED: Joi.boolean()
    .optional()
    .default(false),
  REGISTRATION_CONFIRMATION_METHOD: Joi.string()
    .valid('otp', 'magic_link')
    .optional()
    .default('otp'),
  REGISTRATION_RATE_LIMIT: Joi.number().integer().min(1).optional().default(10),

  /**
   * HMAC key for OTP / magic-link secrets
   */
  LOGIN_CHALLENGE_HMAC_KEY: Joi.string().required().custom(minBytes(32)),

  /**
   * Authentication. No defaults for keys, issuer or audience: a missing value must stop the
   * boot, never be replaced by a test value or a key generated at startup (mentor 1.1).
   */
  JWT_ACCESS_SECRET: Joi.string().required().custom(minBytes(32)),
  JWT_REFRESH_SECRET: Joi.string().required().custom(minBytes(32)),
  AUDIT_EMAIL_HMAC_KEY: Joi.string().required().custom(minBytes(32)),
  JWT_ISSUER: Joi.string().required(),
  JWT_AUDIENCE: Joi.string().required(),
  LOGIN_EMAIL_CONFIRMATION_ENABLED: Joi.boolean().optional().default(false),
  LOGIN_EMAIL_CONFIRMATION_METHOD: Joi.string()
    .valid('otp', 'magic_link')
    .optional()
    .default('otp'),
  TRUSTED_ORIGINS: Joi.string()
    .allow('')
    .optional()
    .default('')
    .custom(exactOrigins),
  AUTH_COOKIE_CROSS_SITE: Joi.boolean().optional().default(false),
  AUTH_RATE_LIMIT: Joi.number().integer().min(1).optional().default(30),

  /**
   * Outgoing mail (SMTP). User and password are optional (Mailpit needs none),
   * but must be given together — see `.and()` below.
   */
  SMTP_HOST: Joi.string().hostname().required(),
  SMTP_PORT: Joi.number().port().required(),
  SMTP_USER: Joi.string().optional(),
  SMTP_PASS: Joi.string().optional(),
  SMTP_FROM: Joi.string().required(),

  /**
   * Frontend origin used to build links in emails
   */
  FRONTEND_BASE_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .required(),

  /**
   * Public API address for absolute links back to this API (user viewing: photoUrl).
   * No default: a wrong guess would put a broken URL in every profile. Plain http would let
   * a network attacker see and swap the photo request, so production needs https.
   */
  PUBLIC_API_BASE_URL: Joi.string()
    .required()
    .when('NODE_ENV', {
      is: 'production',
      then: Joi.string().uri({ scheme: ['https'] }),
      otherwise: Joi.string().uri({ scheme: ['http', 'https'] }),
    })
    .custom(apiBaseUrl),

  /** Local photo storage root. Read only when STORAGE_DRIVER=local. */
  STORAGE_LOCAL_ROOT: Joi.string()
    .trim()
    .min(1)
    .optional()
    .default('./storage'),

  /**
   * Photo storage driver. Production must say `s3` EXPLICITLY: no default there, because a default
   * of `local` would boot an instance that writes photos the other instances can never see.
   * (A Joi default is not validated against the rules, so the production branch has none.)
   */
  STORAGE_DRIVER: Joi.when('NODE_ENV', {
    is: 'production',
    then: Joi.string().valid('s3').required(),
    otherwise: Joi.string().valid('local', 's3').default('local'),
  }),

  /** S3 bucket naming rules (3–63 chars, lowercase, digits, `.` and `-`, alphanumeric at both ends). */
  S3_BUCKET: Joi.string()
    .pattern(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)
    .when('STORAGE_DRIVER', {
      is: 's3',
      then: Joi.required(),
      otherwise: Joi.optional(),
    }),
  S3_REGION: Joi.string().trim().min(1).optional().default('us-east-1'),
  S3_ENDPOINT: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .optional(),
  S3_FORCE_PATH_STYLE: Joi.boolean().optional().default(false),
  // Pairing (both or neither) is checked by `.and(...)` below.
  S3_ACCESS_KEY_ID: Joi.string().min(1).optional(),
  S3_SECRET_ACCESS_KEY: Joi.string().min(1).optional(),

  /**
   * Per-USER limits on profile + photo reads, per minute (viewing doc 1.6). Two buckets: reading
   * your own data is cheap and normal, reading other people's is what scraping looks like.
   */
  PROFILE_RATE_LIMIT_SELF: Joi.number()
    .integer()
    .min(1)
    .optional()
    .default(120),
  PROFILE_RATE_LIMIT_FOREIGN: Joi.number()
    .integer()
    .min(1)
    .optional()
    .default(60),

  /**
   * User update (update doc §1.1, §1.6). Same shape as the auth keys above: the HMAC key has
   * no default (a missing key must stop the boot), the method and the limits have safe defaults.
   */
  EMAIL_CHANGE_METHOD: Joi.string()
    .valid('otp', 'magic_link')
    .optional()
    .default('otp'),
  EMAIL_CHANGE_HMAC_KEY: Joi.string().required().custom(minBytes(32)),
  PROFILE_WRITE_RATE_LIMIT: Joi.number()
    .integer()
    .min(1)
    .optional()
    .default(30),
  EMAIL_CHANGE_RATE_LIMIT: Joi.number().integer().min(1).optional().default(5),
  JOBS_ENABLED: Joi.boolean().optional().default(true),

  /**
   * User deletion (deletion doc §1.1, §1.6). Same shape as the update keys: the HMAC key has no
   * default, the rest have the doc's values as defaults.
   */
  DELETION_CONFIRMATION_METHOD: Joi.string()
    .valid('otp', 'magic_link')
    .optional()
    .default('otp'),
  DELETION_CHALLENGE_HMAC_KEY: Joi.string().required().custom(minBytes(32)),
  DELETION_WORKER_LEASE_SECONDS: Joi.number()
    .integer()
    .min(30)
    .optional()
    .default(300),
  DELETION_CHALLENGE_RATE_LIMIT: Joi.number()
    .integer()
    .min(1)
    .optional()
    .default(5),
  DELETION_STATUS_RATE_LIMIT: Joi.number()
    .integer()
    .min(1)
    .optional()
    .default(60),

  /**
   * User listing (listing doc 1.1, plan "Config"). Both cursor keys have no default: a missing ring
   * must stop the boot. "Active kid is in the ring" and "differs from other keys" need the whole
   * config, so they're checked in `distinctSecrets` below.
   */
  USER_LIST_CURSOR_ACTIVE_KEY_ID: Joi.string()
    .required()
    .pattern(CURSOR_KID_PATTERN),
  USER_LIST_CURSOR_HMAC_KEYS: Joi.string().required().custom(cursorKeyRing),
  USER_LIST_RATE_LIMIT_USER: Joi.number()
    .integer()
    .min(1)
    .optional()
    .default(60),
  USER_LIST_RATE_LIMIT_IP: Joi.number()
    .integer()
    .min(1)
    .optional()
    .default(120),

  /**
   * File transformations (common doc §1.1, §1.6; text and image docs §1.1). Limits are per SOURCE
   * format: 10 MiB of XML and 10 MiB of PNG cost very different amounts of memory to open.
   */
  TRANSFORM_MAX_INPUT_BYTES_CSV: byteLimit(10 * MIB),
  TRANSFORM_MAX_INPUT_BYTES_JSON: byteLimit(10 * MIB),
  TRANSFORM_MAX_INPUT_BYTES_XML: byteLimit(10 * MIB),
  TRANSFORM_MAX_INPUT_BYTES_YAML: byteLimit(10 * MIB),
  TRANSFORM_MAX_INPUT_BYTES_PNG: byteLimit(10 * MIB),
  TRANSFORM_MAX_INPUT_BYTES_JPEG: byteLimit(10 * MIB),
  TRANSFORM_MAX_INPUT_BYTES_SVG: byteLimit(10 * MIB),
  TRANSFORM_MAX_OUTPUT_BYTES: byteLimit(50 * MIB),
  TRANSFORM_TIMEOUT_MS: Joi.number()
    .integer()
    .min(1)
    .max(TRANSFORM_MAX_TIMEOUT_MS)
    .optional()
    .default(TRANSFORM_MAX_TIMEOUT_MS),
  TRANSFORM_MAX_CONCURRENCY: Joi.number()
    .integer()
    .min(1)
    .optional()
    .default(2),
  // 0 is valid: no waiting line, a busy instance answers 503 at once.
  TRANSFORM_QUEUE_LIMIT: Joi.number().integer().min(0).optional().default(20),
  TRANSFORM_TEMP_DIR: Joi.string()
    .trim()
    .min(1)
    .optional()
    .default(join(tmpdir(), 'backend-practice-transform')),
  // History doc §1.1 and §1.6, storage doc §1.1.
  TRANSFORM_RESULT_RETENTION_DAYS: retentionDays(),
  TRANSFORM_HISTORY_RETENTION_DAYS: retentionDays(),
  TRANSFORM_HISTORY_RATE_LIMIT: Joi.number()
    .integer()
    .min(1)
    .optional()
    .default(60),

  /**
   * RBAC initial load. A malformed id stops the boot (a typo must not silently skip the bootstrap);
   * '' or unset = no bootstrap, the empty policy denies everything until it is set.
   */
  RBAC_BOOTSTRAP_ADMIN_USER_ID: Joi.string()
    .uuid()
    .allow('')
    .optional()
    .default(''),
})
  .and('SMTP_USER', 'SMTP_PASS')
  .and('S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY')
  .custom(distinctSecrets);
