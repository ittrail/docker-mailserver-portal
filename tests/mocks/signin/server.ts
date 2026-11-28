/**
 * Stand-in for the sign-in stack of mode `stack` (Keycloak realm + platform API + gateway),
 * speaking what `@saas-stack/oidc` expects (vendor/saas-stack-oidc/README.md).
 *
 * Listeners:
 *   https :443  the PUBLIC origin (PUBLIC_ORIGIN, what the browser sees), cert from the test CA
 *   http  :8080 the INTERNAL origin (what containers reach: http://signin:8080), plus /_control
 *
 * Like Keycloak, discovery answers with front-channel URLs (authorization, logout) on the
 * public origin and back-channel URLs (token, JWKS) on the origin it was asked over.
 *
 * Realm:     /realms/<REALM>/.well-known/openid-configuration, …/protocol/openid-connect/{auth,token,certs,logout}
 * Platform:  POST /api/v1/apps (Bearer APP_KEY; app_id must be APP_ID)
 * Gateway:   POST /api/v1/<APP_ID>/protocol/openid-connect/token
 * More apps: EXTRA_APPS="appId|key|expectedRedirectUri,…" (a second portal instance in the
 *            tests registers as its own app; each app has its own client `<appId>-app`)
 * Fixed:     FIXED_CLIENTS="clientId|secret|redirectUri|postLogoutRedirectUri,…": clients
 *            that exist from the start, as an operator enters them at any OIDC provider. They
 *            are never registered (no app, no key): a portal in mode `oidc` uses them as they are.
 *            `/_control/reset` keeps them.
 * Counter:   every call of POST /api/v1/apps is counted by app id and by the caller's IP, from
 *            the start of the process; `/_control/reset` does not clear it (a test of
 *            mode `oidc` fails when its portal registered, even if a reset came in between).
 * Control:   GET /_control/state · POST /_control/mode {mode: up|down|hang|error}
 *            POST /_control/people {email, emailVerified? (false: unconfirmed; null: no
 *            `email_verified` claim at all, as Entra ID sends it), sub?, name?} · POST /_control/reset
 *
 * The login page lists the test people; one click signs in. A cookie on the public origin
 * plays Keycloak's SSO session (cleared by the logout endpoint).
 */
import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const PUBLIC_ORIGIN = (process.env.PUBLIC_ORIGIN ?? 'https://signin.test').replace(/\/$/, '');
const REALM = process.env.REALM ?? 'saas-stack';
const APP_ID = process.env.APP_ID ?? 'mailadmin';
const APP_KEY = process.env.APP_KEY ?? '';
const EXPECTED_REDIRECT_URI = process.env.EXPECTED_REDIRECT_URI ?? '';
const CLIENT_ID = `${APP_ID}-app`;
interface App { appId: string; key: string; expectedRedirect: string; clientId: string }
const APPS: App[] = [
  { appId: APP_ID, key: APP_KEY, expectedRedirect: EXPECTED_REDIRECT_URI, clientId: CLIENT_ID },
  ...(process.env.EXTRA_APPS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [appId = '', key = '', expectedRedirect = ''] = s.split('|');
      return { appId, key, expectedRedirect, clientId: `${appId}-app` };
    }),
];
/** Pre-registered clients (FIXED_CLIENTS); no app, no key, never registered. */
const FIXED: Client[] = (process.env.FIXED_CLIENTS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => {
    const [clientId = '', secret = '', redirectUri = '', postLogout = ''] = s.split('|');
    return { clientId, secret, redirectUris: [redirectUri], postLogoutRedirectUris: postLogout ? [postLogout] : [], webOrigins: [], fixed: true };
  });
const ISSUER = `${PUBLIC_ORIGIN}/realms/${REALM}`;
const RP = `/realms/${REALM}`;
const OIDC = `${RP}/protocol/openid-connect`;
const SSO_COOKIE = 'SIGNIN_TEST_SSO';

/* ---------------------------------------------------------------- state */

/** emailVerified null: the ID token carries no `email_verified` claim at all. */
interface Person { sub: string; email: string; emailVerified: boolean | null; name: string }
interface Client { clientId: string; secret: string; redirectUris: string[]; postLogoutRedirectUris: string[]; webOrigins: string[]; initiateLoginUri?: string; fixed?: boolean }
interface Tx { id: string; clientId: string; redirectUri: string; state: string; nonce: string; codeChallenge: string; scope: string; createdAt: number }
interface Code { code: string; clientId: string; redirectUri: string; nonce: string; codeChallenge: string; person: Person; sid: string; scope: string; createdAt: number; used: boolean }

