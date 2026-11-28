/**
 * The sign-in stack as the vendored client sees it: discovery, JWKS, token endpoint
 * (RS256 ID tokens bound to the login's nonce) and the platform API's
 * `POST /api/v1/apps`. Served through an injected `fetch`, modelled on
 * vendor/saas-stack-oidc/test/helpers.ts — no network.
 */
import { createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';

export const CLIENT_SECRET = 'dummy-client-secret-for-tests-7f3a91';

function b64u(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

export function signJwt(privateKey: KeyObject, claims: Record<string, unknown>, kid: string): string {
  const h = b64u({ alg: 'RS256', typ: 'JWT', kid });
  const p = b64u(claims);
  const signer = createSign('sha256');
  signer.update(`${h}.${p}`);
  signer.end();
  return `${h}.${p}.${signer.sign(privateKey).toString('base64url')}`;
}

export interface Person {
  email: string;
  /** Default true; null leaves the claim out of the ID token (a provider such as Entra ID). */
  email_verified?: boolean | null;
  sub?: string;
}

export interface FakeStackOptions {
  issuer: string;
  platformUrl: string;
  clientId: string;
  /** The secret the token endpoint wants; default CLIENT_SECRET (what the registration hands out). */
  clientSecret?: string;
  /** Whether the discovery document names an end_session_endpoint; default true. */
  endSession?: boolean;
  /** The end_session_endpoint to name, when not the issuer's own (another origin, say). */
  endSessionEndpoint?: string;
  /** Keep the issuer as given, a trailing slash too (Authentik, Auth0); default: cut one off. */
  exactIssuer?: boolean;
}

export class FakeStack {
  readonly issuer: string;
  readonly platformUrl: string;
  readonly clientId: string;
  readonly fetch: typeof globalThis.fetch;
  registrationFails = false;
  discoveryFails = false;
  registrationCalls = 0;
  /** The `iss` of the next ID tokens, when not the issuer (a provider that writes it otherwise). */
  issOverride: string | null = null;
  registrationBodies: unknown[] = [];
  registrationAuth: string[] = [];
  tokenRequests: URLSearchParams[] = [];
  /** Every access and ID token handed out, to look for them in logs and responses. */
  issuedTokens: string[] = [];
  /** Every URL the portal fetched from the stand-in, in order. */
  requests: string[] = [];
  readonly clientSecret: string;
  private readonly key: { privateKey: KeyObject; jwk: Record<string, unknown> };
  private readonly codes = new Map<string, { claims: Record<string, unknown> }>();

  constructor(opts: FakeStackOptions) {
    this.issuer = opts.exactIssuer ? opts.issuer : opts.issuer.replace(/\/$/, '');
    const base = this.issuer.replace(/\/$/, '');
    this.platformUrl = opts.platformUrl.replace(/\/$/, '');
    this.clientId = opts.clientId;
    this.clientSecret = opts.clientSecret ?? CLIENT_SECRET;
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.key = { privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' } };
    const meta = {
      issuer: this.issuer,
      authorization_endpoint: `${base}/protocol/openid-connect/auth`,
      token_endpoint: `${base}/protocol/openid-connect/token`,
      jwks_uri: `${base}/protocol/openid-connect/certs`,
      ...(opts.endSession === false ? {} : { end_session_endpoint: opts.endSessionEndpoint ?? `${base}/protocol/openid-connect/logout` }),
      code_challenge_methods_supported: ['S256'],
    };
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    this.fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      this.requests.push(url);
      if (url === `${this.platformUrl}/api/v1/apps`) {
        this.registrationCalls += 1;
        this.registrationBodies.push(JSON.parse(String(init?.body ?? '{}')));
        this.registrationAuth.push(String((init?.headers as Record<string, string> | undefined)?.authorization ?? ''));
        if (this.registrationFails) throw new TypeError('fetch failed');
        return json(200, { appId: 'mailadmin', status: 'active', auth: { client: { clientId: this.clientId, secret: CLIENT_SECRET } } });
      }
      if (url.endsWith('/.well-known/openid-configuration')) {
        if (this.discoveryFails) throw new TypeError('fetch failed');
        return json(200, meta);
      }
      if (url === meta.jwks_uri) return json(200, { keys: [this.key.jwk] });
      if (url === meta.token_endpoint) {
        const body = new URLSearchParams(String(init?.body ?? ''));
        this.tokenRequests.push(body);
        const entry = this.codes.get(body.get('code') ?? '');
        this.codes.delete(body.get('code') ?? '');
        if (!entry || body.get('client_secret') !== this.clientSecret) return json(400, { error: 'invalid_grant' });
        const idToken = signJwt(this.key.privateKey, entry.claims, 'k1');
        const accessToken = `at-${randomBytes(16).toString('hex')}`;
        this.issuedTokens.push(idToken, accessToken);
        return json(200, { access_token: accessToken, id_token: idToken, token_type: 'Bearer', expires_in: 300 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof globalThis.fetch;
  }

  /**
   * Play the identity provider for an authorization URL the portal redirected to:
   * the person signs in, and the browser is sent back with this code and state.
   */
  authorize(authorizationUrl: string, person: Person): { code: string; state: string } {
    const url = new URL(authorizationUrl);
    const state = url.searchParams.get('state') ?? '';
    const nonce = url.searchParams.get('nonce') ?? '';
    const code = `code-${randomBytes(12).toString('hex')}`;
    const now = Math.floor(Date.now() / 1000);
    this.codes.set(code, {
      claims: {
        iss: this.issOverride ?? this.issuer,
        aud: this.clientId,
        sub: person.sub ?? `sub-${person.email}`,
        exp: now + 300,
        iat: now,
        nonce,
        email: person.email,
        ...(person.email_verified === null ? {} : { email_verified: person.email_verified ?? true }),
      },
    });
    return { code, state };
  }
}
