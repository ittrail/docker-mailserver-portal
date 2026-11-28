/**
 * Helpers for the portal tests (matrix, security, browser setup): the route manifest from
 * the portal image, `data-testid`s in a page, mailbox sessions, the admin assignments the
 * tests rely on, and links in the portal's mails.
 */
import { exec } from './docker.js';
import { ENV } from './env.js';
import { unescapeHtml } from './http.js';
import { newSession, signInAs, type Session } from './signin.js';

export const PORTAL_CONTAINER = process.env.PORTAL_CONTAINER ?? 'mailadmin-test-portal-1';
export const PORTAL_ALT_CONTAINER = process.env.PORTAL_ALT_CONTAINER ?? 'mailadmin-test-portal-alt-1';
export const PORTAL_RO_CONTAINER = process.env.PORTAL_RO_CONTAINER ?? 'mailadmin-test-portal-ro-1';
/** portal-alt: default rate limits, 12-second links and mailbox sessions, database on tmpfs. */
export const PORTAL_ALT_URL = process.env.PORTAL_ALT_URL ?? 'https://alt.mailadmin.test';
/** portal-ro: in front of the read-only worker. */
export const PORTAL_RO_URL = process.env.PORTAL_RO_URL ?? 'https://ro.mailadmin.test';
export const ALT_TTL_SECONDS = 12;

/** The sender each mailing instance uses (SMTP_FROM in tests/stack/compose.yaml). */
export const SENDERS: Readonly<Record<string, { name: string; address: string }>> = {
  [ENV.portalUrl]: { name: 'Example Hosting Mail-Verwaltung', address: 'mailadmin@portal.test' },
  [PORTAL_ALT_URL]: { name: 'Mail-Verwaltung', address: 'mailadmin@portal.test' },
};

/** Display name and address of a stored mail's From header (unfolded, quotes around the name removed). */
export function senderOf(headers: string): { name: string; address: string } | null {
  const line = /^From:[ \t]*(.*)$/im.exec(headers.replace(/\r?\n[ \t]+/g, ' '))?.[1]?.trim();
  const m = line ? /^(?:"((?:[^"\\]|\\.)*)"|([^"<]*?))\s*<([^<>\s]+)>$/.exec(line) : null;
  if (!m) return null;
  return { name: (m[1] ?? m[2] ?? '').replace(/\\(.)/g, '$1').trim(), address: m[3]! };
}

export interface ManifestEntry {
  method: 'GET' | 'POST';
  path: string;
  role: 'public' | 'mailbox' | 'domain_admin' | 'server_admin';
  params: string[];
  csrf: boolean;
}

/**
 * The route manifest as the image prints it (`npm run routes` = `node dist/src/cli/routes.js`;
 * called directly because npm wants a writable home and the image's root is read-only).
 */
export async function routeManifest(container = PORTAL_CONTAINER): Promise<ManifestEntry[]> {
  const r = await exec(container, ['node', 'dist/src/cli/routes.js']);
  if (r.exitCode !== 0) throw new Error(`routes: exit ${r.exitCode}: ${r.stderr.toString()}`);
  return JSON.parse(r.stdout.toString('utf8')) as ManifestEntry[];
}

/** Every `data-testid` of a page. */
export function testids(html: string): Set<string> {
  return new Set([...html.matchAll(/data-testid="([^"]+)"/g)].map((m) => unescapeHtml(m[1]!)));
}

export function has(html: string, id: string): boolean {
  return testids(html).has(id);
}

/** The element (start tag to its end, roughly) carrying a testid — for scoping checks to a row. */
export function section(html: string, id: string): string | null {
  const at = html.indexOf(`data-testid="${id}"`);
  if (at < 0) return null;
  const open = html.lastIndexOf('<', at);
  const tag = /^<([a-z0-9]+)/i.exec(html.slice(open))?.[1] ?? 'div';
  let depth = 0;
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
  re.lastIndex = open;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return html.slice(open, m.index + m[0].length);
  }
  return html.slice(open);
}

