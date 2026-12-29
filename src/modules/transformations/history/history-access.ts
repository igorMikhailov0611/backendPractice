import { ApiException } from '@/core/http/api-exception';

/** Who reads whose data, already allowed by the route's permission. */
export interface HistoryAccess {
  actorUserId: string;
  ownerUserId: string;
  /** Which route it was, not whether the ids are equal: an admin may open their own history as admin. */
  scope: 'own' | 'any';
}

export const ownAccess = (userId: string): HistoryAccess => ({
  actorUserId: userId,
  ownerUserId: userId,
  scope: 'own',
});

export const adminAccess = (
  actorUserId: string,
  targetUserId: string,
): HistoryAccess => ({ actorUserId, ownerUserId: targetUserId, scope: 'any' });

/** The first part of an audit line (history doc 1.5, storage doc 1.5). The target only for an admin. */
export const auditAccess = (access: HistoryAccess): string =>
  `actorUserId=${access.actorUserId} scope=${access.scope}` +
  (access.scope === 'any' ? ` targetUserId=${access.ownerUserId}` : '');

/** What an audit line says about a failure: our own code, never a library message. */
export const auditResult = (error: unknown): string =>
  error instanceof ApiException ? error.code : 'internal_error';

export const elapsedMs = (started: number): number =>
  Math.round(performance.now() - started);
