import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { testConfig, captureLog } from '../helpers.js';
import { transportOptions, createMailer, classifySendError, MailSendError, type MailErrorClass } from '../../src/mail/mailer.js';
import { Outbox } from '../../src/mail/outbox.js';
import { Background } from '../../src/jobs/background.js';
import { openDatabase } from '../../src/db/db.js';
import * as tpl from '../../src/mail/templates.js';
import { emailChannel } from '../../src/mail/channel.js';
import { FakeMailer } from '../fake-mailer.js';

const config = testConfig();
const when = new Date('2026-11-25T10:00:00Z');
const TOKEN = 'T'.repeat(43);
const TOKEN_URL = /\/(reset|recovery\/confirm)\/[A-Za-z0-9_-]{20,}/;

const linkMails = {
  reset: tpl.resetLinkMail(config, { mailbox: 'carl@alpha.test', token: TOKEN }),
  adminLink: tpl.adminLinkMail(config, { mailbox: 'carl@alpha.test', token: TOKEN }),
  recoveryConfirm: tpl.recoveryConfirmMail(config, { mailbox: 'carl@alpha.test', token: TOKEN }),
};
const noticeMails = {
  passwordChangedReset: tpl.passwordChangedMail(config, { mailbox: 'carl@alpha.test', when, how: 'reset' }),
  passwordChangedSelf: tpl.passwordChangedMail(config, { mailbox: 'carl@alpha.test', when, how: 'self' }),
  passwordChangedAdmin: tpl.passwordChangedMail(config, { mailbox: 'carl@alpha.test', when, how: 'admin' }),
  recoveryPending: tpl.recoveryChangedMail(config, { mailbox: 'carl@alpha.test', masked: 'c…l@e…e.test', by: 'owner_pending' }),
  recoveryActive: tpl.recoveryChangedMail(config, { mailbox: 'carl@alpha.test', masked: 'c…l@e…e.test', by: 'owner_confirmed' }),
  recoveryAdmin: tpl.recoveryChangedMail(config, { mailbox: 'carl@alpha.test', masked: 'c…l@e…e.test', by: 'admin' }),
  invite: tpl.adminInviteMail(config, { email: 'anna@alpha.test', role: 'domain_admin', domains: ['alpha.test', 'beta.test'] }),
  inviteServer: tpl.adminInviteMail(config, { email: 'root@ops.test', role: 'server_admin', domains: [] }),
};

test('every mail has both languages, German first, a text and an HTML part', () => {
  for (const [name, m] of Object.entries({ ...linkMails, ...noticeMails })) {
    assert.ok(m.subject.length > 5 && !/[\r\n]/.test(m.subject), name);
    assert.ok(m.text.length > 40, name);
    assert.ok(m.html.startsWith('<!doctype html>'), name);
    const de = m.text.indexOf('[Deutsch]');
    const en = m.text.indexOf('[English]');
    assert.ok(de >= 0 && en > de, `${name}: German first, then English`);
    const hde = m.html.indexOf('lang="de"');
    const hen = m.html.indexOf('lang="en"');
    assert.ok(hde >= 0 && hen > hde, `${name}: html German first`);
    assert.doesNotMatch(m.html, /<script|<img|<link|https?:\/\/(?!mailadmin\.test)/i, `${name}: no external resource`);
  }
});

test('only the link mails contain a URL with a token, and they contain exactly the right one', () => {
  for (const [name, m] of Object.entries(noticeMails)) {
    assert.doesNotMatch(m.text, TOKEN_URL, name);
    assert.doesNotMatch(m.html, TOKEN_URL, name);
    assert.ok(!m.text.includes(TOKEN) && !m.html.includes(TOKEN), name);
  }
  assert.ok(linkMails.reset.text.includes(`https://mailadmin.test/reset/${TOKEN}`));
  assert.ok(linkMails.adminLink.text.includes(`https://mailadmin.test/reset/${TOKEN}`));
  assert.ok(linkMails.recoveryConfirm.text.includes(`https://mailadmin.test/recovery/confirm/${TOKEN}`));
  assert.ok(linkMails.reset.html.includes(`href="https://mailadmin.test/reset/${TOKEN}"`));
  assert.match(linkMails.reset.text, /30 Minuten/);
  assert.match(linkMails.reset.text, /30 minutes/);
  assert.match(linkMails.adminLink.text, /24 Stunden/);
  assert.match(linkMails.recoveryConfirm.text, /24 hours/);
});

