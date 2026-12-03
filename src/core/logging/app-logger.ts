import { ConsoleLogger, LogLevel } from '@nestjs/common';

import { currentRequestId } from './request-context';

/** Same shape as ConsoleLogger's protected `getJsonLogObject` options (Nest 11). */
interface JsonLogOptions {
  context: string;
  logLevel: LogLevel;
  writeStreamType?: 'stdout' | 'stderr';
  errorStack?: unknown;
}

/**
 * Nest's ConsoleLogger + the current request id on every line (plan A8), so call sites only write
 * `this.logger.log('login.failed reason=… userId=…')` and never have to pass the id along.
 *
 * - text mode (default): `… login.failed reason=wrong_password userId=… requestId=req-7`
 * - JSON mode (LOG_JSON=true): `{ "level": "log", "message": "login.failed …", "requestId": "req-7", … }`,
 *   one object per line, ready for a log collector.
 *
 * Lines written outside a request (startup, migrations) simply have no request id.
 */
export class AppLogger extends ConsoleLogger {
  protected printMessages(
    messages: unknown[],
    context?: string,
    logLevel?: LogLevel,
    writeStreamType?: 'stdout' | 'stderr',
    errorStack?: unknown,
  ): void {
    const requestId = currentRequestId();
    const withId =
      requestId && !this.options.json
        ? messages.map((m) =>
            typeof m === 'string' ? `${m} requestId=${requestId}` : m,
          )
        : messages;

    super.printMessages(withId, context, logLevel, writeStreamType, errorStack);
  }

  protected getJsonLogObject(message: unknown, options: JsonLogOptions) {
    const requestId = currentRequestId();
    const base = super.getJsonLogObject(message, options);
    return requestId ? { ...base, requestId } : base;
  }
}
