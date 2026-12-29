import { HttpStatus, Injectable, Logger } from '@nestjs/common';

import { ApiException } from '@/core/http/api-exception';

import { RbacService } from './rbac.service';

export interface OwnershipCheck {
  /** The verified caller, from `request.user.userId`. */
  actorUserId: string;
  /**
   * Who owns the target, exactly as the client sent it. Compared with `===`, without lowercasing or
   * trimming (viewing doc 1.3.1 "compared … without conversion"): `ABC…` is someone else's id, not yours.
   */
  ownerUserId: string;
  /** The route's base permission, e.g. `users`. */
  permission: string;
  /** The action that lets a caller act on SOMEONE ELSE's resource, e.g. `read_any`. */
  anyAction: string;
  /** `Class.handler`, for the audit line only. */
  op: string;
  /**
   * Leave `actorUserId` out of the `ownership.denied` line. For features whose audit rules forbid any
   * identifier in their logs (deletion doc 1.5: "The log does not include … `actorUserId`"). The
   * response is unchanged; `requestId` (added by AppLogger) still correlates the line.
   */
  omitActorFromLog?: boolean;
}

/**
 * The `*_any` step after RBAC (spec §1 stage 5, authorization doc 1.3.4, plan B step 8):
 * the route already passed its base pair (`users@read`) in PermissionGuard; this decides whether the
 * caller may touch THIS target. Own resource → yes. Someone else's → only with `<permission>@<anyAction>`.
 *
 * Called by handlers, BEFORE the target lookup: a caller without `*_any` gets the same 403 for an id
 * that exists and one that doesn't (no enumeration). Lives in RBAC so every feature uses the same rule
 * and the same audit line. Not needed where admins have their own route with the `*_any` pair declared on
 * it (transformations history): PermissionGuard is enough there.
 */
@Injectable()
export class OwnershipService {
  private readonly logger = new Logger(OwnershipService.name);

  constructor(private readonly rbac: RbacService) {}

  /**
   * Resolves when the caller may act on the target, otherwise throws 403 `permission_denied`
   * (and logs `ownership.denied actorUserId= op=`, plan A7). The response code is the same as for a
   * missing base pair (viewing plan "Where we depart"): the client cannot tell which check refused it,
   * only the audit line can. A policy that cannot be read makes
   * `rbac.authorize` throw 503 `authorization_unavailable`: that must propagate, never become 403.
   */
  async assertOwnerOrAny(check: OwnershipCheck): Promise<void> {
    // Own resource: the base pair (checked by PermissionGuard) is enough. No policy lookup, no log:
    // plan A7 audits successes only for the critical /admin/rbac/* operations.
    if (check.actorUserId === check.ownerUserId) {
      return;
    }
    await this.assertAny(check);
  }

  /**
   * `<permission>@<anyAction>` REGARDLESS of the target: for a request that needs the admin pair
   * even on the caller's own resource (update doc 1.3.1 step 5: `email` / `status` in PATCH need
   * `users@update_any` "even for the caller's own target"). Same 403, same log line.
   */
  async assertAny(check: Omit<OwnershipCheck, 'ownerUserId'>): Promise<void> {
    const { actorUserId, permission, anyAction, op } = check;

    // No try/catch on purpose: a 503 `authorization_unavailable` must reach the client as 503,
    // not be disguised as a 403.
    const { allowed, version } = await this.rbac.authorize(
      actorUserId,
      permission,
      anyAction,
    );
    if (allowed) {
      return;
    }

    // Same style and level as `rbac.denied` in PermissionGuard. The target id stays out of the log
    // (plan A7), and the response says nothing about which pair was missing.
    const actor = check.omitActorFromLog ? '' : `actorUserId=${actorUserId} `;
    this.logger.warn(
      `ownership.denied ${actor}op=${op} permission=${permission} action=${anyAction} version=${version}`,
    );
    throw ownershipDenied();
  }
}

/** Same code as PermissionGuard's 403. The log line (`ownership.denied`) keeps the two apart. */
const ownershipDenied = (): ApiException =>
  new ApiException(
    HttpStatus.FORBIDDEN,
    'permission_denied',
    'Access to this resource is denied',
  );
