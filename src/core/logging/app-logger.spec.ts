import { AppLogger } from './app-logger';
import { runWithRequestId } from './request-context';

describe('AppLogger', () => {
  let written: string[];

  beforeEach(() => {
    written = [];
    jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
  });

  afterEach(() => jest.restoreAllMocks());

  describe('text mode', () => {
    const logger = new AppLogger({ colors: false });

    it('appends the current request id to the message', () => {
      runWithRequestId('req-7', () => logger.log('login.succeeded userId=u1'));

      expect(written.join('')).toContain(
        'login.succeeded userId=u1 requestId=req-7',
      );
    });

    it('keeps the id across an await (AsyncLocalStorage follows the async chain)', async () => {
      await runWithRequestId('req-8', async () => {
        await Promise.resolve();
        logger.log('after await');
      });

      expect(written.join('')).toContain('after await requestId=req-8');
    });

    it('outside a request: no request id at all', () => {
      logger.log('startup');

      expect(written.join('')).toContain('startup');
      expect(written.join('')).not.toContain('requestId=');
    });

    it('parallel requests do not see each other’s id', async () => {
      await Promise.all([
        runWithRequestId('req-a', async () => {
          await new Promise((r) => setTimeout(r, 5));
          logger.log('first');
        }),
        runWithRequestId('req-b', async () => {
          logger.log('second');
          await Promise.resolve();
        }),
      ]);

      const out = written.join('');
      expect(out).toContain('first requestId=req-a');
      expect(out).toContain('second requestId=req-b');
    });
  });

  describe('JSON mode', () => {
    const logger = new AppLogger({ json: true, colors: false });

    it('puts the request id in its own field, the message unchanged', () => {
      runWithRequestId('req-9', () =>
        logger.warn('csrf.rejected reason=untrusted_origin', 'CsrfGuard'),
      );

      const line = JSON.parse(written.join('')) as Record<string, unknown>;
      expect(line).toMatchObject({
        level: 'warn',
        context: 'CsrfGuard',
        message: 'csrf.rejected reason=untrusted_origin',
        requestId: 'req-9',
      });
    });
  });
});
