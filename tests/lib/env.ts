/** Where things are inside the mailadmin-test network. Every value can be overridden. */
const e = process.env;

export const ENV = {
  mailserverContainer: e.MAILSERVER_CONTAINER ?? 'mailadmin-test-mailserver-1',
  mailserverHost: e.MAILSERVER_HOST ?? 'mailserver',
  /** The name in the mailserver's certificate. */
  mailserverTlsName: e.MAILSERVER_TLS_NAME ?? 'mx1.example.test',
  /** The throw-away root CA: the only certificate the clients in the stack trust. */
  caFile: e.TEST_CA_FILE ?? '/pki/ca.crt',
  /** The CA between root and the mail certificate (in fullchain.pem, like Let's Encrypt's). */
  intermediateCaFile: e.TEST_INTERMEDIATE_CA_FILE ?? '/pki/intermediate.crt',
  /** The mailserver's leaf certificate, as the runner sees it. */
  mailCertFile: e.TEST_MAIL_CERT_FILE ?? '/pki/mailserver.crt',
  /** Inside the mailserver: certbot's live directory (symlinks into archive/). */
  mailCertLiveDir: e.MAIL_CERT_LIVE_DIR ?? '/etc/letsencrypt/live/mx1.example.test',
  /** Inside the mailserver, test only: `self-signed/` and `expired/`, each privkey.pem + fullchain.pem. */
  mailCertVariantsDir: e.MAIL_CERT_VARIANTS_DIR ?? '/etc/letsencrypt/mailadmin-test',
  workerUrl: e.WORKER_URL ?? 'http://worker:8081',
  workerReadOnlyUrl: e.WORKER_RO_URL ?? 'http://worker-ro:8081',
  workerBreakerUrl: e.WORKER_BREAKER_URL ?? 'http://worker-breaker:8081',
  workerToken: e.WORKER_TOKEN ?? '',
  workerContainer: e.WORKER_CONTAINER ?? 'mailadmin-test-worker-1',
  workerReadOnlyContainer: e.WORKER_RO_CONTAINER ?? 'mailadmin-test-worker-ro-1',
  workerBreakerContainer: e.WORKER_BREAKER_CONTAINER ?? 'mailadmin-test-worker-breaker-1',
  portalUrl: e.PORTAL_URL ?? 'https://mailadmin.test',
  /** profile `minimal`: the portal with its required variables only. */
  portalMinUrl: e.PORTAL_MIN_URL ?? 'https://min.mailadmin.test',
  portalMinContainer: e.PORTAL_MIN_CONTAINER ?? 'mailadmin-test-portal-min-1',
  /** A domain's autoconfig name, routed by the edge to the main portal. */
  autoconfigHost: e.AUTOCONFIG_HOST ?? 'autoconfig.alpha.test',
  signinControlUrl: e.SIGNIN_CONTROL_URL ?? 'http://signin:8080',
  signinPublicUrl: e.SIGNIN_PUBLIC_URL ?? 'https://signin.test',
  dnsControlUrl: e.DNS_CONTROL_URL ?? 'http://dns:8053',
  dnsServer: e.DNS_SERVER ?? '10.231.77.53',
  badclientUrl: e.BADCLIENT_URL ?? 'http://badclient:8080',
  badclientIp: e.BADCLIENT_IP ?? '10.231.77.66',
  runnerIp: e.RUNNER_IP ?? '10.231.77.10',
  edgeIp: e.EDGE_IP ?? '10.231.77.4',
  echoHost: e.ECHO_HOST ?? 'echo.mailadmin.test',
  resultsDir: e.RESULTS_DIR ?? '/results',

  /* v0.3, profile `v03`: the portals of the sign-in modes (tests/README.md). */
  /** ADMIN_SIGNIN=oidc against the sign-in stand-in, with its fixed (never registered) client. */
  portalOidcUrl: e.PORTAL_OIDC_URL ?? 'https://oidc.mailadmin.test',
  portalOidcContainer: e.PORTAL_OIDC_CONTAINER ?? 'mailadmin-test-portal-oidc-1',
  portalOidcIp: e.PORTAL_OIDC_IP ?? '10.231.77.29',
  /** The same against a second fixed client, with OIDC_EMAIL_VERIFIED=ignore. */
  portalOidcIgnoreUrl: e.PORTAL_OIDC_IGNORE_URL ?? 'https://oidc-ignore.mailadmin.test',
  portalOidcIgnoreContainer: e.PORTAL_OIDC_IGNORE_CONTAINER ?? 'mailadmin-test-portal-oidc-ignore-1',
  portalOidcIgnoreIp: e.PORTAL_OIDC_IGNORE_IP ?? '10.231.77.33',
  oidcFixedIgnoreClientId: e.OIDC_FIXED_IGNORE_CLIENT_ID ?? 'mailadmin-oidc-ignore',
  /** ADMIN_SIGNIN=oidc against Dex. */
  portalDexUrl: e.PORTAL_DEX_URL ?? 'https://dex.mailadmin.test',
  portalDexContainer: e.PORTAL_DEX_CONTAINER ?? 'mailadmin-test-portal-dex-1',
  portalDexIp: e.PORTAL_DEX_IP ?? '10.231.77.30',
  /** ADMIN_SIGNIN=off, ADMIN_MAILBOX_SIGNIN=on; root@ops.test the bootstrap admin; default limits. */
  portalPwUrl: e.PORTAL_PW_URL ?? 'https://pw.mailadmin.test',
  portalPwContainer: e.PORTAL_PW_CONTAINER ?? 'mailadmin-test-portal-pw-1',
  portalPwIp: e.PORTAL_PW_IP ?? '10.231.77.31',
  /** ADMIN_SIGNIN=stack and ADMIN_MAILBOX_SIGNIN=on (app mailadmin-both); password limits raised. */
  portalBothUrl: e.PORTAL_BOTH_URL ?? 'https://both.mailadmin.test',
  portalBothContainer: e.PORTAL_BOTH_CONTAINER ?? 'mailadmin-test-portal-both-1',
  portalBothIp: e.PORTAL_BOTH_IP ?? '10.231.77.32',
  /** The stand-in's fixed client (FIXED_CLIENTS in compose.yaml), used by portal-oidc. */
  oidcFixedClientId: e.OIDC_FIXED_CLIENT_ID ?? 'mailadmin-oidc-fixed',
  oidcFixedClientSecret: e.OIDC_FIXED_CLIENT_SECRET ?? '',
  /** The app whose key portal-oidc carries as bait (it must never register). */
  oidcBaitAppId: e.OIDC_BAIT_APP_ID ?? 'mailadmin-oidc',
  /** Dex: issuer as browser and portal see it (through the edge), its static client. */
  dexIssuer: e.DEX_ISSUER ?? 'https://dex.test/dex',
  dexContainer: e.DEX_CONTAINER ?? 'mailadmin-test-dex-1',
  dexClientId: e.DEX_CLIENT_ID ?? 'mailadmin-dex',
  dexClientSecret: e.DEX_CLIENT_SECRET ?? '',
  dexRedirectUri: e.DEX_REDIRECT_URI ?? 'https://dex.mailadmin.test/admin/callback',
} as const;
