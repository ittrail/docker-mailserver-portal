import type { Config } from '../config.js';
import { escapeHtml } from '../views/html.js';
import { formatDateTime } from '../i18n/format.js';
import { appTitle, instanceVars, plural, t } from '../i18n/index.js';

/**
 * The portal's mails: German and English in one message, German first,
 * a text part and a plain HTML part, no image, no external resource. Only the three
 * link mails carry a URL with a token.
 */
export interface MailContent {
  subject: string;
  text: string;
  html: string;
}

interface Part {
  paragraphs: string[];
  link?: { url: string; label: string };
}

function compose(config: Config, subject: { de: string; en: string }, de: Part, en: Part): MailContent {
  const footer = {
    de: `${appTitle('de', config)} · ${config.serverLabel}. Diese Mail wurde automatisch verschickt.`,
    en: `${appTitle('en', config)} · ${config.serverLabel}. This mail was sent automatically.`,
  };
  const textPart = (label: string, p: Part, foot: string) =>
    [`[${label}]`, '', ...p.paragraphs.flatMap((x) => [x, '']), ...(p.link ? [`${p.link.label}:`, p.link.url, ''] : []), foot].join('\n');
  const htmlPart = (lang: 'de' | 'en', p: Part, foot: string) =>
    `<div lang="${lang}">\n` +
    p.paragraphs.map((x) => `<p>${escapeHtml(x)}</p>`).join('\n') +
    (p.link
      ? `\n<p><a href="${escapeHtml(p.link.url)}" style="color:#1f5b85;font-weight:600">${escapeHtml(p.link.label)}</a></p>\n<p style="font-size:13px;color:#4d5d68;word-break:break-all">${escapeHtml(p.link.url)}</p>`
      : '') +
    `\n<p style="font-size:13px;color:#4d5d68">${escapeHtml(foot)}</p>\n</div>`;
  const subjectLine = `${subject.de} / ${subject.en}`.replace(/[\r\n]+/g, ' ');
  return {
    subject: subjectLine,
    text: `${textPart('Deutsch', de, footer.de)}\n\n------------------------------------------------------------\n\n${textPart('English', en, footer.en)}\n`,
    html:
      `<!doctype html>\n<html><head><meta charset="utf-8"><title>${escapeHtml(subjectLine)}</title></head>\n` +
      `<body style="margin:0;padding:24px;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;font-size:15px;line-height:1.55;color:#1b2a35;background:#ffffff">\n` +
      `<div style="max-width:36rem">\n${htmlPart('de', de, footer.de)}\n<hr style="border:0;border-top:1px solid #d5dde2;margin:24px 0">\n${htmlPart('en', en, footer.en)}\n</div>\n</body></html>\n`,
  };
}

const minutes = (s: number) => Math.round(s / 60);
const hours = (s: number) => Math.round(s / 3600);
const minutesDe = (n: number) => `${n} ${plural('de', n, 'Minute', 'Minuten')}`;
const minutesEn = (n: number) => `${n} ${plural('en', n, 'minute', 'minutes')}`;
const hoursDe = (n: number) => `${n} ${plural('de', n, 'Stunde', 'Stunden')}`;
const hoursEn = (n: number) => `${n} ${plural('en', n, 'hour', 'hours')}`;

export function resetLinkMail(config: Config, o: { mailbox: string; token: string }): MailContent {
  const url = `${config.publicUrl}/reset/${o.token}`;
  const m = minutes(config.resetLinkTtlSeconds);
  return compose(
    config,
    { de: `Neues Passwort für ${o.mailbox}`, en: `New password for ${o.mailbox}` },
    {
      paragraphs: [
        `Für das Postfach ${o.mailbox} wurde ein neues Passwort angefordert. Mit dem Link unten setzt du es. Der Link gilt ${minutesDe(m)} und funktioniert nur einmal.`,
        'Hast du nichts angefordert, kannst du diese Mail ignorieren. Das Passwort bleibt dann, wie es ist.',
      ],
      link: { url, label: 'Neues Passwort setzen' },
    },
    {
      paragraphs: [
        `A new password was requested for the mailbox ${o.mailbox}. Use the link below to set it. The link is valid for ${minutesEn(m)} and works only once.`,
        'If you did not ask for this, you can ignore this mail. The password then stays as it is.',
      ],
      link: { url, label: 'Set a new password' },
    },
  );
}

