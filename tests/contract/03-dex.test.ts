/**
 * The real OIDC provider of the test stack: Dex (ghcr.io/dexidp/dex v2.46.1, pinned by
 * digest), behind the edge at https://dex.test/dex. It is what portal-dex (profile v03, mode
 * `oidc`) signs in against. These tests need no portal: they show that Dex starts with the
 * seed's configuration, that its discovery has what mode `oidc` asks of a provider and no
 * end-session endpoint, and that the vendored client (the one the portal uses) completes a
 * sign-in against it with the secret in the body of the token request.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryTransactionStore, OidcClient, OidcError } from '@saas-stack/oidc';
import { ENV } from '../lib/env.js';
import { HttpClient, type Res } from '../lib/http.js';
import { DEX_USERS, dexLogin, dexLoginAction, dexPasswordOf } from '../lib/dex.js';

const WELL_KNOWN = `${ENV.dexIssuer}/.well-known/openid-configuration`;

function client(): OidcClient {
  return new OidcClient({
    issuer: ENV.dexIssuer,
    clientId: ENV.dexClientId,
    clientSecret: ENV.dexClientSecret,
    redirectUri: ENV.dexRedirectUri,
    scope: 'openid email profile',
  });
}

/** Dex answers once its listener is up; it starts with the stand-ins, so allow a little time. */
async function discovery(): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const r = await fetch(WELL_KNOWN, { signal: AbortSignal.timeout(5000) });
      if (r.ok) return (await r.json()) as Record<string, unknown>;
      if (Date.now() > deadline) throw new Error(`discovery answered ${r.status}`);
    } catch (err) {
      if (Date.now() > deadline) throw err;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

describe('dex (the real OIDC provider of the stack)', () => {
  test('the client secret reached the runner (compose x-dex-secret)', () => {
    assert.ok(ENV.dexClientSecret.length >= 32, 'DEX_CLIENT_SECRET missing in the runner environment');
  });

  test('discovery: the issuer, code flow with S256, the secret in the body, RS256, and no end-session endpoint', async () => {
    const doc = await discovery();
    assert.equal(doc.issuer, ENV.dexIssuer);
    for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
      assert.equal(typeof doc[k], 'string', `${k} missing`);
      assert.ok(String(doc[k]).startsWith(ENV.dexIssuer), `${k} is not under the issuer: ${String(doc[k])}`);
    }
    assert.ok((doc.code_challenge_methods_supported as string[] | undefined)?.includes('S256'), 'no S256');
    assert.ok((doc.response_types_supported as string[] | undefined)?.includes('code'), 'no code flow');
    assert.ok((doc.token_endpoint_auth_methods_supported as string[] | undefined)?.includes('client_secret_post'), 'no client_secret_post');
    assert.ok((doc.id_token_signing_alg_values_supported as string[] | undefined)?.includes('RS256'), 'no RS256');
    for (const s of ['openid', 'email', 'profile']) assert.ok((doc.scopes_supported as string[] | undefined)?.includes(s), `scope ${s} not supported`);
    // The point of choosing Dex: sign-out in mode oidc without an end-session endpoint.
    assert.equal(doc.end_session_endpoint, undefined, `Dex now names an end-session endpoint: ${String(doc.end_session_endpoint)}`);
  });

  test('the vendored OidcClient signs a static user in through Dex (PKCE, state, nonce, secret in the body)', async () => {
    const user = DEX_USERS[0]!;
    const oidc = client();
    const store = new MemoryTransactionStore();
    const req = await oidc.createAuthorizationRequest(store);
    assert.ok(req.url.startsWith(`${ENV.dexIssuer}/auth?`), req.url);
    const browser = new HttpClient(ENV.dexIssuer);
    const back = await dexLogin(browser, req.url, user.email, user.password, ENV.dexRedirectUri);
    assert.equal(`${back.origin}${back.pathname}`, ENV.dexRedirectUri);
    assert.ok(back.searchParams.get('code'), 'no code');
    const result = await oidc.handleCallback(store, back.searchParams);
    assert.equal(result.claims.iss, ENV.dexIssuer);
    assert.equal(result.claims.email, user.email);
    // Dex's password database confirms its addresses.
    assert.equal(result.claims.email_verified, true);
    assert.ok([result.claims.aud].flat().includes(ENV.dexClientId));
    // The same code cannot be redeemed twice.
    await assert.rejects(oidc.handleCallback(store, back.searchParams));
  });

  test('a wrong password leaves Dex on its form; no code is issued', async () => {
    const oidc = client();
    const req = await oidc.createAuthorizationRequest(new MemoryTransactionStore());
    const browser = new HttpClient(ENV.dexIssuer);
    await assert.rejects(
      dexLogin(browser, req.url, DEX_USERS[0]!.email, `${dexPasswordOf(DEX_USERS[0]!.email)}-wrong`, ENV.dexRedirectUri),
      (e: unknown) => {
        const page = (e as { page?: Res }).page;
        assert.ok(page, String(e));
        assert.ok(dexLoginAction(page) !== null, `not on the form again (status ${page.status}, ${page.url})`);
        return true;
      },
    );
  });

  test('a wrong client secret is refused at the token endpoint', async () => {
    const user = DEX_USERS[0]!;
    const wrong = new OidcClient({ issuer: ENV.dexIssuer, clientId: ENV.dexClientId, clientSecret: 'test-only-wrong-secret-0000000000000000', redirectUri: ENV.dexRedirectUri });
    const store = new MemoryTransactionStore();
    const req = await wrong.createAuthorizationRequest(store);
    const back = await dexLogin(new HttpClient(ENV.dexIssuer), req.url, user.email, user.password, ENV.dexRedirectUri);
    await assert.rejects(wrong.handleCallback(store, back.searchParams), (e: unknown) => e instanceof OidcError && e.code === 'token_request_failed');
  });

  test("the vendored client's logout guess (a Keycloak path) does not exist at Dex", async () => {
    // Why the portal must not use logoutUrl() in mode oidc without end_session_endpoint.
    const guess = await client().logoutUrl({ postLogoutRedirectUri: 'https://dex.mailadmin.test/' });
    assert.ok(guess.startsWith(`${ENV.dexIssuer}/protocol/openid-connect/logout?`), guess);
    const r = await new HttpClient(ENV.dexIssuer).raw('GET', guess);
    assert.equal(r.status, 404, `the guessed logout URL answered ${r.status}`);
  });
});