const DEFAULT_PEOPLE: Array<[string, boolean, string]> = [
  ['root@ops.test', true, 'Root Operator'],
  ['anna@alpha.test', true, 'Anna Alpha'],
  ['ben@gamma.test', true, 'Ben Gamma'],
  ['nobody@ext.test', true, 'Nobody External'],
  ['unverified@ext.test', false, 'Unverified External'],
];

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = `test-${randomBytes(6).toString('hex')}`;
const JWK = { ...publicKey.export({ format: 'jwk' }), kty: 'RSA', kid: KID, use: 'sig', alg: 'RS256' };
const SECRET = `test-secret-${randomBytes(16).toString('hex')}`;

let mode: 'up' | 'down' | 'hang' | 'error' = 'up';
let people = new Map<string, Person>();
/** Registered clients by client id (one per app). */
const clients = new Map<string, Client>();
let registrations: Array<{ at: string; status: number; appId: unknown; payload: unknown; ip: string }> = [];
/** Every POST /api/v1/apps since the process started, whatever its outcome; never reset. */
const registrationCount = { total: 0, byApp: {} as Record<string, number>, byIp: {} as Record<string, number> };
let events: Array<{ at: string; kind: string; detail: Record<string, unknown> }> = [];
const txs = new Map<string, Tx>();
const codes = new Map<string, Code>();
const refreshTokens = new Map<string, { person: Person; sid: string; clientId: string }>();
const sso = new Map<string, Person>();

function reset(): void {
  people = new Map(DEFAULT_PEOPLE.map(([email, emailVerified, name]) => [email, { sub: subFor(email), email, emailVerified, name }]));
  clients.clear();
  for (const c of FIXED) clients.set(c.clientId, { ...c });
  registrations = [];
  events = [];
  txs.clear();
  codes.clear();
  refreshTokens.clear();
  sso.clear();
  mode = 'up';
}

function subFor(email: string): string {
  const h = createHash('sha256').update(email).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function event(kind: string, detail: Record<string, unknown>): void {
  events.push({ at: new Date().toISOString(), kind, detail });
  if (events.length > 500) events.shift();
}

/* ---------------------------------------------------------------- helpers */

const b64u = (b: Buffer | string): string => Buffer.from(b).toString('base64url');

function signJwt(claims: Record<string, unknown>): string {
  const h = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID }));
  const p = b64u(JSON.stringify(claims));
  const s = createSign('RSA-SHA256');
  s.update(`${h}.${p}`);
  s.end();
  return `${h}.${p}.${s.sign(privateKey).toString('base64url')}`;
}