export function adminLinkMail(config: Config, o: { mailbox: string; token: string }): MailContent {
  const url = `${config.publicUrl}/reset/${o.token}`;
  const h = hours(config.adminLinkTtlSeconds);
  return compose(
    config,
    { de: `Passwort setzen für ${o.mailbox}`, en: `Set the password for ${o.mailbox}` },
    {
      paragraphs: [
        `Ein Administrator hat für das Postfach ${o.mailbox} einen Link zum Setzen des Passworts erzeugt. Der Link gilt ${hoursDe(h)} und funktioniert nur einmal.`,
        'Gib diesen Link nicht weiter.',
      ],
      link: { url, label: 'Passwort setzen' },
    },
    {
      paragraphs: [
        `An administrator created a link to set the password of the mailbox ${o.mailbox}. The link is valid for ${hoursEn(h)} and works only once.`,
        'Do not pass this link on.',
      ],
      link: { url, label: 'Set the password' },
    },
  );
}

export function recoveryConfirmMail(config: Config, o: { mailbox: string; token: string }): MailContent {
  const url = `${config.publicUrl}/recovery/confirm/${o.token}`;
  const h = hours(config.recoveryConfirmTtlSeconds);
  return compose(
    config,
    { de: `Zweitadresse für ${o.mailbox} bestätigen`, en: `Confirm the recovery address for ${o.mailbox}` },
    {
      paragraphs: [
        `Diese Adresse soll als Zweitadresse für das Postfach ${o.mailbox} eingetragen werden. Über sie kann das Passwort des Postfachs zurückgesetzt werden.`,
        `Bestätige das mit dem Link unten. Er gilt ${hoursDe(h)}. Kennst du das Postfach nicht, ignoriere diese Mail; dann wird nichts eingetragen.`,
      ],
      link: { url, label: 'Zweitadresse bestätigen' },
    },
    {
      paragraphs: [
        `This address is to become the recovery address of the mailbox ${o.mailbox}. It can be used to reset the mailbox's password.`,
        `Confirm this with the link below. It is valid for ${hoursEn(h)}. If you do not know the mailbox, ignore this mail; nothing is registered then.`,
      ],
      link: { url, label: 'Confirm the recovery address' },
    },
  );
}

export type ChangeWay = 'reset' | 'self' | 'admin' | 'admin_link';

export function passwordChangedMail(config: Config, o: { mailbox: string; when: Date; how: ChangeWay }): MailContent {
  const how = {
    reset: { de: 'über einen Link zum Zurücksetzen', en: 'through a reset link' },
    self: { de: 'nach der Anmeldung mit dem bisherigen Passwort', en: 'after signing in with the previous password' },
    admin: { de: 'durch einen Administrator', en: 'by an administrator' },
    admin_link: { de: 'über einen Link eines Administrators', en: "through an administrator's link" },
  }[o.how];
  return compose(
    config,
    { de: `Passwort von ${o.mailbox} geändert`, en: `Password of ${o.mailbox} changed` },
    {
      paragraphs: [
        `Das Passwort des Postfachs ${o.mailbox} wurde am ${formatDateTime('de', o.when, config.timeZone)} geändert, ${how.de}. Offene Links zum Zurücksetzen gelten nicht mehr.`,
        'Warst du das nicht, wende dich bitte sofort an deinen Administrator.',
      ],
    },
    {
      paragraphs: [
        `The password of the mailbox ${o.mailbox} was changed on ${formatDateTime('en', o.when, config.timeZone)}, ${how.en}. Open reset links are no longer valid.`,
        'If this was not you, please contact your administrator at once.',
      ],
    },
  );
}

