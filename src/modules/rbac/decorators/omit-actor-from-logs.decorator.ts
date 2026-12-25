import { SetMetadata } from '@nestjs/common';

export const OMIT_ACTOR_FROM_LOGS_KEY = 'rbac:omitActorFromLogs';

/**
 * Keeps the caller's id out of the `rbac.denied` / `rbac.admitted` lines PermissionGuard writes for
 * this route (or every route of this controller). The decision and the response are unchanged.
 *
 * Used by the deletion routes (deletion doc 1.5: no identifiers in this feature's logs). On other
 * routes the actor id stays: it is what makes a denial auditable.
 */
export const OmitActorFromLogs = () =>
  SetMetadata(OMIT_ACTOR_FROM_LOGS_KEY, true);
