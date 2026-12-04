import { CsrfRequestFacts, decideCsrf } from './csrf-decision';

const OWN = 'http://api.test';
const TRUSTED = 'https://app.test';

/** A cross-origin POST from the trusted frontend with the header: the "good" case. Tests change one fact. */
const facts = (
  overrides: Partial<CsrfRequestFacts> = {},
): CsrfRequestFacts => ({
  method: 'POST',
  origin: TRUSTED,
  ownOrigin: OWN,
  csrfHeader: '1',
  trustedOrigins: new Set([TRUSTED]),
  ...overrides,
});

const ALLOW = { allow: true };
const UNTRUSTED = { allow: false, reason: 'untrusted_origin' };
const MISSING_HEADER = { allow: false, reason: 'missing_header' };

describe('decideCsrf', () => {
  describe('allowed', () => {
    it('trusted origin + X-CSRF-Protection: 1', () => {
      expect(decideCsrf(facts())).toEqual(ALLOW);
    });

    it.each(['GET', 'HEAD', 'OPTIONS'])(
      '%s from an evil origin without the header (does not change state)',
      (method) => {
        expect(
          decideCsrf(
            facts({
              method,
              origin: 'https://evil.test',
              csrfHeader: undefined,
            }),
          ),
        ).toEqual(ALLOW);
      },
    );

    it('no Origin header at all (curl, server-to-server)', () => {
      expect(
        decideCsrf(facts({ origin: undefined, csrfHeader: undefined })),
      ).toEqual(ALLOW);
    });

    it('same origin as the API, even without the header', () => {
      expect(decideCsrf(facts({ origin: OWN, csrfHeader: undefined }))).toEqual(
        ALLOW,
      );
    });
  });

  describe('refused: untrusted_origin', () => {
    it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
      '%s from an unknown origin, even WITH the header',
      (method) => {
        expect(
          decideCsrf(facts({ method, origin: 'https://evil.test' })),
        ).toEqual(UNTRUSTED);
      },
    );

    it.each([
      ['a same-site sibling subdomain', 'https://evil.app.test'],
      ['the trusted origin as a prefix', 'https://app.test.evil.com'],
      ['another port', 'https://app.test:8443'],
      ['another scheme', 'http://app.test'],
      ['a trailing slash', 'https://app.test/'],
      ['different case', 'https://APP.test'],
      ['the opaque origin "null" (sandboxed iframe, file://)', 'null'],
      ['an empty string', ''],
    ])('%s', (_, origin) => {
      expect(decideCsrf(facts({ origin }))).toEqual(UNTRUSTED);
    });

    it('origin is checked before the header: both wrong → untrusted_origin', () => {
      expect(
        decideCsrf(
          facts({ origin: 'https://evil.test', csrfHeader: undefined }),
        ),
      ).toEqual(UNTRUSTED);
    });

    it('an empty allowlist trusts nobody cross-origin', () => {
      expect(decideCsrf(facts({ trustedOrigins: new Set() }))).toEqual(
        UNTRUSTED,
      );
    });
  });

  describe('refused: missing_header (trusted origin)', () => {
    it.each([
      ['absent', undefined],
      ['empty', ''],
      ['0', '0'],
      ['true', 'true'],
      ['with spaces', ' 1 '],
      ['11', '11'],
    ])('header %s', (_, csrfHeader) => {
      expect(decideCsrf(facts({ csrfHeader }))).toEqual(MISSING_HEADER);
    });
  });
});
