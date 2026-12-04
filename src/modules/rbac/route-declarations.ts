import type { PermissionPair } from './decorators/require-permission.decorator';
import { RBAC_NAME_PATTERN } from './entities/rbac-name';

/** Role, permission and action names share one format (plan "Gaps"). */
export const RBAC_NAME_REGEX = new RegExp(RBAC_NAME_PATTERN);

/** An HTTP header name: letters, digits and `-` (a strict subset of the RFC 9110 token). */
export const RECEIPT_HEADER_REGEX = /^[A-Za-z0-9-]{1,64}$/;

/** What the decorators put on one route handler, as collected at startup. */
export interface RouteDeclarationMeta {
  /** `@Public()` on the method or on its controller. */
  isPublic: boolean;
  /** Every `@RequirePermission(...)`: the method's own if it has any, otherwise the controller's. */
  pairs: PermissionPair[];
  /** `@ReceiptHeader(name)`, if declared. */
  receiptHeader?: string;
}

/** A valid declaration, in the shape the guards consume (authorization doc 1.3.2 table). */
export type RouteDeclaration =
  | { kind: 'public' }
  | { kind: 'protected'; requirement: PermissionPair }
  | { kind: 'receipt'; header: string; fallback: PermissionPair | null };

/**
 * Why a declaration is invalid. Logged as `route.declaration_invalid reason=…`, never sent
 * to the client. When several apply, the first one in this order wins:
 * structure first (missing → public_with_requirement → multiple_pairs), then names.
 */
export type DeclarationProblem =
  | 'missing'
  | 'public_with_requirement'
  | 'multiple_pairs'
  | 'invalid_name'
  | 'invalid_header';

export type DeclarationCheck =
  | { valid: true; declaration: RouteDeclaration }
  | { valid: false; reason: DeclarationProblem };

/**
 * Pure check of one route's declaration (authorization doc 1.3.2). Runs once per route at startup.
 *
 * Valid:
 * - public only                       → `{ kind: 'public' }`
 * - exactly one pair                  → `{ kind: 'protected', requirement }`
 * - a receipt, with 0 or 1 pair       → `{ kind: 'receipt', header, fallback: pair | null }`
 *
 * Invalid (see `DeclarationProblem` for the order):
 * - nothing declared                                  → `missing`
 * - public together with a pair and/or a receipt      → `public_with_requirement`
 * - two or more pairs                                 → `multiple_pairs`
 * - a permission or action not matching RBAC_NAME_REGEX → `invalid_name`
 * - a receipt header not matching RECEIPT_HEADER_REGEX  → `invalid_header`
 *
 * The contract is pinned by route-declarations.spec.ts.
 */
export function validateDeclaration(
  meta: RouteDeclarationMeta,
): DeclarationCheck {
  const { isPublic, pairs, receiptHeader } = meta;
  // `!== undefined`, not truthiness: `@ReceiptHeader('')` is a declared (and invalid) receipt.
  const hasReceipt = receiptHeader !== undefined;

  // 1. Structure: which kind of route is this, and is it unambiguous?
  if (!isPublic && pairs.length === 0 && !hasReceipt) {
    return invalid('missing');
  }
  if (isPublic && (pairs.length > 0 || hasReceipt)) {
    return invalid('public_with_requirement');
  }
  if (pairs.length > 1) {
    return invalid('multiple_pairs');
  }
  if (isPublic) {
    return { valid: true, declaration: { kind: 'public' } };
  }

  // 2. Names: the (at most one) pair and the receipt header must have the RBAC / header format.
  const pair = pairs.length === 1 ? pairs[0] : null;
  if (
    pair &&
    !(
      RBAC_NAME_REGEX.test(pair.permission) && RBAC_NAME_REGEX.test(pair.action)
    )
  ) {
    return invalid('invalid_name');
  }

  if (hasReceipt) {
    if (!RECEIPT_HEADER_REGEX.test(receiptHeader)) {
      return invalid('invalid_header');
    }
    return {
      valid: true,
      declaration: { kind: 'receipt', header: receiptHeader, fallback: pair },
    };
  }

  // Not public, no receipt, so the structure checks guarantee exactly one pair here.
  return {
    valid: true,
    declaration: { kind: 'protected', requirement: pair! },
  };
}

function invalid(reason: DeclarationProblem): DeclarationCheck {
  return { valid: false, reason };
}
