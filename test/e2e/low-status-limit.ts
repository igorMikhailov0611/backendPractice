/**
 * Side-effect module for users-deletion-status-limit.e2e-spec.ts: lowers the per-IP status limit.
 * It must be that file's FIRST import: `ConfigModule.forRoot()` validates and snapshots `process.env`
 * when the AppModule file is imported (decorators run at import time), and imports are evaluated in
 * the order they are written. `test-env.ts` resets the value to 1000 before every other e2e file.
 */
export const LOW_STATUS_LIMIT = 3;

process.env.DELETION_STATUS_RATE_LIMIT = String(LOW_STATUS_LIMIT);
