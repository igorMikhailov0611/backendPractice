export interface Config {
  PORT: number;
  NODE_ENV: 'development' | 'production' | 'test';

  /**
   * Cookie secret
   */
  COOKIE_SECRET: string;

  /**
   * Health check options
   */
  HEALTH_CHECK_ENABLED?: boolean;

  /**
   * Throttler options
   */
  THROTTLE_GLOBAL_TTL?: number;
  THROTTLE_GLOBAL_LIMIT?: number;

  /**
   * PostgreSQL database options
   */
  POSTGRES_HOST: string;
  POSTGRES_PORT: number;
  POSTGRES_USER: string;
  POSTGRES_PASSWORD: string;
  POSTGRES_DB: string;
  POSTGRES_SYNCHRONIZE?: boolean;
  POSTGRES_LOGGING?: boolean;
  POSTGRES_MIGRATIONS_RUN?: boolean;

  /** Serve the OpenAPI description + Swagger UI at /docs (mentor's doc §1.6). Off by default. */
  API_DOCS_ENABLED?: boolean;

  /** One JSON object per log line (for a log collector) instead of Nest's coloured text. Off by default. */
  LOG_JSON?: boolean;

  /**
   * Registration (spec §2 "Registration Flow")
   */
  REGISTRATION_EMAIL_CONFIRMATION_ENABLED?: boolean;
  REGISTRATION_CONFIRMATION_METHOD?: 'otp' | 'magic_link';
  /** Max POST /auth/register requests per minute per IP (mentor's doc §1.6) */
  REGISTRATION_RATE_LIMIT?: number;

  /**
   * HMAC key for OTP / magic-link secrets (spec §1 "Cryptographic Keys": >= 32 bytes)
   */
  LOGIN_CHALLENGE_HMAC_KEY: string;

  /**
   * Authentication (mentor's authentication_requirements.md §1.1, §1.3.3)
   */
  /** HS256 key for access JWTs (>= 32 bytes, differs from every other crypto key) */
  JWT_ACCESS_SECRET: string;
  /** HS256 key for refresh JWTs (>= 32 bytes, differs from every other crypto key) */
  JWT_REFRESH_SECRET: string;
  /** HMAC key for the irreversible email identifier in logs and login_failures (mentor 1.5) */
  AUDIT_EMAIL_HMAC_KEY: string;
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
  LOGIN_EMAIL_CONFIRMATION_ENABLED?: boolean;
  LOGIN_EMAIL_CONFIRMATION_METHOD?: 'otp' | 'magic_link';
  /** Comma-separated exact origins allowed by CORS and the CSRF check. Empty = same-origin only */
  TRUSTED_ORIGINS?: string;
  /** true → both auth cookies get SameSite=None; Secure (frontend on another site) */
  AUTH_COOKIE_CROSS_SITE?: boolean;
  /** Max login / refresh requests per minute per IP (mentor 1.6) */
  AUTH_RATE_LIMIT?: number;

  /**
   * Outgoing mail (SMTP)
   */
  SMTP_HOST: string;
  SMTP_PORT: number;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  SMTP_FROM: string;

  /**
   * Frontend origin used to build links in emails (magic link)
   */
  FRONTEND_BASE_URL: string;

  /**
   * Public address of this API, used to build absolute links that point back at it
   * (user viewing: `photoUrl` = `${PUBLIC_API_BASE_URL}/users/{id}/photo`). No trailing slash;
   * https is required when NODE_ENV=production.
   */
  PUBLIC_API_BASE_URL: string;

  /**
   * Root directory of the local photo storage (user viewing plan "Storage boundary"). Relative paths
   * are resolved against the working directory. Local storage is for one instance in development or
   * test only: StorageModule refuses it when NODE_ENV=production.
   */
  STORAGE_LOCAL_ROOT?: string;

  /**
   * Which photo storage runs (viewing plan Step 10). `local`: one directory, one instance, dev/test
   * only. `s3`: any S3-compatible store (AWS S3, MinIO, SeaweedFS…), required when NODE_ENV=production.
   */
  STORAGE_DRIVER?: 'local' | 's3';

  /** S3 driver: the bucket that holds the photos. Required when STORAGE_DRIVER=s3. */
  S3_BUCKET?: string;
  S3_REGION?: string;
  /** Unset = AWS itself. Set for a self-hosted store, e.g. `http://localhost:8333`. */
  S3_ENDPOINT?: string;
  /** `bucket` in the PATH (`host/bucket/key`), not the hostname: what self-hosted stores expect. */
  S3_FORCE_PATH_STYLE?: boolean;
  /**
   * Both or neither. Neither = the SDK's default credential chain (e.g. an IAM role in production),
   * so no long-lived key has to live in the environment there.
   */
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;

  /**
   * Max `GET /users/{id}` + `GET /users/{id}/photo` requests per minute per AUTHENTICATED USER
   * (not per IP): for the caller's own id, and for anyone else's (all foreign ids share one bucket).
   */
  PROFILE_RATE_LIMIT_SELF?: number;
  PROFILE_RATE_LIMIT_FOREIGN?: number;

  /**
   * User update (user_update_requirements.md §1.1, §1.6)
   */
  /** How the new mailbox is confirmed. The server picks it; the client never sends `method`. */
  EMAIL_CHANGE_METHOD?: 'otp' | 'magic_link';
  /** HMAC key for email-change OTP / magic-link secrets (>= 32 bytes, differs from every other crypto key) */
  EMAIL_CHANGE_HMAC_KEY: string;
  /** Max PATCH /users/{id} + PUT/DELETE photo requests per hour per AUTHENTICATED USER */
  PROFILE_WRITE_RATE_LIMIT?: number;
  /** Max email-change messages (initiate + resend) per hour per AUTHENTICATED USER */
  EMAIL_CHANGE_RATE_LIMIT?: number;
  /** Run the in-process background workers (storage cleanup, orphan reconciler). false in e2e. */
  JOBS_ENABLED?: boolean;

  /**
   * User deletion (user_deletion_requirements.md §1.1, §1.6)
   */
  /** How Self confirms deletion: a code or a link to the CURRENT address. The server picks it. */
  DELETION_CONFIRMATION_METHOD?: 'otp' | 'magic_link';
  /** HMAC key for deletion OTP / magic-link secrets (>= 32 bytes, differs from every other crypto key) */
  DELETION_CHALLENGE_HMAC_KEY: string;
  /** How long a claimed deletion job is held by one worker run before another may take it over */
  DELETION_WORKER_LEASE_SECONDS?: number;
  /** Max deletion-challenge messages (initiate + resend) per hour per AUTHENTICATED USER */
  DELETION_CHALLENGE_RATE_LIMIT?: number;
  /** Max GET /users/{id}/deletion-status requests per minute per IP (receipt guessing) */
  DELETION_STATUS_RATE_LIMIT?: number;

  /**
   * User listing (user_listing_requirements.md §1.1, §1.6)
   */
  /** `kid` used to sign NEW cursors; must be one of the kids in USER_LIST_CURSOR_HMAC_KEYS */
  USER_LIST_CURSOR_ACTIVE_KEY_ID: string;
  /**
   * Cursor key ring `kid:base64,kid:base64`: each key >= 32 decoded bytes, unique kids, distinct from
   * every other crypto key. Keep a rotated-out key >= 15 min 30 s (cursor TTL + clock skew).
   */
  USER_LIST_CURSOR_HMAC_KEYS: string;
  /** Max GET /admin/users requests per minute per AUTHENTICATED USER */
  USER_LIST_RATE_LIMIT_USER?: number;
  /** Max GET /admin/users requests per minute per IP */
  USER_LIST_RATE_LIMIT_IP?: number;

  /**
   * File transformations (transformations_common_requirements.md §1.1, §1.6)
   */
  /** Max uploaded file size per SOURCE format, in bytes. Default 10 MiB each */
  TRANSFORM_MAX_INPUT_BYTES_CSV?: number;
  TRANSFORM_MAX_INPUT_BYTES_JSON?: number;
  TRANSFORM_MAX_INPUT_BYTES_XML?: number;
  TRANSFORM_MAX_INPUT_BYTES_YAML?: number;
  TRANSFORM_MAX_INPUT_BYTES_PNG?: number;
  TRANSFORM_MAX_INPUT_BYTES_JPEG?: number;
  TRANSFORM_MAX_INPUT_BYTES_SVG?: number;
  /** Max result size in bytes, any format. Default 50 MiB */
  TRANSFORM_MAX_OUTPUT_BYTES?: number;
  /** Deadline for one conversion, waiting for a free slot included. Default and maximum 30 s */
  TRANSFORM_TIMEOUT_MS?: number;
  /** How many conversion processes may run at once in this instance */
  TRANSFORM_MAX_CONCURRENCY?: number;
  /** How many more conversions may wait for a slot; beyond that → 503 */
  TRANSFORM_QUEUE_LIMIT?: number;
  /** Private directory for uploads and results while a request runs. Never served over HTTP */
  TRANSFORM_TEMP_DIR?: string;
  /** Days a saved result (`save=true`) can be downloaded. Default 90 (transformations_storage_requirements.md §1.1) */
  TRANSFORM_RESULT_RETENTION_DAYS?: number;
  /** Days a history row is kept. Default 90 (transformations_history_requirements.md §1.1). Its saved file never outlives it */
  TRANSFORM_HISTORY_RETENTION_DAYS?: number;
  /** Max history reads (own + admin together) per minute per AUTHENTICATED USER */
  TRANSFORM_HISTORY_RATE_LIMIT?: number;

  /**
   * RBAC (rbac_requirements.md §1.1): the existing user who gets `admin` from the initial load.
   * Read only by the bootstrap, which runs only while the RBAC tables are empty. '' = skip it.
   */
  RBAC_BOOTSTRAP_ADMIN_USER_ID?: string;
}
