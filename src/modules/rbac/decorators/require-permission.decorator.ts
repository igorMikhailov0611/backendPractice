/** One requirement a route declares: the RBAC pair `permission@action`. */
export interface PermissionPair {
  permission: string;
  action: string;
}

export const REQUIRED_PERMISSIONS_KEY = 'rbac:requiredPermissions';

/**
 * Declares the `permission@action` pair a protected route needs (authorization doc 1.3.2).
 * Read once at startup by RouteDeclarationsService, never sent by the client.
 *
 * Unlike `SetMetadata`, which silently keeps only one value, this decorator APPENDS to a list,
 * so two `@RequirePermission` on one handler are visible to `validateDeclaration` and
 * rejected ("exactly one pair").
 *
 * @example @RequirePermission('users', 'read')
 */
export function RequirePermission(
  permission: string,
  action: string,
): MethodDecorator & ClassDecorator {
  return (
    target: object,
    _key?: string | symbol,
    descriptor?: PropertyDescriptor,
  ) => {
    // On a method the metadata goes on the function itself (what `context.getHandler()` returns),
    // on a class it goes on the class: the same places Nest's own SetMetadata uses.
    const holder = (descriptor?.value as object | undefined) ?? target;
    const existing =
      (Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, holder) as
        | PermissionPair[]
        | undefined) ?? [];
    Reflect.defineMetadata(
      REQUIRED_PERMISSIONS_KEY,
      [...existing, { permission, action }],
      holder,
    );
  };
}