export function recoveryChangedMail(
  config: Config,
  o: { mailbox: string; masked: string; by: 'owner_pending' | 'owner_confirmed' | 'admin' | 'admin_removed' },
): MailContent {
  const text = {
    owner_pending: {
      de: `Für das Postfach ${o.mailbox} wurde eine neue Zweitadresse angegeben: ${o.masked}. Sie gilt erst, wenn der Link in der Bestätigungsmail an diese Adresse geöffnet und bestätigt wurde. Bis dahin bleibt die bisherige.`,
      en: `A new recovery address was given for the mailbox ${o.mailbox}: ${o.masked}. It takes effect only once the link in the confirmation mail to that address has been opened and confirmed. Until then the previous one stays.`,
    },
    owner_confirmed: {
      de: `Die Zweitadresse des Postfachs ${o.mailbox} ist jetzt ${o.masked}. Über sie kann das Passwort zurückgesetzt werden.`,
      en: `The recovery address of the mailbox ${o.mailbox} is now ${o.masked}. It can be used to reset the password.`,
    },
    admin: {
      de: `Ein Administrator hat für das Postfach ${o.mailbox} die Zweitadresse ${o.masked} eingetragen. Sie gilt ab sofort; über sie kann das Passwort zurückgesetzt werden.`,
      en: `An administrator registered ${o.masked} as the recovery address of the mailbox ${o.mailbox}. It takes effect at once; it can be used to reset the password.`,
    },
    admin_removed: {
      de: `Ein Administrator hat die Zweitadresse des Postfachs ${o.mailbox} entfernt. Ein Zurücksetzen per Link ist erst wieder möglich, wenn eine neue eingetragen ist.`,
      en: `An administrator removed the recovery address of the mailbox ${o.mailbox}. A reset by link is possible again once a new one is registered.`,
    },
  }[o.by];
  return compose(
    config,
    { de: `Zweitadresse von ${o.mailbox}`, en: `Recovery address of ${o.mailbox}` },
    { paragraphs: [text.de, 'Warst du das nicht, wende dich bitte an deinen Administrator.'] },
    { paragraphs: [text.en, 'If this was not you, please contact your administrator.'] },
  );
}

/**
 * The admin sign-in with the mailbox password for the invited address (since 0.3.0): the
 * switch is off, the address is released, or it waits for a server admin's release.
 */
export type MailboxWay = 'off' | 'allowed' | 'needs_release';

/** The sentences that name how the invited address signs in (the ways that work for it). */
function signinSentences(config: Config, email: string, way: MailboxWay): { de: string[]; en: string[] } {
  const service = config.adminSignin !== 'off';
  const signin = { de: instanceVars('de', config).signin, en: instanceVars('en', config).signin };
  if (!service) {
    return way === 'allowed'
      ? { de: [`Melde dich mit der Adresse ${email} und dem Passwort deines Postfachs an.`], en: [`Sign in with the address ${email} and the password of your mailbox.`] }
      : {
          de: [`Anmelden kannst du dich mit der Adresse ${email} und dem Passwort deines Postfachs, sobald ein Server-Admin das für deine Adresse freigibt.`],
          en: [`You can sign in with the address ${email} and the password of your mailbox once a server admin releases this for your address.`],
        };
  }
  const de = [`Melde dich mit genau dieser Adresse (${email}) beim ${signin.de} an. Hast du dort noch kein Konto, legst du es bei der Anmeldung an.`];
  const en = [`Sign in at the ${signin.en} with exactly this address (${email}). If you have no account there yet, you create it while signing in.`];
  if (way === 'allowed') {
    de.push('Du kannst dich auch mit dem Passwort deines Postfachs anmelden.');
    en.push('You can also sign in with the password of your mailbox.');
  } else if (way === 'needs_release') {
    de.push('Mit dem Passwort deines Postfachs geht es, sobald ein Server-Admin das für deine Adresse freigibt.');
    en.push('With the password of your mailbox it works once a server admin releases this for your address.');
  }
  return { de, en };
}

export function adminInviteMail(
  config: Config,
  o: { email: string; role: 'server_admin' | 'domain_admin'; domains: string[]; mailboxWay?: MailboxWay },
): MailContent {
  const url = `${config.publicUrl}/admin/login`;
  const de =
    o.role === 'server_admin'
      ? 'als Server-Admin eingetragen; du verwaltest damit alle Domains'
      : `als Domain-Admin für ${o.domains.join(', ')} eingetragen`;
  const en =
    o.role === 'server_admin' ? 'registered as server admin; you manage all domains' : `registered as domain admin for ${o.domains.join(', ')}`;
  const ways = signinSentences(config, o.email, o.mailboxWay ?? 'off');
  // 'Mail administration' inside a sentence: lower case unless an operator name stands in front
  const titleEn = config.operatorName ? appTitle('en', config) : t('en', 'app.title').toLowerCase();
  return compose(
    config,
    { de: `Zugang zur ${appTitle('de', config)}`, en: `Access to the ${titleEn}` },
    {
      paragraphs: [`Du wurdest in der ${appTitle('de', config)} (${config.serverLabel}) ${de}.`, ...ways.de],
      link: { url, label: 'Zur Mail-Verwaltung' },
    },
    {
      paragraphs: [`You were ${en} in the ${titleEn} (${config.serverLabel}).`, ...ways.en],
      link: { url, label: 'Open the mail administration' },
    },
  );
}