test('the validity in the link mails has its plural: 1 Minute / 1 Stunde, 2 Minuten / 2 Stunden', () => {
  const at = (env: Record<string, string>) => {
    const c = testConfig(env);
    return [
      tpl.resetLinkMail(c, { mailbox: 'carl@alpha.test', token: TOKEN }).text,
      tpl.adminLinkMail(c, { mailbox: 'carl@alpha.test', token: TOKEN }).text,
      tpl.recoveryConfirmMail(c, { mailbox: 'carl@alpha.test', token: TOKEN }).text,
    ];
  };
  const [reset1, admin1, confirm1] = at({ RESET_LINK_TTL_SECONDS: '60', ADMIN_LINK_TTL_SECONDS: '3600', RECOVERY_CONFIRM_TTL_SECONDS: '3600' });
  assert.match(reset1!, /gilt 1 Minute und/);
  assert.match(reset1!, /valid for 1 minute and/);
  assert.match(admin1!, /gilt 1 Stunde und/);
  assert.match(admin1!, /valid for 1 hour and/);
  assert.match(confirm1!, /Er gilt 1 Stunde\./);
  assert.match(confirm1!, /It is valid for 1 hour\./);
  const [reset2, admin2, confirm2] = at({ RESET_LINK_TTL_SECONDS: '120', ADMIN_LINK_TTL_SECONDS: '7200', RECOVERY_CONFIRM_TTL_SECONDS: '7200' });
  assert.match(reset2!, /gilt 2 Minuten und/);
  assert.match(reset2!, /valid for 2 minutes and/);
  assert.match(admin2!, /gilt 2 Stunden und/);
  assert.match(admin2!, /valid for 2 hours and/);
  assert.match(confirm2!, /Er gilt 2 Stunden\./);
  assert.match(confirm2!, /It is valid for 2 hours\./);
});

/** Every template, for one configuration. */
function allMails(c: ReturnType<typeof testConfig>) {
  return {
    reset: tpl.resetLinkMail(c, { mailbox: 'carl@alpha.test', token: TOKEN }),
    adminLink: tpl.adminLinkMail(c, { mailbox: 'carl@alpha.test', token: TOKEN }),
    recoveryConfirm: tpl.recoveryConfirmMail(c, { mailbox: 'carl@alpha.test', token: TOKEN }),
    ...Object.fromEntries((['reset', 'self', 'admin', 'admin_link'] as const).map((how) => [`changed-${how}`, tpl.passwordChangedMail(c, { mailbox: 'carl@alpha.test', when, how })])),
    ...Object.fromEntries(
      (['owner_pending', 'owner_confirmed', 'admin', 'admin_removed'] as const).map((by) => [`recovery-${by}`, tpl.recoveryChangedMail(c, { mailbox: 'carl@alpha.test', masked: 'c…l@e…e.test', by })]),
    ),
    invite: tpl.adminInviteMail(c, { email: 'anna@alpha.test', role: 'domain_admin', domains: ['alpha.test', 'beta.test'] }),
    inviteServer: tpl.adminInviteMail(c, { email: 'root@ops.test', role: 'server_admin', domains: [] }),
  };
}

