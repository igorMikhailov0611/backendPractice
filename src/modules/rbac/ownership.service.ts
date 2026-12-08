import { HttpStatus, Injectable, Logger } from '@nestjs/common';

import { ApiException } from '@/core/http/api-exception';

import { RbacService } from './rbac.service';

export interface OwnershipCheck {
  /** The verified caller, from `request.user.userId`. */
  actorUserId: string;
  /** Who owns the target. Must already be normalized the same way as `actorUserId` (lowercase). */
  ownerUserId: string;
  /** The route's base permission, e.g. `users`. */
  permission: string;
  /** The action that lets a caller act on SOMEONE ELSE's resource, e.g. `read_any`. */
  anyAction: string;
  /** `Class.handler`, for the audit line only. */
  op: string;
}

/**
 * The `*_any` step after RBAC (spec §1 stage 5, authorization doc 1.3.4, plan B step 8):
 * the route already passed its base pair (`users@read`) in PermissionGuard; this decides whether the
 * caller may touch THIS target. Own resource → yes. Someone else's → only with `<permission>@<anyAction>`.
 *
 * Called by handlers, BEFORE the target lookup: a caller without `*_any` gets the same 403 for an id
 * that exists and one that doesn't (no enumeration). Lives in RBAC so every feature (users, later
 * transformations history/download) uses the same rule and the same audit line.
 */
@Injectable()
export class OwnershipService {
  private readonly logger = new Logger(OwnershipService.name);

  constructor(private readonly rbac: RbacService) {}

  /**
   * Resolves when the caller may act on the target, otherwise throws 403 `ownership_denied`
   * (and logs `ownership.denied actorUserId= op=`, plan A7). A policy that cannot be read makes
   * `rbac.authorize` throw 503 `authorization_unavailable`: that must propagate, never become 403.
   */
  async assertOwnerOrAny(check: OwnershipCheck): Promise<void> {
    const { actorUserId, ownerUserId, permission, anyAction, op } = check;

    // Own resource: the base pair (checked by PermissionGuard) is enough. No policy lookup, no log:
    // plan A7 audits successes only for the critical /admin/rbac/* operations.
    if (actorUserId === ownerUserId) {
      return;
    }

    // Someone else's: needs `<permission>@<anyAction>`. No try/catch on purpose: a 503
    // `authorization_unavailable` must reach the client as 503, not be disguised as a 403.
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
    this.logger.warn(
      `ownership.denied actorUserId=${actorUserId} op=${op} permission=${permission} action=${anyAction} version=${version}`,
    );
    throw ownershipDenied();
  }
}

const ownershipDenied = (): ApiException =>
  new ApiException(
    HttpStatus.FORBIDDEN,
    'ownership_denied',
    'Access to this resource is denied',
  );
