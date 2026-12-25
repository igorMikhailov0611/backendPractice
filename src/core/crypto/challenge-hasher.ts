import {
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';

/**
 * Secrets sent by email (OTP or magic link) and their keyed hashes. Pure: the key is a constructor
 * argument, so every flow gets its own instance from its own config key (domain separation):
 * - registration + login → `LOGIN_CHALLENGE_HMAC_KEY` (via the injectable `ChallengeSecrets` in auth);
 * - email change         → `EMAIL_CHANGE_HMAC_KEY`;
 * - deletion             → its own key (deletion plan).
 *
 * A hash made under one key never matches under another, so a row copied between tables is useless.
 * Only HMAC-SHA256(secret, key) is ever stored, never the secret.
 */
export class ChallengeHasher {
  /** @param key at least 32 bytes; config.validation.ts enforces that (minBytes) and that keys differ. */
  constructor(private readonly key: string) {}

  /** "000000".."999999", uniformly distributed, from the OS secure random source. */
  generateOtp(): string {
    return randomInt(0, 1_000_000).toString().padStart(6, '0');
  }

  /** 32 random bytes as base64url: 43 URL-safe characters, no padding. */
  generateMagicToken(): string {
    return randomBytes(32).toString('base64url');
  }

  /** HMAC-SHA256 as lowercase hex: 64 chars, matches every `CHK_*_secret_hash`. */
  hmac(secret: string): string {
    return createHmac('sha256', this.key).update(secret).digest('hex');
  }

  /** Constant-time check that `secret` hashes to `storedHash`. */
  matches(secret: string, storedHash: string): boolean {
    const actual = Buffer.from(this.hmac(secret), 'hex');
    const expected = Buffer.from(storedHash, 'hex');

    // timingSafeEqual throws on different lengths. Only a corrupt row could differ (always 32 bytes),
    // and the length itself is not secret, so returning early here leaks nothing.
    return (
      actual.length === expected.length && timingSafeEqual(actual, expected)
    );
  }
}
