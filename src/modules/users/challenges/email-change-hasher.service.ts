import { Injectable } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { ChallengeHasher } from '@/core/crypto/challenge-hasher';

/**
 * The email-change hasher (update doc 1.1: "`EMAIL_CHANGE_HMAC_KEY` holds a separate random value"):
 * a `ChallengeHasher` bound to its OWN key, never the login one. A `secret_hash` copied from
 * `login_challenges` into `email_change_challenges` therefore never matches (domain separation).
 */
@Injectable()
export class EmailChangeHasher extends ChallengeHasher {
  constructor(config: ConfigService) {
    // >= 32 bytes and distinct from every other key: config.validation.ts (minBytes + distinctSecrets).
    super(config.get('EMAIL_CHANGE_HMAC_KEY'));
  }
}
