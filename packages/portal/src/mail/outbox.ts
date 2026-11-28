import type { Db } from '../db/db.js';
import type { Logger } from '../log.js';
import type { Background } from '../jobs/background.js';
import { audit, type AuditAction } from '../db/audit.js';
import { maskAddress } from '../policy/mask.js';
import { MailSendError, type Mailer, type MailErrorClass, type OutgoingMail } from './mailer.js';

/** Every mail the portal sends, as named in the `mail.failed` audit entry. */
export const MAIL_KINDS = ['reset_link', 'admin_link', 'recovery_confirm', 'password_notice', 'recovery_notice', 'admin_invite'] as const;
export type MailKind = (typeof MAIL_KINDS)[number];

/** The audit action of a mail that is finally lost. Offered in the Protokoll filter always. */
export const MAIL_FAILED = 'mail.failed' satisfies AuditAction;

export interface QueuedMail extends OutgoingMail {
  kind: MailKind;
  /** The mailbox (or the admin) the mail is about: the target of the audit entry. */
  about: string;
  /** `to` is a recovery address, not a mailbox of this server: the audit entry masks it. */
  toRecovery: boolean;
}

export interface OutboxDeps {
  mailer: Mailer;
  db: Db;
  log: Logger;
  clock: () => Date;
  background: Background;
}

export interface OutboxOptions {
  /** Milliseconds before each retry, from MAIL_RETRY_DELAYS_SECONDS; tests pass small ones. */
  delaysMs: readonly number[];
  /** Mails waiting for a retry at most; beyond, a mail that would wait fails at once. */
  maxWaiting?: number;
}

export const MAX_WAITING = 200;

/**
 * Sends the portal's mails so that a minute without submission (a Dovecot reload after an
 * account change, a mail server restart) loses none. `send` returns at once; the attempts
 * run in the background, each on a new connection: one now, then one after each delay.
 * A 4xx reply or a transport failure is retried, a 5xx reply is final. A final failure is
 * logged and written to the audit log as `mail.failed`, with the kind of mail, the
 * recipient (masked when it is a recovery address), the attempts and the error class.
 * Never the mail itself: it carries links. Waiting mails live in memory only; on shutdown
 * they are dropped and their number is logged.
 */
export class Outbox {
  private readonly sleepers = new Set<() => void>();
  private stopped = false;

  constructor(
    private readonly d: OutboxDeps,
    private readonly opts: OutboxOptions,
  ) {}

  send(mail: QueuedMail): void {
    this.d.background.run(`mail-${mail.kind}`, () => this.deliver(mail));
  }

  /** Mails waiting for their next attempt now. */
  get waiting(): number {
    return this.sleepers.size;
  }

  /** Shutdown: waiting mails are dropped (logged with their number); returns that number. */
  stop(): number {
    this.stopped = true;
    const dropped = this.sleepers.size;
    for (const wake of [...this.sleepers]) wake();
    if (dropped > 0) this.d.log.warn('mail retries dropped at shutdown', { count: dropped });
    return dropped;
  }

  private async deliver(mail: QueuedMail): Promise<void> {
    const { mailer, log } = this.d;
    for (let attempt = 1; ; attempt++) {
      let errorClass: MailErrorClass;
      try {
        await mailer.send({ to: mail.to, subject: mail.subject, text: mail.text, html: mail.html });
        if (attempt > 1) log.info('mail sent after retry', { kind: mail.kind, attempt });
        return;
      } catch (err) {
        errorClass = err instanceof MailSendError ? err.errorClass : 'connection';
      }
      const delay = this.opts.delaysMs[attempt - 1];
      if (errorClass === 'smtp-5xx' || delay === undefined) return this.fail(mail, attempt, errorClass, false);
      if (this.stopped) {
        log.warn('mail dropped at shutdown', { kind: mail.kind, attempt, errorClass });
        return;
      }
      if (this.sleepers.size >= (this.opts.maxWaiting ?? MAX_WAITING)) {
        log.warn('mail retry queue full', { kind: mail.kind, waiting: this.sleepers.size });
        return this.fail(mail, attempt, errorClass, true);
      }
      log.info('mail retry scheduled', { kind: mail.kind, attempt, errorClass, delayMs: delay });
      if (!(await this.sleep(delay))) return; // dropped at shutdown, counted by stop()
    }
  }

  /** Resolves true after `ms`, or false at once when the outbox stops. */
  private sleep(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (slept: boolean) => {
        clearTimeout(timer);
        this.sleepers.delete(wake);
        resolve(slept);
      };
      const wake = () => done(false);
      const timer = setTimeout(() => done(true), ms);
      this.sleepers.add(wake);
    });
  }

  private fail(mail: QueuedMail, attempts: number, errorClass: MailErrorClass, queueFull: boolean): void {
    this.d.log.error('mail failed', { kind: mail.kind, attempts, errorClass, queueFull });
    const to = mail.toRecovery ? maskAddress(mail.to) : mail.to;
    try {
      audit(this.d.db, this.d.clock(), {
        actor: '',
        role: 'system',
        ip: '',
        action: MAIL_FAILED,
        target: mail.about,
        outcome: 'failed',
        detail: `kind=${mail.kind} to=${to} attempts=${attempts} error=${errorClass}${queueFull ? ' queue=full' : ''}`,
      });
    } catch (err) {
      this.d.log.error('mail failed: audit entry not written', { kind: mail.kind, error: err });
    }
  }
}
