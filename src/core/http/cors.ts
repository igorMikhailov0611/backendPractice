/** Headers of a conversion's answer (storage doc 1.3.1). Here, because CORS must name them too. */
export const TRANSFORMATION_ID_HEADER = 'X-Transformation-Id';
export const SAVE_STATUS_HEADER = 'X-Save-Status';

/**
 * Which other origins may call the API, and what they may send and read. Shared by main.ts and the e2e
 * app, so the tests check the real settings.
 *
 * Exact origins only: `*` is not allowed together with credentials (mentor 1.3.3).
 */
export const corsOptions = (origin: string[]) => ({
  origin,
  methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
  // REQUEST headers. X-CSRF-Protection must be allowed, or the preflight blocks every cross-origin POST.
  // Idempotency-Key / Deletion-Receipt: the user-deletion endpoints (deletion plan).
  allowedHeaders: [
    'Content-Type',
    'X-CSRF-Protection',
    'Idempotency-Key',
    'Deletion-Receipt',
  ],
  // RESPONSE headers. A browser shows a script on another origin only a few standard ones; all others are
  // missing from `response.headers` unless they are named here.
  exposedHeaders: [
    TRANSFORMATION_ID_HEADER,
    SAVE_STATUS_HEADER,
    'Content-Disposition', // the file name of a download
    'Retry-After', // how long to wait after a 429
  ],
  credentials: true,
  preflightContinue: false,
  optionsSuccessStatus: 204,
});