function decodeJwt(token: string): Record<string, unknown> | null {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function send(res: http.ServerResponse, status: number, body: string, type = 'application/json', extra: http.OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store', ...extra });
  res.end(body);
}
const json = (res: http.ServerResponse, status: number, body: unknown, extra: http.OutgoingHttpHeaders = {}) =>
  send(res, status, JSON.stringify(body), 'application/json', extra);
const page = (res: http.ServerResponse, status: number, title: string, inner: string, extra: http.OutgoingHttpHeaders = {}) =>
  send(res, status, `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title></head><body>${inner}</body></html>`, 'text/html; charset=utf-8', extra);
const redirect = (res: http.ServerResponse, location: string, extra: http.OutgoingHttpHeaders = {}) => {
  res.writeHead(302, { location, 'cache-control': 'no-store', ...extra });
  res.end();
};

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function cookies(req: http.IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function withParams(uri: string, params: Record<string, string>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

/* ---------------------------------------------------------------- realm */

function discovery(req: http.IncomingMessage, secure: boolean, res: http.ServerResponse): void {
  const backOrigin = `${secure ? 'https' : 'http'}://${req.headers.host ?? 'signin:8080'}`;
  json(res, 200, {
    issuer: ISSUER,
    authorization_endpoint: `${PUBLIC_ORIGIN}${OIDC}/auth`,
    end_session_endpoint: `${PUBLIC_ORIGIN}${OIDC}/logout`,
    token_endpoint: `${backOrigin}${OIDC}/token`,
    jwks_uri: `${backOrigin}${OIDC}/certs`,
    userinfo_endpoint: `${backOrigin}${OIDC}/userinfo`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    code_challenge_methods_supported: ['plain', 'S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    scopes_supported: ['openid', 'profile', 'email'],
  });
}

function authorize(req: http.IncomingMessage, url: URL, res: http.ServerResponse): void {
  const q = url.searchParams;
  const clientId = q.get('client_id') ?? '';
  const redirectUri = q.get('redirect_uri') ?? '';
  const client = clients.get(clientId);
  if (!client) {
    event('authorize_refused', { reason: 'client_not_found', clientId });
    return page(res, 400, 'Error', '<p data-testid="signin-error">Client not found.</p>');
  }
  if (!client.redirectUris.includes(redirectUri)) {
    event('authorize_refused', { reason: 'redirect_uri', redirectUri });
    return page(res, 400, 'Error', '<p data-testid="signin-error">Invalid parameter: redirect_uri</p>');
  }
  const state = q.get('state') ?? '';
  const fail = (error: string, description: string) => {
    event('authorize_refused', { reason: error, description });
    redirect(res, withParams(redirectUri, { error, error_description: description, ...(state ? { state } : {}) }));
  };
  if (q.get('response_type') !== 'code') return fail('unsupported_response_type', 'Unsupported response type');
  const scope = q.get('scope') ?? '';
  if (!scope.split(' ').includes('openid')) return fail('invalid_scope', 'openid scope is required');
  if (!state) return fail('invalid_request', 'Missing parameter: state');
  const nonce = q.get('nonce') ?? '';
  if (!nonce) return fail('invalid_request', 'Missing parameter: nonce');
  if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) {
    return fail('invalid_request', 'Missing parameter: code_challenge_method (S256 required)');
  }
  const tx: Tx = { id: randomUUID(), clientId, redirectUri, state, nonce, codeChallenge: q.get('code_challenge') ?? '', scope, createdAt: Date.now() };
  txs.set(tx.id, tx);

  const ssoPerson = sso.get(cookies(req)[SSO_COOKIE] ?? '');
  if (ssoPerson && q.get('prompt') !== 'login') return issueCode(res, tx, ssoPerson, cookies(req)[SSO_COOKIE] ?? '');

  const list = [...people.values()]
    .map(
      (p) =>
        `<li><a data-testid="signin-pick" data-email="${esc(p.email)}" href="${OIDC}/auth/pick?tx=${tx.id}&amp;who=${encodeURIComponent(p.email)}">${esc(p.email)}</a>${p.emailVerified === true ? '' : p.emailVerified === false ? ' (e-mail not verified)' : ' (no email_verified claim)'}</li>`,
    )
    .join('');
  page(
    res,
    200,
    'Sign in — test stand-in',
    `<h1>Sign in (saas-stack test stand-in)</h1><ul data-testid="signin-people">${list}</ul>` +
      `<p><a data-testid="signin-cancel" href="${OIDC}/auth/cancel?tx=${tx.id}">Cancel</a></p>`,
  );
}

function issueCode(res: http.ServerResponse, tx: Tx, person: Person, ssoId: string): void {
  txs.delete(tx.id);
  const code = b64u(randomBytes(24));
  const sid = randomUUID();
  codes.set(code, { code, clientId: tx.clientId, redirectUri: tx.redirectUri, nonce: tx.nonce, codeChallenge: tx.codeChallenge, person, sid, scope: tx.scope, createdAt: Date.now(), used: false });
  const id = ssoId || randomUUID();
  sso.set(id, person);
  event('code_issued', { email: person.email, clientId: tx.clientId, scope: tx.scope });
  redirect(res, withParams(tx.redirectUri, { state: tx.state, session_state: sid, iss: ISSUER, code }), {
    'set-cookie': `${SSO_COOKIE}=${id}; Path=/; Secure; HttpOnly; SameSite=Lax`,
  });
}

function pick(req: http.IncomingMessage, url: URL, res: http.ServerResponse): void {
  const tx = txs.get(url.searchParams.get('tx') ?? '');
  const person = people.get((url.searchParams.get('who') ?? '').toLowerCase());
  if (!tx || Date.now() - tx.createdAt > 10 * 60_000) return page(res, 400, 'Error', '<p data-testid="signin-error">Your login attempt timed out.</p>');
  if (!person) return page(res, 400, 'Error', '<p data-testid="signin-error">Unknown person.</p>');
  issueCode(res, tx, person, cookies(req)[SSO_COOKIE] ?? '');
}

function cancel(url: URL, res: http.ServerResponse): void {
  const tx = txs.get(url.searchParams.get('tx') ?? '');
  if (!tx) return page(res, 400, 'Error', '<p data-testid="signin-error">Your login attempt timed out.</p>');
  txs.delete(tx.id);
  redirect(res, withParams(tx.redirectUri, { error: 'access_denied', error_description: 'User cancelled', state: tx.state }));
}

function tokensFor(person: Person, clientId: string, nonce: string | null, sid: string, scope: string): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  const [given = '', ...rest] = person.name.split(' ');
  const common = { iss: ISSUER, sub: person.sub, iat: now, exp: now + 300, sid, azp: clientId };
  const idClaims: Record<string, unknown> = {
    ...common,
    aud: clientId,
    auth_time: now,
    typ: 'ID',
    email: person.email,
    ...(person.emailVerified === null ? {} : { email_verified: person.emailVerified }),
    name: person.name,
    given_name: given,
    family_name: rest.join(' '),
    preferred_username: person.email,
  };
  if (nonce) idClaims.nonce = nonce;
  const refresh = b64u(randomBytes(32));
  refreshTokens.set(refresh, { person, sid, clientId });
  return {
    access_token: signJwt({ ...common, aud: 'account', typ: 'Bearer', scope, email: person.email }),
    expires_in: 300,
    refresh_expires_in: 1800,
    refresh_token: refresh,
    token_type: 'Bearer',
    id_token: signJwt(idClaims),
    'not-before-policy': 0,
    session_state: sid,
    scope,
  };
}

function token(req: http.IncomingMessage, body: string, res: http.ServerResponse, via: 'realm' | 'gateway'): void {
  const f = new URLSearchParams(body);
  let clientId = f.get('client_id') ?? '';
  let secret = f.get('client_secret') ?? '';
  const basic = /^Basic (.+)$/i.exec(req.headers.authorization ?? '');
  if (basic?.[1]) {
    const [id, sec] = Buffer.from(basic[1], 'base64').toString().split(':');
    clientId = decodeURIComponent(id ?? '');
    secret = decodeURIComponent(sec ?? '');
  }
  const bad = (status: number, error: string, description: string) => {
    event('token_refused', { via, error, description });
    json(res, status, { error, error_description: description });
  };
  const client = clients.get(clientId);
  if (!client) return bad(401, 'invalid_client', 'Invalid client or Invalid client credentials');
  if (secret !== client.secret) return bad(401, 'unauthorized_client', 'Invalid client or Invalid client credentials');

  const grant = f.get('grant_type');
  if (grant === 'authorization_code') {
    const c = codes.get(f.get('code') ?? '');
    if (!c || c.used || Date.now() - c.createdAt > 60_000) return bad(400, 'invalid_grant', 'Code not valid');
    c.used = true;
    if (c.clientId !== clientId) return bad(400, 'invalid_grant', 'Code was issued to another client');
    if ((f.get('redirect_uri') ?? '') !== c.redirectUri) return bad(400, 'invalid_grant', 'Incorrect redirect_uri');
    const verifier = f.get('code_verifier') ?? '';
    if (!verifier || b64u(createHash('sha256').update(verifier, 'ascii').digest()) !== c.codeChallenge) {
      return bad(400, 'invalid_grant', 'PKCE verification failed: Code mismatch');
    }
    event('token_issued', { via, email: c.person.email, grant });
    return json(res, 200, tokensFor(c.person, clientId, c.nonce, c.sid, c.scope));
  }
  if (grant === 'refresh_token') {
    const rt = refreshTokens.get(f.get('refresh_token') ?? '');
    if (!rt || rt.clientId !== clientId) return bad(400, 'invalid_grant', 'Invalid refresh token');
    refreshTokens.delete(f.get('refresh_token') ?? '');
    event('token_issued', { via, email: rt.person.email, grant });
    return json(res, 200, tokensFor(rt.person, clientId, null, rt.sid, 'openid profile email'));
  }
  return bad(400, 'unsupported_grant_type', 'Unsupported grant_type');
}

function logout(req: http.IncomingMessage, url: URL, res: http.ServerResponse): void {
  const q = url.searchParams;
  const hint = q.get('id_token_hint');
  const clientId = q.get('client_id');
  const target = q.get('post_logout_redirect_uri');
  const claims = hint ? decodeJwt(hint) : null;
  if (hint && (!claims || claims.iss !== ISSUER)) return page(res, 400, 'Error', '<p data-testid="signin-error">Invalid id_token_hint</p>');
  if (hint && clientId && claims?.aud !== clientId) return page(res, 400, 'Error', '<p data-testid="signin-error">Parameter client_id different than the client of the id_token_hint</p>');
  if (target) {
    if (!hint && !clientId) return page(res, 400, 'Error', '<p data-testid="signin-error">Missing parameters: id_token_hint</p>');
    const client = clients.get(clientId ?? (typeof claims?.aud === 'string' ? claims.aud : ''));
    const allowed = client ? (client.postLogoutRedirectUris.length ? client.postLogoutRedirectUris : client.redirectUris) : [];
    if (!allowed.includes(target)) {
      event('logout_refused', { target });
      return page(res, 400, 'Error', '<p data-testid="signin-error">Invalid redirect uri</p>');
    }
  }
  const id = cookies(req)[SSO_COOKIE];
  if (id) sso.delete(id);
  event('logout', { withHint: !!hint, clientId, target });
  const clear = { 'set-cookie': `${SSO_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0` };
  if (target) return redirect(res, q.get('state') ? withParams(target, { state: q.get('state') ?? '' }) : target, clear);
  page(res, 200, 'Logged out', '<p data-testid="signin-logged-out">You are logged out.</p>', clear);
}

/* ---------------------------------------------------------------- platform API */

const KNOWN_KEYS = new Set(['app_id', 'display_name', 'domain', 'auth', 'theme', 'billing', 'mcp', 'licensing', 'email', 'gdpr', 'legal', 'consents']);

function registerApp(req: http.IncomingMessage, body: string, res: http.ServerResponse): void {
  const ip = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  const record = (status: number, appId: unknown, payload: unknown) => {
    registrations.push({ at: new Date().toISOString(), status, appId, payload, ip });
    const app = typeof appId === 'string' ? appId : '(none)';
    registrationCount.total += 1;
    registrationCount.byApp[app] = (registrationCount.byApp[app] ?? 0) + 1;
    registrationCount.byIp[ip] = (registrationCount.byIp[ip] ?? 0) + 1;
  };
  const key = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
  let payload: Record<string, any>;
  try {
    payload = JSON.parse(body) as Record<string, any>;
  } catch {
    record(400, null, null);
    return json(res, 400, { error: 'VALIDATION', message: 'body is not JSON' });
  }
  const app = APPS.find((a) => a.key !== '' && a.key === key);
  if (!app) {
    record(401, payload.app_id, payload);
    return json(res, 401, { error: 'UNAUTHORIZED', message: 'unknown API key' });
  }
  if (payload.app_id !== app.appId) {
    record(403, payload.app_id, payload);
    return json(res, 403, { error: 'APP_KEY_MISMATCH', message: `this key belongs to app ${app.appId}` });
  }
  const unknown = Object.keys(payload).filter((k) => !KNOWN_KEYS.has(k));
  const auth = payload.auth as { redirectUris?: unknown; postLogoutRedirectUris?: unknown; webOrigins?: unknown; initiateLoginUri?: unknown } | undefined;
  const uris = Array.isArray(auth?.redirectUris) ? (auth.redirectUris as unknown[]) : [];
  const problems: string[] = [];
  if (unknown.length) problems.push(`unknown keys: ${unknown.join(', ')}`);
  if (typeof payload.display_name !== 'string' || !payload.display_name.trim()) problems.push('display_name is required');
  if (uris.length === 0) problems.push('auth.redirectUris must not be empty');
  for (const u of uris) if (typeof u !== 'string' || !/^https?:\/\/[^/]/.test(u)) problems.push(`not an absolute URL: ${String(u)}`);
  if (app.expectedRedirect && !uris.includes(app.expectedRedirect)) problems.push(`the redirect URI ${app.expectedRedirect} is not declared`);
  if (problems.length) {
    record(400, payload.app_id, payload);
    return json(res, 400, { error: 'VALIDATION', message: problems.join('; ') });
  }
  const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const client: Client = {
    clientId: app.clientId,
    secret: SECRET,
    redirectUris: uris as string[],
    postLogoutRedirectUris: strList(auth?.postLogoutRedirectUris),
    webOrigins: strList(auth?.webOrigins),
    initiateLoginUri: typeof auth?.initiateLoginUri === 'string' ? auth.initiateLoginUri : undefined,
  };
  clients.set(app.clientId, client);
  record(200, payload.app_id, payload);
  json(res, 200, {
    appId: app.appId,
    displayName: payload.display_name,
    status: 'active',
    auth: {
      tenantId: app.appId,
      displayName: payload.display_name,
      enabled: true,
      client: { clientId: app.clientId, name: `${payload.display_name} Application`, secret: SECRET, redirectUris: client.redirectUris, postLogoutRedirectUris: client.postLogoutRedirectUris, enabled: true },
    },
    createdAt: new Date().toISOString(),
  });
}

/* ---------------------------------------------------------------- dispatch */

function control(req: http.IncomingMessage, url: URL, body: string, res: http.ServerResponse): void {
  const b = body ? (JSON.parse(body) as Record<string, unknown>) : {};
  if (req.method === 'GET' && url.pathname === '/_control/state') {
    return json(res, 200, { mode, issuer: ISSUER, clientId: CLIENT_ID, client: clients.get(CLIENT_ID) ?? null, clients: [...clients.values()], registrations, registrationCount, events, people: [...people.values()] });
  }
  if (req.method === 'POST' && url.pathname === '/_control/mode') {
    const m = b.mode;
    if (m !== 'up' && m !== 'down' && m !== 'hang' && m !== 'error') return json(res, 400, { error: 'mode' });
    mode = m;
    return json(res, 200, { mode });
  }
  if (req.method === 'POST' && url.pathname === '/_control/people') {
    const email = String(b.email ?? '').toLowerCase();
    if (!email.includes('@')) return json(res, 400, { error: 'email' });
    const emailVerified = b.emailVerified === null ? null : b.emailVerified !== false;
    people.set(email, { sub: typeof b.sub === 'string' ? b.sub : subFor(email), email, emailVerified, name: typeof b.name === 'string' ? b.name : email });
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/_control/reset') {
    const keep = [...clients.entries()];
    reset();
    if (b.keepClient !== false) for (const [id, c] of keep) if (!c.fixed) clients.set(id, c);
    return json(res, 200, { ok: true });
  }
  json(res, 404, { error: 'not found' });
}

function handler(secure: boolean) {
  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', secure ? PUBLIC_ORIGIN : 'http://signin:8080');
    const isControl = !secure && url.pathname.startsWith('/_control/');
    if (!isControl && url.pathname !== '/healthz') {
      if (mode === 'down') return req.socket.destroy();
      if (mode === 'hang') return; // never answers
      if (mode === 'error') return json(res, 503, { error: 'service unavailable' });
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      try {
        const p = url.pathname;
        if (p === '/healthz') return json(res, 200, { ok: true });
        if (isControl) return control(req, url, body, res);
        if (req.method === 'GET' && p === `${RP}/.well-known/openid-configuration`) return discovery(req, secure, res);
        if (req.method === 'GET' && p === `${OIDC}/auth`) return authorize(req, url, res);
        if (req.method === 'GET' && p === `${OIDC}/auth/pick`) return pick(req, url, res);
        if (req.method === 'GET' && p === `${OIDC}/auth/cancel`) return cancel(url, res);
        if (req.method === 'POST' && p === `${OIDC}/token`) return token(req, body, res, 'realm');
        if (req.method === 'GET' && p === `${OIDC}/certs`) return json(res, 200, { keys: [JWK] });
        if (req.method === 'GET' && p === `${OIDC}/logout`) return logout(req, url, res);
        if (req.method === 'POST' && p === '/api/v1/apps') return registerApp(req, body, res);
        if (req.method === 'POST' && APPS.some((app) => p === `/api/v1/${app.appId}/protocol/openid-connect/token`)) return token(req, body, res, 'gateway');
        json(res, 404, { error: 'not found' });
      } catch (e) {
        json(res, 500, { error: String(e) });
      }
    });
  };
}

reset();
http.createServer(handler(false)).listen(8080, '0.0.0.0');
if (process.env.TLS_CERT && process.env.TLS_KEY) {
  https.createServer({ cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY) }, handler(true)).listen(443, '0.0.0.0');
}
console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', msg: 'signin stand-in listening', issuer: ISSUER, clientId: CLIENT_ID }));
