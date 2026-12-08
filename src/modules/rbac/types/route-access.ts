import type { PermissionPair } from '../decorators/require-permission.decorator';

/** What RouteDeclarationGuard decided for this request, for the guards after it. */
export interface RouteAccess {
  /** Public route, or a receipt route with its header present: access check and RBAC do not run. */
  skipAccessCheck: boolean;
  /** The pair PermissionGuard (Step 4) must check; null when skipped or when a receipt has no fallback. */
  required: PermissionPair | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by RouteDeclarationGuard on every request that reaches a declared route. */
    routeAccess?: RouteAccess;
  }
}
