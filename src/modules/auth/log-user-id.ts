import {
  isUnderDeletion,
  type UserStatus,
} from '@/modules/users/entities/user.entity';

/**
 * The `userId=<id> ` part of an auth audit line, or `''` when the user is under deletion: deletion
 * doc 1.5 keeps an erased account's id out of the login audit. The event, reason, status and
 * attemptId stay, so it is still countable. (`login.failed` also drops its emailHash: LoginService.)
 */
export const userIdField = (
  userId: string,
  status: UserStatus | null | undefined,
): string => (isUnderDeletion(status) ? '' : `userId=${userId} `);
