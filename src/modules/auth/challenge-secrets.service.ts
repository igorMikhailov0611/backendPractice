import { Injectable } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { ChallengeHasher } from '@/core/crypto/challenge-hasher';

/**
 * The registration + login hasher (mentor's registration_requirements.md, authentication_requirements.md):
 * a `ChallengeHasher` bound to `LOGIN_CHALLENGE_HMAC_KEY`, made injectable for the auth services.
 * Other flows build their own `ChallengeHasher` from their own key instead of reusing this one.
 */
@Injectable()
export class ChallengeSecrets extends ChallengeHasher {
  constructor(config: ConfigService) {
    // Validated as >= 32 bytes at startup (minBytes in config.validation.ts).
    super(config.get('LOGIN_CHALLENGE_HMAC_KEY'));
  }
}
