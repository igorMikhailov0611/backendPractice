import { AsyncLocalStorage } from 'node:async_hooks';

import type { FastifyInstance } from 'fastify';

interface RequestContextStore {
  requestId: string;
}

/**
 * Per-request context without passing it through every function (mentor 1.5: every audit line carries
 * the request id). Everything that runs inside `storage.run(...)`, including later `await`s, sees the
 * same store; parallel requests each see their own.
 */
const storage = new AsyncLocalStorage<RequestContextStore>();

/** The current request's id (Fastify `request.id`), or undefined outside a request (startup, cron). */
export function currentRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}

/** For tests and non-HTTP entry points: run `fn` as if inside a request with this id. */
export function runWithRequestId<T>(requestId: string, fn: () => T): T {
  return storage.run({ requestId }, fn);
}

/**
 * `onRequest` is the first Fastify hook, before Nest guards, pipes and handlers. Calling `done`
 * INSIDE `storage.run` makes every later hook and the route handler continue in this context
 * (the same technique as @fastify/request-context).
 */
export function registerRequestContext(fastify: FastifyInstance): void {
  fastify.addHook('onRequest', (request, _reply, done) => {
    storage.run({ requestId: request.id }, done);
  });
}