test('mails read right with and without OPERATOR_NAME and SIGNIN_NAME: no placeholder, no stray space, the names where they belong', () => {
  const variants: Array<{ env: Record<string, string>; operator: string | null; signin: { de: string; en: string } }> = [
    { env: {}, operator: null, signin: { de: 'beim Anmeldedienst', en: 'the sign-in service' } },
    { env: { OPERATOR_NAME: 'Example Hosting', SIGNIN_NAME: 'Example Login' }, operator: 'Example Hosting', signin: { de: 'beim Example Login', en: 'the Example Login' } },
  ];
  for (const v of variants) {
    const mails = allMails(testConfig(v.env));
    for (const [name, m] of Object.entries(mails)) {
      for (const [part, s] of Object.entries({ subject: m.subject, text: m.text })) {
        const label = `${name} ${part} ${v.operator ?? 'without operator'}`;
        assert.doesNotMatch(s, /[{}]|undefined|null/, label);
        for (const line of s.split('\n')) {
          assert.doesNotMatch(line, / {2}| [.,;:!?)](\s|$)/, `${label}: ${line}`);
          assert.equal(line, line.trim(), `${label}: ${line}`);
        }
      }
      const footer = v.operator ? `${v.operator} Mail-Verwaltung · mx1.` : 'Mail-Verwaltung · mx1.';
      assert.ok(m.text.includes(footer), `${name}: footer ${footer}`);
      assert.ok(m.text.includes(v.operator ? `${v.operator} mail administration · mx1.` : 'Mail administration · mx1.'), `${name}: English footer`);
      if (!v.operator) assert.doesNotMatch(m.text + m.html, /Example/, name);
    }
    assert.ok(mails.invite.text.includes(v.signin.de), `invite names ${v.signin.de}`);
    assert.ok(mails.invite.text.includes(v.signin.en), `invite names ${v.signin.en}`);
    assert.equal(mails.invite.subject, v.operator ? `Zugang zur ${v.operator} Mail-Verwaltung / Access to the ${v.operator} mail administration` : 'Zugang zur Mail-Verwaltung / Access to the mail administration');
  }
});

test('times in mails are shown in TIME_ZONE, with the zone named', () => {
  const at = (zone: string) => tpl.passwordChangedMail(testConfig({ TIME_ZONE: zone }), { mailbox: 'carl@alpha.test', when, how: 'self' }).text;
  assert.match(at('UTC'), /25\.11\.2026, 10:00 UTC/);
  assert.match(at('Europe/Vienna'), /25\.11\.2026, 11:00 MEZ/);
  assert.match(at('Europe/Vienna'), /25\/11\/2026, 11:00 CET/);
});

test('values in mails are escaped in HTML', () => {
  const m = tpl.recoveryChangedMail(config, { mailbox: 'x<b>@alpha.test', masked: '<i>', by: 'admin' });
  assert.ok(!m.html.includes('<b>') && !m.html.includes('<i>'));
});

test('the SMTP transport requires STARTTLS and checks the certificate against SMTP_TLS_SERVERNAME', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pdev-ca-'));
  try {
    const ca = path.join(dir, 'ca.pem');
    writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nMIIBdummy\n-----END CERTIFICATE-----\n');
    const o = transportOptions(testConfig({ SMTP_HOST: 'mailserver', SMTP_PORT: '587', SMTP_TLS_SERVERNAME: 'mx1.central.test', SMTP_TLS_CA_FILE: ca }));
    assert.equal(o.host, 'mailserver');
    assert.equal(o.port, 587);
    assert.equal(o.secure, false);
    assert.equal(o.requireTLS, true);
    assert.equal(o.ignoreTLS, false);
    assert.deepEqual(o.auth, { user: 'portal@portal.test', pass: 'dummy-smtp-password' });
    assert.equal(o.tls?.servername, 'mx1.central.test');
    assert.equal(o.tls?.rejectUnauthorized, true);
    assert.equal(o.tls?.minVersion, 'TLSv1.2');
    assert.match(String(o.tls?.ca), /BEGIN CERTIFICATE/);
    assert.equal(o.logger, false);
    assert.equal(o.debug, false);
    assert.equal(transportOptions(testConfig()).tls?.ca, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed send rejects, and neither the SMTP password nor the mail body reaches the log', async () => {
  const srv = createServer((s) => s.destroy());
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  srv.close();
  const cap = captureLog();
  const mailer = createMailer(testConfig({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(port) }), cap.log);
  await assert.rejects(mailer.send({ to: 'carl.private@example.test', ...linkMails.reset }));
  const all = cap.raw.join('\n');
  assert.ok(cap.raw.length >= 1);
  assert.ok(!all.includes('dummy-smtp-password'));
  assert.ok(!all.includes(TOKEN));
});

test('the e-mail recovery channel hands the mail to the outbox, which sends it to the recovery address', async () => {
  const fake = new FakeMailer();
  const { log } = captureLog();
  const background = new Background(log);
  const outbox = new Outbox({ mailer: fake, db: openDatabase(':memory:'), log, clock: () => when, background }, { delaysMs: [] });
  const ch = emailChannel(outbox);
  assert.equal(ch.type, 'email');
  ch.send('carl.private@example.test', noticeMails.passwordChangedReset, { kind: 'password_notice', about: 'carl@alpha.test' });
  await background.idle();
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0]!.to, 'carl.private@example.test');
  assert.equal(fake.sent[0]!.subject, noticeMails.passwordChangedReset.subject);
});

