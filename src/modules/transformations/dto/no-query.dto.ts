/**
 * For a route without query parameters: with this the global pipe answers any parameter with 400. Without
 * it, `?userId=…` would be ignored in silence, and a client would believe it got another user's data.
 */
export class NoQueryDto {}
