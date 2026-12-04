import { Injectable, Logger } from '@nestjs/common';
import {
  ThrottlerException,
  ThrottlerGuard,
  ThrottlerRequest,
} from '@nestjs/throttler';

/**
 * The stock ThrottlerGuard + one audit line whenever a limit triggers (mentor 1.5:
 * "срабатывание обоих rate limit"). The response is unchanged: 429 rate_limit_exceeded.
 *
 * `throttler` is the limit's name (`default`, `auth`, `registration`) and `route` is
 * `Controller.handler`. Neither the IP (the tracker key) nor the URL is logged (plan A8).
 */
@Injectable()
export class LoggingThrottlerGuard extends ThrottlerGuard {
  private readonly logger = new Logger('Throttler');

  protected async handleRequest(request: ThrottlerRequest): Promise<boolean> {
    try {
      return await super.handleRequest(request);
    } catch (error) {
      if (error instanceof ThrottlerException) {
        const { context, throttler } = request;
        this.logger.warn(
          `rate_limit.exceeded throttler=${throttler.name ?? 'default'} ` +
            `route=${context.getClass().name}.${context.getHandler().name}`,
        );
      }
      throw error;
    }
  }
}