/** A one-shot SMTP server on 127.0.0.1 that answers the greeting with `reply` (or drops the connection). */
async function smtpServer(reply: string | null): Promise<{ port: number; close: () => void }> {
  const srv = createServer((s) => {
    if (reply === null) s.destroy();
    else s.end(reply);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return { port: (srv.address() as { port: number }).port, close: () => srv.close() };
}

test('a failed attempt carries its class, never the reply text: refused and dropped → connection, 421 → smtp-4xx, 554 → smtp-5xx', async () => {
  const closed = await smtpServer(null);
  closed.close();
  const cases: Array<[string | null | 'refused', MailErrorClass]> = [
    ['refused', 'connection'],
    [null, 'connection'],
    ['421 4.3.2 Service not available, try later\r\n', 'smtp-4xx'],
    ['554 5.3.2 Not accepting mail from you\r\n', 'smtp-5xx'],
  ];
  for (const [reply, want] of cases) {
    const srv = reply === 'refused' ? { port: closed.port, close: () => undefined } : await smtpServer(reply);
    const cap = captureLog();
    const mailer = createMailer(testConfig({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(srv.port) }), cap.log);
    const err = await mailer.send({ to: 'carl.private@example.test', ...linkMails.reset }).then(
      () => null,
      (e: unknown) => e,
    );
    srv.close();
    assert.ok(err instanceof MailSendError, String(reply));
    assert.equal(err.errorClass, want, String(reply));
    assert.doesNotMatch(err.message, /not available|accepting|from you/i, 'no server text in the error');
    assert.doesNotMatch(cap.raw.join('\n'), /not available|accepting|from you/i, 'no server text in the log');
  }
});

test('error classes from nodemailer shapes: timeout, connection (socket, TLS, dropped, protocol), 4xx, 5xx including a refused login', () => {
  assert.equal(classifySendError({ code: 'ETIMEDOUT' }), 'timeout');
  for (const code of ['ECONNECTION', 'ESOCKET', 'ETLS', 'EDNS', 'ECONNREFUSED', 'ECONNRESET', 'EPROTOCOL']) assert.equal(classifySendError({ code }), 'connection', code);
  assert.equal(classifySendError({ code: 'EPROTOCOL', responseCode: 421 }), 'smtp-4xx');
  assert.equal(classifySendError({ code: 'EENVELOPE', responseCode: 452 }), 'smtp-4xx');
  assert.equal(classifySendError({ code: 'EAUTH', responseCode: 535 }), 'smtp-5xx');
  assert.equal(classifySendError({ code: 'EENVELOPE', responseCode: 550 }), 'smtp-5xx');
  assert.equal(classifySendError(new Error('anything else')), 'connection');
  assert.equal(classifySendError(undefined), 'connection');
});