/** The visible text of a piece of HTML (tags removed, entities decoded, spaces folded). */
export function text(html: string): string {
  return unescapeHtml(html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** The form with this testid: its action and every named field with its current value. */
export function formOf(html: string, id: string): { action: string; fields: Record<string, string> } | null {
  const f = section(html, id);
  if (!f) return null;
  const action = unescapeHtml(/action="([^"]*)"/.exec(f)?.[1] ?? '');
  const fields: Record<string, string> = {};
  for (const m of f.matchAll(/<input\b[^>]*>/gi)) {
    const tag = m[0];
    const name = /\bname="([^"]*)"/.exec(tag)?.[1];
    if (!name) continue;
    const type = /\btype="([^"]*)"/.exec(tag)?.[1] ?? 'text';
    if ((type === 'radio' || type === 'checkbox') && !/\bchecked\b/.test(tag)) continue;
    fields[name] = unescapeHtml(/\bvalue="([^"]*)"/.exec(tag)?.[1] ?? '');
  }
  return { action, fields };
}

/** Sign in with the mailbox password; throws unless the portal shows the mailbox page. */
export async function mailboxSignIn(address: string, password: string, base: string = ENV.portalUrl): Promise<Session> {
  const s = newSession(base);
  const r = await s.post('/mailbox/login', { address, password });
  if (!has(r.body, 'mailbox-signed-in')) throw new Error(`mailbox sign-in as ${address} failed (status ${r.status}, ended at ${r.url})`);
  return s;
}

/**
 * The admin assignments every portal suite relies on (the portal starts with only the
 * bootstrap server admin): anna for alpha.test and beta.test, ben for gamma.test, and
 * boss@alpha.test as a second server admin — an admin address inside anna's domain, so it
 * is protected from her. Idempotent.
 */
export async function ensureAdmins(base: string = ENV.portalUrl): Promise<Session> {
  const root = await signInAs('root@ops.test', newSession(base));
  let page = (await root.get('/admin/admins')).body;
  for (const [email, domain] of [
    ['anna@alpha.test', 'alpha.test'],
    ['anna@alpha.test', 'beta.test'],
    ['ben@gamma.test', 'gamma.test'],
  ] as const) {
    if (has(page, `domain-admin-row-${domain}-${email}`)) continue;
    const r = await root.post('/admin/admins/domain', { email, domain }, { csrfPage: '/admin/admins' });
    if (!has(r.body, `domain-admin-row-${domain}-${email}`)) throw new Error(`adding ${email} for ${domain} failed (status ${r.status})`);
    page = r.body;
  }
  if (!has(page, 'server-admin-row-boss@alpha.test')) {
    const r = await root.post('/admin/admins/server', { email: 'boss@alpha.test' }, { csrfPage: '/admin/admins' });
    if (!has(r.body, 'server-admin-row-boss@alpha.test')) throw new Error(`adding boss@alpha.test as server admin failed (status ${r.status})`);
  }
  return root;
}

/** The links into a portal that a mail carries (text part), in order. */
export function portalLinks(body: string, base: string = ENV.portalUrl): string[] {
  const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [...new Set([...body.matchAll(new RegExp(`${esc}/[A-Za-z0-9/_\\-.~%:?=&]+`, 'g'))].map((m) => m[0]))];
}

/** Restart a portal instance and wait until it answers through the edge again. */
export async function restartPortal(container: string, base: string): Promise<void> {
  const { restart } = await import('./docker.js');
  await restart(container, 30);
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      const r = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(5000) });
      if (r.ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`${container} did not come back within 90 s`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** Sign in as root on an instance that just started: its registration with the sign-in stand-in may still be retrying. */
export async function signInWhenReady(email: string, base: string): Promise<Session> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      return await signInAs(email, newSession(base));
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** File names of the messages in a mailbox now (to tell new mail from old). */
export async function mailKeys(address: string): Promise<Set<string>> {
  const { readMailbox } = await import('./probes.js');
  return new Set((await readMailbox(address)).map((m) => m.file));
}

/**
 * The messages that arrived since `known` and match; waits until `count` of them are there
 * (or the timeout passes, then returns what came).
 */
export async function newMails(
  address: string,
  known: Set<string>,
  match: (m: { subject: string; body: string; headers: string }) => boolean = () => true,
  opts: { count?: number; timeoutMs?: number } = {},
): Promise<Array<{ subject: string; body: string; headers: string; file: string }>> {
  const { flushQueue, readMailbox } = await import('./probes.js');
  const want = opts.count ?? 1;
  const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
  let flushed = Date.now();
  for (;;) {
    const got = (await readMailbox(address)).filter((m) => !known.has(m.file) && match(m));
    if (got.length >= want || Date.now() > deadline) return got;
    if (Date.now() - flushed > 10_000) {
      await flushQueue(); // a deferred hand-over (see flushQueue) is delivered now, not in minutes
      flushed = Date.now();
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}
