import { OidcClient, Registrar, isOidcError, type LoginResult, type TransactionStore } from '@saas-stack/oidc';
import type { Config } from '../config.js';
import type { Logger } from '../log.js';
import { declaration } from './registration.js';

/**
 * Admin sign-in through a sign-in service (OIDC), built on the vendored package, in the
 * mode ADMIN_SIGNIN names:
 * - `stack`: the saas-stack sign-in service. The app registers itself (convergent, never
 *   blocking start-up, retried in the background until it works); the client secret comes
 *   from the registration and lives only in memory. Unchanged since 0.2.0.
 * - `oidc`: any provider, with OIDC_CLIENT_ID and OIDC_CLIENT_SECRET. No registration, no
 *   request to a platform; sign-in is offered at once.
 * - `off`: no service; nothing is offered or contacted.
 */
export interface SignIn {
  /** Sign-in can be offered (mode stack: the registration has succeeded). */
  available(): boolean;
  /** The URL to send the browser to. Throws an OidcError when the service is unreachable. */
  start(store: TransactionStore, returnTo: string): Promise<string>;
  finish(store: TransactionStore, query: Record<string, unknown>): Promise<LoginResult>;
  /**
   * Where the browser goes after the portal session ended: the service's RP-initiated
   * logout, back to the start page afterwards; `/` when there is none (mode oidc without
   * an end_session_endpoint, mode off).
   */
  logoutUrl(): Promise<string>;
  /** Stop the retry loop (tests, shutdown). */
  stop(): void;
}

/** ADMIN_SIGNIN=off: no sign-in service; nothing is ever offered or contacted. */
const NO_SERVICE: SignIn = {
  available: () => false,
  start: () => Promise.reject(new Error('no sign-in service is configured')),
  finish: () => Promise.reject(new Error('no sign-in service is configured')),
  logoutUrl: () => Promise.resolve('/'),
  stop: () => undefined,
};

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export const DEFAULT_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];

export function createSignIn(
  config: Config,
  log: Logger,
  opts: { fetch?: typeof globalThis.fetch; retryDelaysMs?: number[]; registrarTimeoutMs?: number; oidcTimeoutMs?: number } = {},
): SignIn {
  if (config.adminSignin === 'off') return NO_SERVICE;
  if (config.adminSignin === 'oidc') return createProviderSignIn(config, log, opts);
  const delays = opts.retryDelaysMs?.length ? opts.retryDelaysMs : DEFAULT_RETRY_DELAYS_MS;
  let secret: string | undefined;
  let ready = false;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let attempt = 0;

  const registrar = new Registrar({
    platformUrl: config.platformUrl,
    appKey: config.appKey,
    timeoutMs: opts.registrarTimeoutMs ?? 15_000,
    fetch: opts.fetch,
    logger: {
      info: (message) => log.info('saas-stack', { detail: message }),
      error: (message) => log.warn('saas-stack', { detail: message }),
    },
  });

  const client = new OidcClient({
    issuer: config.oidcIssuer,
    discoveryUrl: config.oidcDiscoveryUrl,
    clientId: config.clientId,
    clientSecret: () => secret ?? '',
    redirectUri: `${config.publicUrl}/admin/callback`,
    tokenEndpoint: config.oidcTokenEndpoint,
    timeoutMs: opts.oidcTimeoutMs ?? 10_000,
    fetch: opts.fetch,
  });

  const register = async (): Promise<void> => {
    if (stopped) return;
    attempt += 1;
    try {
      const result = await registrar.register(declaration(config));
      secret = result.clientSecret;
      ready = true;
      log.info('registered with the sign-in stack', {
        attempt,
        clientId: result.clientId ?? null,
        secretReceived: Boolean(result.clientSecret),
        newApiKey: result.apiKey !== undefined,
      });
      if (!result.clientSecret) log.warn('the sign-in stack returned no client secret; the code exchange will likely fail');
    } catch (err) {
      const delay = delays[Math.min(attempt - 1, delays.length - 1)]!;
      log.warn('registration with the sign-in stack failed; admin sign-in is unavailable, retrying', {
        attempt,
        errorCode: isOidcError(err) ? err.code : 'unknown',
        status: isOidcError(err) ? (err.status ?? null) : null,
        error: (err as Error).message,
        retryInMs: delay,
      });
      if (!stopped) {
        timer = setTimeout(() => void register(), delay);
        timer.unref();
      }
    }
  };
  void register();

  return {
    available: () => ready,
    start: async (store, returnTo) => (await client.createAuthorizationRequest(store, { returnTo })).url,
    finish: (store, query) => client.handleCallback(store, query),
    logoutUrl: () => client.logoutUrl({ postLogoutRedirectUri: `${config.publicUrl}/` }),
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

/**
 * Mode oidc: a client of its own at any provider. The vendored client's logout falls back to
 * a Keycloak path when the discovery document names no end_session_endpoint; that guess is
 * not made here: without the endpoint only the portal session ends.
 */
function createProviderSignIn(config: Config, log: Logger, opts: { fetch?: typeof globalThis.fetch; oidcTimeoutMs?: number }): SignIn {
  const secret = config.oidcClientSecret ?? '';
  const issuerOrigin = new URL(config.oidcIssuer).origin;
  const client = new OidcClient({
    issuer: config.oidcIssuer,
    // kept as written: the client would cut a trailing slash, and an issuer
    // such as Authentik's or Auth0's ends in one; discovery and `iss` are compared exactly
    exactIssuer: true,
    discoveryUrl: config.oidcDiscoveryUrl,
    clientId: config.clientId,
    clientSecret: () => secret,
    redirectUri: `${config.publicUrl}/admin/callback`,
    tokenEndpoint: config.oidcTokenEndpoint,
    scope: config.oidcScopes,
    timeoutMs: opts.oidcTimeoutMs ?? 10_000,
    fetch: opts.fetch,
  });
  return {
    available: () => true,
    start: async (store, returnTo) => (await client.createAuthorizationRequest(store, { returnTo })).url,
    finish: (store, query) => client.handleCallback(store, query),
    logoutUrl: async () => {
      const meta = await client.metadata();
      if (!meta.end_session_endpoint) return '/';
      // the CSP's form-action names the issuer's origin only: a browser stops the redirect
      // after the sign-out POST to any other
      if (originOf(meta.end_session_endpoint) !== issuerOrigin) {
        log.info("sign-out: the provider's end_session_endpoint is on another origin than the issuer; signed out of the portal only");
        return '/';
      }
      return client.logoutUrl({ postLogoutRedirectUri: `${config.publicUrl}/` });
    },
    stop: () => undefined,
  };
}
