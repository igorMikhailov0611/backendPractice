import { ChallengeMethod } from '@/modules/auth/entities/registration-challenge.entity';

/** The submitted secret of a confirm, whatever body variant it came in. */
export interface SubmittedSecret {
  challengeId: string;
  method: ChallengeMethod;
  secret: string;
}

/** The two confirm body variants (email change, deletion): `{challengeId, code}` or `{token}`. */
export interface ChallengeSecretBody {
  challengeId?: string;
  code?: string;
  token?: string;
}

/**
 * The DTO guarantees exactly one variant and the token's shape (`uuid.43 chars`).
 * The id is lowercased: the `uuid` column compares case-insensitively anyway, and the log stays canonical.
 */
export function toSubmittedSecret(body: ChallengeSecretBody): SubmittedSecret {
  if (body.token !== undefined) {
    const [challengeId, secret] = body.token.split('.');
    return {
      challengeId: challengeId.toLowerCase(),
      method: ChallengeMethod.MagicLink,
      secret,
    };
  }
  return {
    challengeId: body.challengeId!.toLowerCase(),
    method: ChallengeMethod.Otp,
    secret: body.code!,
  };
}
