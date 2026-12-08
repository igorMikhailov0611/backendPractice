import {
  applyDecorators,
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
  SetMetadata,
  UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { catchError, Observable, throwError } from 'rxjs';
import { isUUID } from 'class-validator';

import {
  type AdminEntity,
  type AdminOp,
  resultOf,
  wasAudited,
} from './admin-audit';

const ADMIN_AUDIT_ENTITY = 'rbac:admin-audit-entity';

/**
 * On an `/admin/rbac/*` controller class: which entity it manages, plus the interceptor that audits
 * requests rejected BEFORE the service runs (rbac doc 1.5: "rejected administrative operations
 * with the result 400, 403, 404, 409, or 503").
 */
export const AdminAudit = (entity: AdminEntity) =>
  applyDecorators(
    SetMetadata(ADMIN_AUDIT_ENTITY, entity),
    UseInterceptors(AdminAuditInterceptor),
  );

/** Everything the decision needs, already extracted from the request. */
export interface RejectionFacts {
  /** `GET`, `POST`, `PUT` or `DELETE`. */
  method: string;
  entity: AdminEntity;
  /** The path id exactly as the client sent it (roleId, permissionId, grantId or userId), if any. */
  rawId: string | undefined;
  actorUserId: string;
  /** The HTTP status the global filter will send. */
  result: number;
  /** True if `audited()` in the service already logged this error. */
  alreadyAudited: boolean;
}

/**
 * HTTP method → audit `op`. GET is logged too (`read`): a rejected read on `/admin/rbac/*` is a
 * rejected administrative operation as well (rbac doc 1.5). Any other method → not logged here.
 */
const OP_BY_METHOD: Readonly<Record<string, AdminOp>> = {
  GET: 'read',
  POST: 'create',
  PUT: 'replace',
  DELETE: 'delete',
};

/**
 * The audit line for a rejected admin request, or null when nothing must be logged here.
 * Same format as `audited()`: `rbac.admin actorUserId= op= entity= id= version=- result=`.
 */
export function rejectionAuditLine(facts: RejectionFacts): string | null {
  const { method, entity, rawId, actorUserId, result, alreadyAudited } = facts;
  if (alreadyAudited) return null;
  // The audit vocabulary, not the HTTP verb: one log query must find a rejected `op=create`
  // from this interceptor AND from audited() in the service.
  const op = OP_BY_METHOD[method];
  if (!op) return null;
  const id = rawId && isUUID(rawId) ? rawId : '-';
  return `rbac.admin actorUserId=${actorUserId} op=${op} entity=${entity} id=${id} version=- result=${result}`;
}

/**
 * Guards → **interceptors** → pipes → handler. Guards already logged their own rejections
 * (`rbac.denied`, `access.rejected`, `rbac.unavailable`), so this only ever sees what comes after:
 * ValidationPipe / ParseUUIDPipe (400) and the service. The service's errors are already audited by
 * `audited()`; `rejectionAuditLine` decides, so each rejection is logged exactly once.
 */
@Injectable()
export class AdminAuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger('AdminAudit');

  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const entity = this.reflector.get<AdminEntity | undefined>(
      ADMIN_AUDIT_ENTITY,
      context.getClass(),
    );
    const request = context.switchToHttp().getRequest<FastifyRequest>();

    return next.handle().pipe(
      catchError((error: unknown) => {
        if (entity && request.user) {
          const params = (request.params ?? {}) as Record<string, string>;
          const line = rejectionAuditLine({
            method: request.method,
            entity,
            rawId: Object.values(params)[0],
            actorUserId: request.user.userId,
            result: resultOf(error),
            alreadyAudited: wasAudited(error),
          });
          if (line) this.logger.warn(line);
        }
        return throwError(() => error);
      }),
    );
  }
}
