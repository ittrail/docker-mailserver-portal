import { MailSendError, type Mailer, type MailErrorClass, type OutgoingMail } from '../src/mail/mailer.js';

const SHAPE: Record<MailErrorClass, [string | null, number | null]> = {
  timeout: ['ETIMEDOUT', null],
  connection: ['ESOCKET', null],
  'smtp-4xx': ['EENVELOPE', 451],
  'smtp-5xx': ['EAUTH', 535],
};

/** Records every mail instead of sending it; can fail the way submission fails. */
export class FakeMailer implements Mailer {
  /** Delivered mails. */
  readonly sent: OutgoingMail[] = [];
  /** Every attempt, delivered or not. */
  readonly attempts: OutgoingMail[] = [];
  /** Every attempt fails with this class (SMTP down); `true` means `connection`. */
  failing: boolean | MailErrorClass = false;
  private readonly script: MailErrorClass[] = [];

  /** The next attempts fail with these classes, in order; then `failing` applies again. */
  failNext(...classes: MailErrorClass[]): void {
    this.script.push(...classes);
  }

  async send(mail: OutgoingMail): Promise<void> {
    this.attempts.push({ ...mail });
    const fail = this.script.shift() ?? (this.failing === true ? 'connection' : this.failing || null);
    if (fail) throw new MailSendError(fail, ...SHAPE[fail]);
    this.sent.push({ ...mail });
  }

  to(address: string): OutgoingMail[] {
    return this.sent.filter((m) => m.to === address);
  }

  /** The token of the newest link mail to this address. */
  tokenFor(address: string, kind: 'reset' | 'recovery/confirm' = 'reset'): string | undefined {
    const re = new RegExp(`/${kind.replace('/', '\\/')}/([A-Za-z0-9_-]{43})`);
    for (const m of [...this.to(address)].reverse()) {
      const hit = re.exec(m.text);
      if (hit) return hit[1];
    }
    return undefined;
  }

  clear(): void {
    this.sent.length = 0;
    this.attempts.length = 0;
  }
}
