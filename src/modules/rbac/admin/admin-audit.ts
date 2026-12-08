import { HttpException, Logger } from '@nestjs/common';

import { isDatabaseUnavailable } from '@/core/database/postgres-errors';

/** `read` only ever appears on a rejected GET (AdminAuditInterceptor): reads are not audited on success. */
export type AdminOp = 'read' | 'create' | 'replace' | 'delete';
export type AdminEntity = 'role' | 'permission' | 'grant' | 'user_roles';

/** What a committed policy write reports back: the entity id, the new version, the response value. */
export interface Written<T> {
  id: string;
  version: number;
  value: T;
}

export interface AdminAuditContext {
  actorUserId: string;
  op: AdminOp;
  entity: AdminEntity;
  /** Known before the write for replace/delete (path param); unknown for create. */
  id?: string;
  /** The HTTP status of a success: 201, 200 or 204. */
  successStatus: number;
}

/**
 * Runs one policy write and logs exactly one audit line for it (rbac doc 1.5, plan A7):
 *   rbac.admin actorUserId= op= entity= id= version= result=
 *
 * Wraps the transaction from OUTSIDE: the line is written after commit or rollback, so
 * `result=201` really means "committed", and a rejected write logs `version=-` (rolled back).
 * Never logs the body, the name or the description.
 */
export async function audited<T>(
  logger: Logger,
  ctx: AdminAuditContext,
  write: () => Promise<Written<T>>,
): Promise<T> {
  const prefix = `rbac.admin actorUserId=${ctx.actorUserId} op=${ctx.op} entity=${ctx.entity}`;
  try {
    const { id, version, value } = await write();
    logger.log(
      `${prefix} id=${id} version=${version} result=${ctx.successStatus}`,
    );
    return value;
  } catch (error) {
    logger.warn(
      `${prefix} id=${ctx.id ?? '-'} version=- result=${resultOf(error)}`,
    );
    markAudited(error);
    throw error;
  }
}

/**
 * Errors this module has already written an audit line for. AdminAuditInterceptor (the outer
 * layer, which also sees pipe errors) skips these, so a rejected write is logged exactly once.
 * A WeakSet: it never keeps an error object alive after the request is done.
 */
const auditedErrors = new WeakSet<object>();

function markAudited(error: unknown): void {
  if (typeof error === 'object' && error !== null) auditedErrors.add(error);
}

export function wasAudited(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && auditedErrors.has(error)
  );
}

/** The status the global filter will send for this error. */
export const resultOf = (error: unknown): number => {
  if (error instanceof HttpException) return error.getStatus();
  return isDatabaseUnavailable(error) ? 503 : 500;
};
