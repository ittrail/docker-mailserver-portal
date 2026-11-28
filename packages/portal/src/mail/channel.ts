import type { MailKind, Outbox } from './outbox.js';

/**
 * How a recovery contact is reached. Today only `email`; SMS can come as a second type
 * without changing the flows.
 */
export interface RecoveryChannel {
  type: 'email';
  /**
   * Hands the message over and returns at once; delivery, retries and a final failure
   * are the channel's business. `what` names the mail and the mailbox it is about.
   */
  send(to: string, mail: { subject: string; text: string; html: string }, what: { kind: MailKind; about: string }): void;
}

/** E-mail through the outbox, marked as a recovery address (masked in the audit log). */
export function emailChannel(outbox: Outbox): RecoveryChannel {
  return {
    type: 'email',
    send: (to, mail, what) => outbox.send({ ...what, to, toRecovery: true, subject: mail.subject, text: mail.text, html: mail.html }),
  };
}
