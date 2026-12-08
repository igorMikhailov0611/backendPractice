import { NestFastifyApplication } from '@nestjs/platform-fastify';

import { ConfigService } from '@/core/config/config.service';

import { createE2eApp, overrideConfig } from './e2e/app';

/** The test helpers are code too: a broken overrideConfig shows up as an unrelated 503 elsewhere. */
describe('overrideConfig (e2e helper)', () => {
  let app: NestFastifyApplication;
  let config: ConfigService;
  let realIssuer: string;
  let realLoginFlag: string;

  beforeAll(async () => {
    app = await createE2eApp();
    config = app.get(ConfigService);
    realIssuer = config.get('JWT_ISSUER');
    realLoginFlag = String(config.get('LOGIN_EMAIL_CONFIRMATION_ENABLED'));
  });
  afterAll(async () => {
    await app.close();
  });
  afterEach(() => jest.restoreAllMocks());

  it('overrides the given keys; every other key reads the real value', () => {
    overrideConfig(app, { REGISTRATION_CONFIRMATION_METHOD: 'otp' });

    expect(config.get('REGISTRATION_CONFIRMATION_METHOD')).toBe('otp');
    expect(config.get('JWT_ISSUER')).toBe(realIssuer);
  });

  it('two calls without a restore LAYER, and never recurse (the old bug)', () => {
    overrideConfig(app, { REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false' });
    overrideConfig(app, { REGISTRATION_CONFIRMATION_METHOD: 'otp' });

    expect(config.get('REGISTRATION_EMAIL_CONFIRMATION_ENABLED')).toBe('false');
    expect(config.get('REGISTRATION_CONFIRMATION_METHOD')).toBe('otp');
    // A key neither call overrides: this is the one that used to overflow the stack.
    expect(config.get('JWT_ISSUER')).toBe(realIssuer);
  });

  it('a later call wins for the same key', () => {
    overrideConfig(app, { LOGIN_EMAIL_CONFIRMATION_ENABLED: 'true' });
    overrideConfig(app, { LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false' });

    expect(config.get('LOGIN_EMAIL_CONFIRMATION_ENABLED')).toBe('false');
  });

  it('jest.restoreAllMocks() undoes every layer; the next call starts fresh', () => {
    overrideConfig(app, { JWT_ISSUER: 'layer-1' });
    overrideConfig(app, { LOGIN_EMAIL_CONFIRMATION_ENABLED: 'layer-2' });
    jest.restoreAllMocks();

    expect(config.get('JWT_ISSUER')).toBe(realIssuer);
    expect(String(config.get('LOGIN_EMAIL_CONFIRMATION_ENABLED'))).toBe(
      realLoginFlag,
    );

    overrideConfig(app, { REGISTRATION_CONFIRMATION_METHOD: 'otp' });
    // The layer-1 value from before the restore must not come back.
    expect(config.get('JWT_ISSUER')).toBe(realIssuer);
  });
});
