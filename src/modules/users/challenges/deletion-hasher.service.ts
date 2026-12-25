import { Injectable } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { ChallengeHasher } from '@/core/crypto/challenge-hasher';

/**
 * The deletion-challenge hasher (deletion doc 1.1: "`DELETION_CHALLENGE_HMAC_KEY` holds a separate
 * random value"): a `ChallengeHasher` bound to its OWN key. A `secret_hash` copied from another
 * challenge table never matches here (domain separation).
 */
@Injectable()
export class DeletionHasher extends ChallengeHasher {
  constructor(config: ConfigService) {
    // >= 32 bytes and distinct from every other key: config.validation.ts (minBytes + distinctSecrets).
    super(config.get('DELETION_CHALLENGE_HMAC_KEY'));
  }
}
