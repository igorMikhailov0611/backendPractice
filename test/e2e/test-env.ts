import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { config } from 'dotenv';

/**
 * Runs before every e2e file (jest `setupFiles`) and in `globalSetup`, BEFORE AppModule is imported.
 * @nestjs/config gives real environment variables priority over .env, so whatever we set here wins.
 *
 * Idempotent: `globalSetup` and each test file both run it.
 */
config(); // .env → process.env (values that are already set are kept)

const devDatabase = process.env.POSTGRES_DB ?? 'backend_practice';

// Never the dev database: e2e tests TRUNCATE tables between tests.
process.env.POSTGRES_DB = devDatabase.endsWith('_test')
  ? devDatabase
  : `${devDatabase}_test`;

// The schema comes from the real migrations, applied when the app boots.
process.env.POSTGRES_MIGRATIONS_RUN = 'true';

// All requests come from one IP (app.inject → 127.0.0.1). Rate limits are not what these tests check.
process.env.THROTTLE_GLOBAL_LIMIT = '1000';
process.env.REGISTRATION_RATE_LIMIT = '1000';
process.env.AUTH_RATE_LIMIT = '1000';
// Per-user write budgets (hourly): lowered only by users-rate-limit.e2e-spec.ts, via overrideConfig.
process.env.PROFILE_WRITE_RATE_LIMIT = '1000';
process.env.EMAIL_CHANGE_RATE_LIMIT = '1000';
process.env.DELETION_CHALLENGE_RATE_LIMIT = '1000';
process.env.DELETION_STATUS_RATE_LIMIT = '1000';
// User list: the per-IP limit is read once at boot (lowered only by users-list-ip-limit.e2e-spec.ts);
// the per-actor one per request (lowered by users-list.e2e-spec.ts via overrideConfig).
process.env.USER_LIST_RATE_LIMIT_IP = '1000';
process.env.USER_LIST_RATE_LIMIT_USER = '1000';
process.env.TRANSFORM_HISTORY_RATE_LIMIT = '1000';

// A fixed allowlist, independent of the developer's .env, for the CSRF tests.
process.env.TRUSTED_ORIGINS = 'https://app.e2e.test';

process.env.API_DOCS_ENABLED = 'false';

// A fixed API address, so e2e tests can assert the exact photoUrl whatever the developer's .env says.
process.env.PUBLIC_API_BASE_URL = 'https://api.e2e.test';

// No bootstrap at app start, whatever the developer's .env says: tests seed the policy themselves
// (test/e2e/rbac.ts) or run the bootstrap explicitly (rbac-bootstrap.e2e-spec.ts).
process.env.RBAC_BOOTSTRAP_ADMIN_USER_ID = '';

// Photos live in a throwaway directory, never the developer's ./storage. StorageModule resolves the
// root ONCE at boot, so it must be set here (overrideConfig would be too late). Tests write the
// files they need with `writePhoto` (users-photo.e2e-spec.ts).
process.env.STORAGE_LOCAL_ROOT = join(tmpdir(), 'backend-practice-e2e-storage');

// Conversions get their own throwaway directory too; tests check that it is empty afterwards.
process.env.TRANSFORM_TEMP_DIR = join(
  tmpdir(),
  'backend-practice-e2e-transform',
);

// The HTTP e2e tests write photos as files under the root above, so the app must use the local driver
// whatever the developer's .env says. The S3 driver is tested on its own: storage-s3.e2e-spec.ts.
process.env.STORAGE_DRIVER = 'local';

// Fixed user-list cursor keys, whatever the developer's .env says (and even if it has none yet).
// Read once at boot by the UserListCursor factory, so overrideConfig could not change them later.
process.env.USER_LIST_CURSOR_ACTIVE_KEY_ID = 'e2e';
process.env.USER_LIST_CURSOR_HMAC_KEYS = `e2e:${Buffer.alloc(32, 7).toString('base64')}`;

// Background workers never run on their own timer in e2e: tests call `worker.tick()` directly,
// so a job cannot be picked up halfway through an assertion.
process.env.JOBS_ENABLED = 'false';
