/**
 * Fastify router (`find-my-way`) limit on ONE path param, e.g. `:userId`. Default is 100: a longer
 * param doesn't match the route at all, so Fastify answers 404 before any Nest guard, pipe or handler.
 *
 * Set above the longest param any DTO allows (`UserIdParamDto`: 128), so the DTO decides what is too
 * long and answers 400 `bad_request`. Still bounded, so the router keeps its protection against huge
 * params. Used by main.ts AND the e2e app, so the tests run with the same router as production.
 */
export const FASTIFY_MAX_PARAM_LENGTH = 256;

/**
 * Longest time to receive one whole request, headers and body. Node's own default, which Fastify turns
 * off (0 = wait for ever). Without it a client that stops halfway through an upload keeps its connection
 * and its temp folder until the process ends. 5 minutes is enough for 10 MiB at 0.3 Mbit/s.
 */
export const FASTIFY_REQUEST_TIMEOUT_MS = 300_000;
