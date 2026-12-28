/**
 * Side-effect module for users-list-ip-limit.e2e-spec.ts: lowers the per-IP user-list limit.
 * It must be that file's FIRST import: the named throttlers read their limits once, when the
 * AppModule boots, and `test-env.ts` sets the value to 1000 for every other e2e file.
 * Same pattern as `low-status-limit.ts`.
 */
export const LOW_USER_LIST_IP_LIMIT = 3;

process.env.USER_LIST_RATE_LIMIT_IP = String(LOW_USER_LIST_IP_LIMIT);
