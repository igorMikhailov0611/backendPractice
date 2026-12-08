import { SetMetadata } from '@nestjs/common';

export const RECEIPT_HEADER_KEY = 'rbac:receiptHeader';

/**
 * Declares a route opened by a receipt header instead of a session (authorization doc 1.3.2),
 * e.g. `@ReceiptHeader('Deletion-Receipt')` on the deletion-status route.
 * - header present → access and RBAC do not run; the handler checks the receipt itself;
 * - header absent  → the request takes the ordinary chain with the `@RequirePermission` pair
 *   beside it, if any.
 *
 * Supported now, unused until the Users deletion feature (plan "Out of scope").
 */
export const ReceiptHeader = (headerName: string) =>
  SetMetadata(RECEIPT_HEADER_KEY, headerName);
