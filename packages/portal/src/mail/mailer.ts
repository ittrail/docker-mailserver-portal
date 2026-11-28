import { readFileSync } from 'node:fs';
import nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';
import type { Config } from '../config.js';
import type { Logger } from '../log.js';

export interface OutgoingMail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** One attempt: a new SMTP connection, the mail, done. Retries are the outbox's job. */
export interface Mailer {
  send(mail: OutgoingMail): Promise<void>;
}

/**
 * Why an attempt failed, as far as retrying is concerned: `smtp-5xx` is a permanent
 * rejection (wrong credentials, refused recipient); the others may pass a minute later.
 */
export type MailErrorClass = 'timeout' | 'connection' | 'smtp-4xx' | 'smtp-5xx';

/** A failed attempt with its class and codes only: a server's reply text may quote the message. */
export class MailSendError extends Error {
  constructor(
    readonly errorClass: MailErrorClass,
    readonly errorCode: string | null = null,
    readonly responseCode: number | null = null,
  ) {
    super(`mail not sent (${errorClass}${errorCode ? `, ${errorCode}` : ''}${responseCode ? `, ${responseCode}` : ''})`);
    this.name = 'MailSendError';
  }
}

/**
 * An SMTP reply decides first (5xx permanent, 4xx transient); without one, a timeout is
 * `timeout` and everything else (refused, reset, dropped at any stage, TLS handshake,
 * an unexpected reply) is `connection`.
 */
export function classifySendError(err: unknown): MailErrorClass {
  const e = (err ?? {}) as { code?: unknown; responseCode?: unknown };
  const reply = typeof e.responseCode === 'number' ? e.responseCode : null;
  if (reply !== null && reply >= 500 && reply <= 599) return 'smtp-5xx';
  if (reply !== null && reply >= 400 && reply <= 499) return 'smtp-4xx';
  return e.code === 'ETIMEDOUT' ? 'timeout' : 'connection';
}

/**
 * The SMTP connection: submission with STARTTLS required, the certificate checked
 * against SMTP_TLS_SERVERNAME (the container name `mailserver` is not in it), an extra
 * CA only when SMTP_TLS_CA_FILE is set. Nodemailer's own logging stays off, so neither
 * the AUTH exchange nor a message body reaches stdout.
 */
export function transportOptions(config: Config): SMTPTransport.Options {
  const { smtp } = config;
  return {
    host: smtp.host,
    port: smtp.port,
    secure: false,
    requireTLS: true,
    ignoreTLS: false,
    auth: { user: smtp.user, pass: smtp.password },
    tls: {
      servername: smtp.tlsServername,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      ca: smtp.tlsCaFile ? readFileSync(smtp.tlsCaFile, 'utf8') : undefined,
    },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    logger: false,
    debug: false,
  };
}

function recipientDomain(to: string): string {
  const at = to.lastIndexOf('@');
  return at >= 0 ? to.slice(at + 1) : '';
}

export function createMailer(config: Config, log?: Logger): Mailer {
  const transport = nodemailer.createTransport(transportOptions(config));
  return {
    async send(mail) {
      const started = Date.now();
      try {
        await transport.sendMail({ from: config.smtp.from, to: mail.to, subject: mail.subject, text: mail.text, html: mail.html });
        log?.info('mail sent', { toDomain: recipientDomain(mail.to), ms: Date.now() - started });
      } catch (err) {
        const e = (err ?? {}) as { code?: unknown; responseCode?: unknown; command?: unknown };
        const errorClass = classifySendError(err);
        const errorCode = typeof e.code === 'string' ? e.code : null;
        const responseCode = typeof e.responseCode === 'number' ? e.responseCode : null;
        // Only the failure's codes: a nodemailer message may quote the server's reply.
        log?.warn('mail not sent', {
          toDomain: recipientDomain(mail.to),
          errorClass,
          errorCode,
          responseCode,
          smtpCommand: typeof e.command === 'string' && !/^AUTH/i.test(e.command) ? e.command : null,
          ms: Date.now() - started,
        });
        throw new MailSendError(errorClass, errorCode, responseCode);
      }
    },
  };
}
