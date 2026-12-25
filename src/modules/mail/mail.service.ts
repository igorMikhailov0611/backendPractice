import { Inject, Injectable, Logger } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';

import { MailDeliveryError } from './mail-delivery.error';
import { MAIL_TRANSPORT, type MailTransport } from './mail-transport.provider';

/** Confirmation secrets expire 10 minutes after sending (mentor's doc, `registration_challenges.expires_at`). */
const TTL_MINUTES = 10;

interface Mail {
  to: string;
  subject: string;
  text: string;
}

/**
 * Sends the registration emails. The code / token appears ONLY in the email body:
 * never in logs, errors or API responses (mentor's doc §1.5).
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);

  constructor(
    @Inject(MAIL_TRANSPORT) private readonly transport: MailTransport,
    private readonly config: ConfigService,
  ) {}

  sendRegistrationOtp(to: string, code: string): Promise<void> {
    return this.send({
      to,
      subject: 'Your confirmation code',
      text: [
        `Your confirmation code: ${code}`,
        '',
        `It expires in ${TTL_MINUTES} minutes.`,
        'If you did not register, ignore this email.',
      ].join('\n'),
    });
  }

  /**
   * The token goes in the URL fragment (#), which browsers never send to any server and never put in
   * the Referer header. A page reads it and POSTs it to /auth/register/confirm, so merely opening the
   * link (or a mail scanner prefetching it) changes nothing.
   */
  sendRegistrationMagicLink(to: string, token: string): Promise<void> {
    const link = `${this.config.get('FRONTEND_BASE_URL')}/register/confirm#token=${token}`;

    return this.send({
      to,
      subject: 'Confirm your email',
      text: [
        'Open this link to confirm your email:',
        link,
        '',
        `It expires in ${TTL_MINUTES} minutes and works once.`,
        'If you did not register, ignore this email.',
      ].join('\n'),
    });
  }

  /** Login email step (mentor's auth doc §1.3.1). Same TTL as registration. */
  sendLoginOtp(to: string, code: string): Promise<void> {
    return this.send({
      to,
      subject: 'Your login code',
      text: [
        `Your login code: ${code}`,
        '',
        `It expires in ${TTL_MINUTES} minutes.`,
        'If you did not try to log in, change your password.',
      ].join('\n'),
    });
  }

  /**
   * `token` is `<attemptId>.<secret>` (plan "Where login differs"). Fragment, not query, for the same
   * reason as registration: it never reaches a server log or a Referer header.
   */
  sendLoginMagicLink(to: string, token: string): Promise<void> {
    const link = `${this.config.get('FRONTEND_BASE_URL')}/login/confirm#token=${token}`;

    return this.send({
      to,
      subject: 'Your login link',
      text: [
        'Open this link to finish logging in:',
        link,
        '',
        `It expires in ${TTL_MINUTES} minutes and works once.`,
        'If you did not try to log in, change your password.',
      ].join('\n'),
    });
  }

  /**
   * Self email change (update doc 1.3.2): sent to the NEW address only. Receiving it proves control
   * of that mailbox; the confirm request (with the session cookie) proves who the user is.
   */
  sendEmailChangeOtp(to: string, code: string): Promise<void> {
    return this.send({
      to,
      subject: 'Confirm your new email address',
      text: [
        `Your email change code: ${code}`,
        '',
        `It expires in ${TTL_MINUTES} minutes.`,
        'If you did not ask to change your email, ignore this message.',
      ].join('\n'),
    });
  }

  /**
   * `token` is `<challengeId>.<secret>`. Fragment, not query: it never reaches a server log or a
   * Referer header, and merely opening the link changes nothing; the page POSTs it with the cookie.
   */
  sendEmailChangeMagicLink(to: string, token: string): Promise<void> {
    const link = `${this.config.get('FRONTEND_BASE_URL')}/email-change/confirm#token=${token}`;

    return this.send({
      to,
      subject: 'Confirm your new email address',
      text: [
        'Open this link while logged in to confirm your new email address:',
        link,
        '',
        `It expires in ${TTL_MINUTES} minutes and works once.`,
        'If you did not ask to change your email, ignore this message.',
      ].join('\n'),
    });
  }

  /**
   * Self deletion (deletion doc 1.3.1): sent to the CURRENT address. The code alone deletes nothing:
   * confirm also needs the session cookie and the client's `Idempotency-Key`.
   */
  sendDeletionOtp(to: string, code: string): Promise<void> {
    return this.send({
      to,
      subject: 'Confirm deleting your account',
      text: [
        `Your account deletion code: ${code}`,
        '',
        `It expires in ${TTL_MINUTES} minutes.`,
        'Deletion is irreversible. If you did not ask to delete your account, change your password.',
      ].join('\n'),
    });
  }

  /** `token` is `<challengeId>.<secret>`, in the fragment: opening the link deletes nothing. */
  sendDeletionMagicLink(to: string, token: string): Promise<void> {
    const link = `${this.config.get('FRONTEND_BASE_URL')}/account/delete/confirm#token=${token}`;

    return this.send({
      to,
      subject: 'Confirm deleting your account',
      text: [
        'Open this link while logged in to confirm deleting your account:',
        link,
        '',
        `It expires in ${TTL_MINUTES} minutes and works once.`,
        'Deletion is irreversible. If you did not ask to delete your account, change your password.',
      ].join('\n'),
    });
  }

  private async send(mail: Mail): Promise<void> {
    try {
      await this.transport.sendMail({
        from: this.config.get('SMTP_FROM'),
        ...mail,
      });
    } catch (error) {
      // Only the error type: no recipient, no body (it contains the secret).
      this.logger.warn(
        `SMTP rejected a message: ${(error as Error)?.name ?? 'unknown error'}`,
      );
      throw new MailDeliveryError({ cause: error });
    }
  }
}
