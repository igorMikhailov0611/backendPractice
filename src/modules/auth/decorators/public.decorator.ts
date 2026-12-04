import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'isPublic';

/**
 * Opts a route out of authentication (spec §1 "Default-Deny").
 * Read by the global AccessTokenGuard: without it, a route requires a valid access_token cookie.
 */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
