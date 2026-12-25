import { createHmac } from 'node:crypto';

import { ChallengeHasher } from './challenge-hasher';

// Generation, format and constant-time matching are covered in auth/challenge-secrets.service.spec.ts
// (it runs against this class through ChallengeSecrets). This file proves the extraction's point:
// the key is a parameter, and keys do not cross.
describe('ChallengeHasher', () => {
  const loginKey = 'l'.repeat(32);
  const emailChangeKey = 'e'.repeat(32);

  it('hashes with the key it was given', () => {
    const hasher = new ChallengeHasher(emailChangeKey);

    expect(hasher.hmac('123456')).toBe(
      createHmac('sha256', emailChangeKey).update('123456').digest('hex'),
    );
  });

  it('a hash stored under one key never matches under another (domain separation)', () => {
    const login = new ChallengeHasher(loginKey);
    const emailChange = new ChallengeHasher(emailChangeKey);
    const storedByLogin = login.hmac('123456');

    expect(login.matches('123456', storedByLogin)).toBe(true);
    expect(emailChange.matches('123456', storedByLogin)).toBe(false);
  });
});
