/** What AccessTokenGuard puts on the request. Only the id: roles are never taken from the JWT (mentor). */
export interface AuthenticatedUser {
  userId: string;
}

/**
 * Declaration merging: adds `request.user` to Fastify's own request type, so guards and
 * decorators can read it without casts. Applies everywhere once this file is compiled.
 */
declare module 'fastify' {
  interface FastifyRequest {
    /** Set by AccessTokenGuard on protected routes; undefined on @Public() routes. */
    user?: AuthenticatedUser;
  }
}
