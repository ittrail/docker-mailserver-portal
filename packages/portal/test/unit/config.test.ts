import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dnsSuggestion, loadConfig } from '../../src/config.js';

const REQUIRED: Record<string, string> = {
  ADMIN_SIGNIN: 'stack',
  PUBLIC_URL: 'https://mailadmin.test',
  WORKER_TOKEN: 'dummy-worker-token-0123456789abcdef0123',
  OIDC_ISSUER: 'https://signin.test/realms/saas-stack',
  PLATFORM_URL: 'https://platform.signin.test',
  APP_KEY: 'ssk_test_dummy',
  SMTP_USER: 'portal@portal.test',
  SMTP_PASSWORD: 'dummy-smtp-password',
  SMTP_FROM: 'Mail-Verwaltung <portal@portal.test>',
  MAIL_SERVER_NAME: 'mx1.host.test',
  MAIL_SERVER_IP: '203.0.113.24',
};

test('each required variable missing throws an error naming it', () => {
  for (const name of Object.keys(REQUIRED)) {
    const env = { ...REQUIRED };
    delete env[name];
    assert.throws(() => loadConfig(env), (err: Error) => err.message.includes(name), `missing ${name}`);
    assert.throws(() => loadConfig({ ...REQUIRED, [name]: '   ' }), (err: Error) => err.message.includes(name), `blank ${name}`);
  }
});

test('PUBLIC_URL must be an https origin without a path', () => {
  for (const bad of ['http://x.test', 'https://x.test/portal', 'https://x.test/?a=1', 'https://x.test/#x', 'x.test', 'https://user:pw@x.test']) {
    assert.throws(() => loadConfig({ ...REQUIRED, PUBLIC_URL: bad }), /PUBLIC_URL/, bad);
  }
  assert.equal(loadConfig({ ...REQUIRED, PUBLIC_URL: 'https://x.test/' }).publicUrl, 'https://x.test');
  assert.equal(loadConfig({ ...REQUIRED, PUBLIC_URL: 'https://x.test:8443' }).publicUrl, 'https://x.test:8443');
});

test('WORKER_TOKEN shorter than 32 characters is refused', () => {
  assert.throws(() => loadConfig({ ...REQUIRED, WORKER_TOKEN: 'short' }), /WORKER_TOKEN/);
});

test('a number variable that is not a positive integer is refused, naming it', () => {
  assert.throws(() => loadConfig({ ...REQUIRED, RESET_LINK_TTL_SECONDS: 'soon' }), /RESET_LINK_TTL_SECONDS/);
  assert.throws(() => loadConfig({ ...REQUIRED, PORT: '0' }), /PORT/);
  assert.throws(() => loadConfig({ ...REQUIRED, DNS_CHECK_HOUR_UTC: '24' }), /DNS_CHECK_HOUR_UTC/);
});

test('the defaults of every optional setting', () => {
  const c = loadConfig(REQUIRED);
  assert.equal(c.port, 8080);
  assert.equal(c.dataDir, '/data');
  assert.equal(c.serverLabel, 'mx1');
  assert.deepEqual(c.trustedProxies, []);
  assert.equal(c.workerUrl, 'http://mailadmin-worker:8081');
  assert.equal(c.oidcDiscoveryUrl, undefined);
  assert.equal(c.oidcTokenEndpoint, undefined);
  assert.equal(c.appId, 'mailadmin');
  assert.equal(c.clientId, 'mailadmin-app');
  assert.equal(c.bootstrapServerAdmins, '');
  assert.equal(c.smtp.host, 'mailserver');
  assert.equal(c.smtp.port, 587);
  assert.equal(c.smtp.tlsServername, 'mx1.host.test');
  assert.equal(c.smtp.tlsCaFile, undefined);
  assert.equal(c.mailServerName, 'mx1.host.test');
  assert.equal(c.mailServerIp, '203.0.113.24');
  assert.equal(c.dnsSpfSuggestion, 'v=spf1 a:{server} ~all');
  assert.equal(c.dnsDmarcSuggestion, 'v=DMARC1; p=none; pct=100; rua=mailto:postmaster@{domain}; adkim=s; aspf=r');
  assert.deepEqual(c.dnsPublicResolvers, ['1.1.1.1', '9.9.9.9']);
  assert.equal(c.dnsServerOverride, undefined);
  assert.equal(c.dnsCheckHourUtc, 4);
  assert.equal(c.resetLinkTtlSeconds, 1800);
  assert.equal(c.adminLinkTtlSeconds, 86400);
  assert.equal(c.recoveryConfirmTtlSeconds, 86400);
  assert.equal(c.mailboxSessionSeconds, 900);
  assert.equal(c.adminSessionIdleSeconds, 1800);
  assert.equal(c.adminSessionMaxSeconds, 28800);
  assert.equal(c.rlPasswordPerAddress, 5);
  assert.equal(c.rlPasswordPerIp, 20);
  assert.equal(c.rlPasswordWindowSeconds, 900);
  assert.equal(c.rlLinkPerAddress, 3);
  assert.equal(c.rlLinkPerIp, 10);
  assert.equal(c.rlLinkWindowSeconds, 3600);
  assert.equal(c.loginMinResponseMs, 500);
  assert.equal(c.auditRetentionDays, 365);
  assert.equal(c.dkimRetireReminderDays, 7);
  assert.equal(c.logLevel, 'info');
  // since 0.2.0
  assert.equal(c.operatorName, '');
  assert.equal(c.signinName, null);
  assert.equal(c.webmailUrl, null);
  assert.equal(c.timeZone, 'UTC');
  assert.deepEqual(c.clientImap, [{ port: 993, security: 'tls' }, { port: 143, security: 'starttls' }]);
  assert.deepEqual(c.clientPop3, []);
  assert.deepEqual(c.clientSmtp, [{ port: 465, security: 'tls' }, { port: 587, security: 'starttls' }]);
  assert.deepEqual(c.clientSieve, []);
  assert.equal(c.appleProfileSigning, 'auto');
  assert.equal(c.setupPerIp, 30);
  assert.equal(c.setupWindowSeconds, 900);
});

test('MAIL_SERVER_NAME: lower case without a trailing dot; it gives SERVER_LABEL and SMTP_TLS_SERVERNAME unless they are set', () => {
  const c = loadConfig({ ...REQUIRED, MAIL_SERVER_NAME: 'MX2.Example.TEST.' });
  assert.equal(c.mailServerName, 'mx2.example.test');
  assert.equal(c.serverLabel, 'mx2');
  assert.equal(c.smtp.tlsServername, 'mx2.example.test');
  const set = loadConfig({ ...REQUIRED, SERVER_LABEL: 'Haupt', SMTP_TLS_SERVERNAME: 'smtp.host.test' });
  assert.equal(set.serverLabel, 'Haupt');
  assert.equal(set.smtp.tlsServername, 'smtp.host.test');
  for (const bad of ['mail', 'mail server.test', 'https://mx.host.test', '-mx.host.test']) {
    assert.throws(() => loadConfig({ ...REQUIRED, MAIL_SERVER_NAME: bad }), /MAIL_SERVER_NAME/, bad);
  }
});

test('MAIL_SERVER_IP must be an IP address', () => {
  assert.equal(loadConfig({ ...REQUIRED, MAIL_SERVER_IP: '2001:db8::25' }).mailServerIp, '2001:db8::25');
  for (const bad of ['mx1.host.test', '203.0.113.300', '203.0.113.0/24']) {
    assert.throws(() => loadConfig({ ...REQUIRED, MAIL_SERVER_IP: bad }), /MAIL_SERVER_IP/, bad);
  }
});

test('DNS suggestions: {server} becomes MAIL_SERVER_NAME and {domain} the domain', () => {
  const c = loadConfig(REQUIRED);
  assert.equal(dnsSuggestion(c.dnsSpfSuggestion, c, 'alpha.test'), 'v=spf1 a:mx1.host.test ~all');
  const own = loadConfig({ ...REQUIRED, DNS_SPF_SUGGESTION: 'v=spf1 include:_spf.{domain} a:{server} a:{server} ~all' });
  assert.equal(dnsSuggestion(own.dnsSpfSuggestion, own, 'beta.test'), 'v=spf1 include:_spf.beta.test a:mx1.host.test a:mx1.host.test ~all');
  assert.equal(dnsSuggestion(c.dnsDmarcSuggestion, c, 'alpha.test'), 'v=DMARC1; p=none; pct=100; rua=mailto:postmaster@alpha.test; adkim=s; aspf=r');
});

test('CLIENT_*: comma-separated port/tls or port/starttls, first entry recommended; anything else names the variable', () => {
  const c = loadConfig({ ...REQUIRED, CLIENT_IMAP: '993/tls, 143/starttls', CLIENT_POP3: '995/TLS', CLIENT_SMTP: ' 587/starttls ', CLIENT_SIEVE: '4190/starttls' });
  assert.deepEqual(c.clientImap, [{ port: 993, security: 'tls' }, { port: 143, security: 'starttls' }]);
  assert.deepEqual(c.clientPop3, [{ port: 995, security: 'tls' }]);
  assert.deepEqual(c.clientSmtp, [{ port: 587, security: 'starttls' }]);
  assert.deepEqual(c.clientSieve, [{ port: 4190, security: 'starttls' }]);
  for (const name of ['CLIENT_IMAP', 'CLIENT_POP3', 'CLIENT_SMTP', 'CLIENT_SIEVE']) {
    for (const bad of ['993', '0/tls', '993/ssl', '65536/tls', '993/tls,', '993/tls,993/starttls', 'imap/tls', '993 / tls / x']) {
      assert.throws(() => loadConfig({ ...REQUIRED, [name]: bad }), (err: Error) => err.message.includes(name), `${name}=${bad}`);
    }
  }
  // blank counts as unset: the default, so IMAP and SMTP are never empty
  assert.equal(loadConfig({ ...REQUIRED, CLIENT_IMAP: ' ' }).clientImap.length, 2);
  assert.deepEqual(loadConfig({ ...REQUIRED, CLIENT_POP3: '' }).clientPop3, []);
});

test('TIME_ZONE must be a zone the runtime knows', () => {
  assert.equal(loadConfig({ ...REQUIRED, TIME_ZONE: 'Europe/Vienna' }).timeZone, 'Europe/Vienna');
  assert.throws(() => loadConfig({ ...REQUIRED, TIME_ZONE: 'Mars/Olympus' }), /TIME_ZONE/);
  assert.throws(() => loadConfig({ ...REQUIRED, TIME_ZONE: 'Vienna' }), /TIME_ZONE/);
});

test('OPERATOR_NAME, SIGNIN_NAME, WEBMAIL_URL, APPLE_PROFILE_SIGNING and RL_SETUP_* are taken when set and checked', () => {
  const c = loadConfig({
    ...REQUIRED,
    OPERATOR_NAME: ' Example Hosting ',
    SIGNIN_NAME: 'Example Login',
    WEBMAIL_URL: 'https://webmail.host.test/',
    APPLE_PROFILE_SIGNING: 'off',
    RL_SETUP_PER_IP: '5',
    RL_SETUP_WINDOW_SECONDS: '60',
  });
  assert.equal(c.operatorName, 'Example Hosting');
  assert.equal(c.signinName, 'Example Login');
  assert.equal(c.webmailUrl, 'https://webmail.host.test');
  assert.equal(c.appleProfileSigning, 'off');
  assert.equal(c.setupPerIp, 5);
  assert.equal(c.setupWindowSeconds, 60);
  assert.throws(() => loadConfig({ ...REQUIRED, OPERATOR_NAME: 'x'.repeat(101) }), /OPERATOR_NAME/);
  assert.throws(() => loadConfig({ ...REQUIRED, OPERATOR_NAME: 'Bei\u0007spiel' }), /OPERATOR_NAME/);
  assert.throws(() => loadConfig({ ...REQUIRED, OPERATOR_NAME: 'Beispiel {signin}' }), /OPERATOR_NAME/);
  assert.throws(() => loadConfig({ ...REQUIRED, SIGNIN_NAME: 'Login\nX' }), /SIGNIN_NAME/);
  assert.throws(() => loadConfig({ ...REQUIRED, WEBMAIL_URL: 'webmail.host.test' }), /WEBMAIL_URL/);
  assert.throws(() => loadConfig({ ...REQUIRED, WEBMAIL_URL: 'javascript:alert(1)' }), /WEBMAIL_URL/);
  assert.throws(() => loadConfig({ ...REQUIRED, APPLE_PROFILE_SIGNING: 'on' }), /APPLE_PROFILE_SIGNING/);
  assert.throws(() => loadConfig({ ...REQUIRED, RL_SETUP_PER_IP: '0' }), /RL_SETUP_PER_IP/);
});

test('lists are split on commas and trimmed; optional values are taken when set', () => {
  const c = loadConfig({
    ...REQUIRED,
    TRUSTED_PROXIES: ' 10.0.0.1 , 172.16.0.0/12 ',
    DNS_PUBLIC_RESOLVERS: '9.9.9.9',
    DNS_SERVER_OVERRIDE: 'dns:5353',
    OIDC_DISCOVERY_URL: 'http://signin:8080/realms/saas-stack',
    OIDC_TOKEN_ENDPOINT: 'http://signin:8080/token',
    SMTP_TLS_CA_FILE: '/run/ca.pem',
    LOG_LEVEL: 'debug',
  });
  assert.deepEqual(c.trustedProxies, ['10.0.0.1', '172.16.0.0/12']);
  assert.deepEqual(c.dnsPublicResolvers, ['9.9.9.9']);
  assert.equal(c.dnsServerOverride, 'dns:5353');
  assert.equal(c.oidcDiscoveryUrl, 'http://signin:8080/realms/saas-stack');
  assert.equal(c.oidcTokenEndpoint, 'http://signin:8080/token');
  assert.equal(c.smtp.tlsCaFile, '/run/ca.pem');
  assert.equal(c.logLevel, 'debug');
});

test('an invalid TRUSTED_PROXIES entry or LOG_LEVEL is refused', () => {
  assert.throws(() => loadConfig({ ...REQUIRED, TRUSTED_PROXIES: 'proxy.local' }), /TRUSTED_PROXIES/);
  assert.throws(() => loadConfig({ ...REQUIRED, LOG_LEVEL: 'loud' }), /LOG_LEVEL/);
});

test('MAIL_RETRY_DELAYS_SECONDS: default 5,15,45; empty means no retries; 1 to 600 each, at most six, refused otherwise naming it', () => {
  assert.deepEqual(loadConfig(REQUIRED).mailRetryDelaysSeconds, [5, 15, 45]);
  assert.deepEqual(loadConfig({ ...REQUIRED, MAIL_RETRY_DELAYS_SECONDS: '' }).mailRetryDelaysSeconds, []);
  assert.deepEqual(loadConfig({ ...REQUIRED, MAIL_RETRY_DELAYS_SECONDS: '  ' }).mailRetryDelaysSeconds, []);
  assert.deepEqual(loadConfig({ ...REQUIRED, MAIL_RETRY_DELAYS_SECONDS: '10' }).mailRetryDelaysSeconds, [10]);
  assert.deepEqual(loadConfig({ ...REQUIRED, MAIL_RETRY_DELAYS_SECONDS: ' 1 , 600 ' }).mailRetryDelaysSeconds, [1, 600]);
  assert.deepEqual(loadConfig({ ...REQUIRED, MAIL_RETRY_DELAYS_SECONDS: '1,2,3,4,5,6' }).mailRetryDelaysSeconds, [1, 2, 3, 4, 5, 6]);
  for (const bad of ['0', '601', 'soon', '5,,15', '5;15', '-5', '1.5', '1,2,3,4,5,6,7', '5,15,']) {
    assert.throws(
      () => loadConfig({ ...REQUIRED, MAIL_RETRY_DELAYS_SECONDS: bad }),
      (err: Error) => err.message.includes('MAIL_RETRY_DELAYS_SECONDS') && !err.message.includes(JSON.stringify(bad)) && !err.message.includes('got'),
      bad,
    );
  }
});

test('PUBLIC_URL is kept with its host in lower case and without a trailing dot', () => {
  assert.equal(loadConfig({ ...REQUIRED, PUBLIC_URL: 'https://MailAdmin.Test.' }).publicUrl, 'https://mailadmin.test');
  assert.equal(loadConfig({ ...REQUIRED, PUBLIC_URL: 'https://mailadmin.test.:8443/' }).publicUrl, 'https://mailadmin.test:8443');
  assert.throws(() => loadConfig({ ...REQUIRED, PUBLIC_URL: 'https://mailadmin.test../' }), /PUBLIC_URL/);
});

test('every missing or invalid variable is named in one error, never a secret value', () => {
  const env: Record<string, string> = { ...REQUIRED, TIME_ZONE: 'Mars/Olympus', WORKER_TOKEN: 'short-dummy-token', PORT: 'many' };
  delete env.MAIL_SERVER_NAME;
  delete env.MAIL_SERVER_IP;
  assert.throws(
    () => loadConfig(env),
    (err: Error) => {
      for (const name of ['MAIL_SERVER_NAME is required', 'MAIL_SERVER_IP is required', 'TIME_ZONE must be', 'WORKER_TOKEN must be at least 32', 'PORT must be']) {
        assert.ok(err.message.includes(name), `${name} in ${err.message}`);
      }
      assert.ok(!err.message.includes('short-dummy-token'), 'the token is not in the message');
      assert.ok(!err.message.includes('\n'), 'one line');
      return true;
    },
  );
});

test('URL settings are parsed: http or https, a host, no white space', () => {
  for (const name of ['WEBMAIL_URL', 'OIDC_ISSUER', 'PLATFORM_URL', 'WORKER_URL', 'OIDC_DISCOVERY_URL', 'OIDC_TOKEN_ENDPOINT']) {
    for (const bad of ['https://', 'https:// webmail.host.test', 'https://webmail .host.test', 'https://webmail.host.test/a b', 'https://webmail.host.test/\tx', 'ftp://webmail.host.test', 'https://[::1', 'https://exa"mple.test', 'webmail.host.test', 'javascript:alert(1)']) {
      assert.throws(() => loadConfig({ ...REQUIRED, [name]: bad }), new RegExp(name), `${name}=${JSON.stringify(bad)}`);
    }
  }
  const c = loadConfig({ ...REQUIRED, WEBMAIL_URL: 'https://webmail.host.test/mail/', OIDC_ISSUER: 'https://signin.test/realms/saas-stack', WORKER_URL: 'http://worker:8081' });
  assert.equal(c.webmailUrl, 'https://webmail.host.test/mail');
  assert.equal(c.oidcIssuer, 'https://signin.test/realms/saas-stack');
  assert.equal(c.workerUrl, 'http://worker:8081');
});

/* ------------------------------------------------------------------ v0.3: the two switches */

/** What every mode needs, without anything of the sign-in service. */
const BASE: Record<string, string> = Object.fromEntries(
  Object.entries(REQUIRED).filter(([k]) => !['ADMIN_SIGNIN', 'OIDC_ISSUER', 'PLATFORM_URL', 'APP_KEY'].includes(k)),
);
const OIDC: Record<string, string> = {
  ...BASE,
  ADMIN_SIGNIN: 'oidc',
  OIDC_ISSUER: 'https://idp.signin.test/realms/acme',
  OIDC_CLIENT_ID: 'mailadmin-portal',
  OIDC_CLIENT_SECRET: 'dummy-oidc-client-secret-0123456789',
};

test('v0.3 ADMIN_SIGNIN: no default; missing reads "ADMIN_SIGNIN is required: stack, oidc or off"; any other value names it and the three values', () => {
  const env = { ...REQUIRED };
  delete env.ADMIN_SIGNIN;
  assert.throws(() => loadConfig(env), (err: Error) => err.message.includes('ADMIN_SIGNIN is required: stack, oidc or off'));
  assert.throws(() => loadConfig({ ...REQUIRED, ADMIN_SIGNIN: '  ' }), (err: Error) => err.message.includes('ADMIN_SIGNIN is required: stack, oidc or off'));
  for (const bad of ['keycloak', 'on', 'true', 'STACK', 'stack,oidc']) {
    assert.throws(
      () => loadConfig({ ...REQUIRED, ADMIN_SIGNIN: bad }),
      (err: Error) => /ADMIN_SIGNIN must be stack, oidc or off/.test(err.message),
      bad,
    );
  }
  // the problem is reported with every other problem of the same start
  const both = { ...env };
  delete both.MAIL_SERVER_IP;
  assert.throws(() => loadConfig(both), (err: Error) => err.message.includes('ADMIN_SIGNIN is required') && err.message.includes('MAIL_SERVER_IP is required'));
});

test('v0.3 mode stack: OIDC_ISSUER, PLATFORM_URL and APP_KEY required as in 0.2.0; client id <APP_ID>-app; nothing of mode oidc is read', () => {
  const c = loadConfig({ ...REQUIRED, OIDC_CLIENT_ID: 'ignored', OIDC_CLIENT_SECRET: 'ignored-secret', OIDC_SCOPES: 'profile', OIDC_EMAIL_VERIFIED: 'maybe' });
  assert.equal(c.adminSignin, 'stack');
  assert.equal(c.clientId, 'mailadmin-app');
  assert.equal(c.oidcClientSecret, null);
  assert.equal(c.oidcEmailVerified, 'required');
  assert.equal(c.oidcScopes, 'openid email profile');
  assert.equal(loadConfig({ ...REQUIRED, APP_ID: 'mailadmin-two' }).clientId, 'mailadmin-two-app');
  for (const name of ['OIDC_ISSUER', 'PLATFORM_URL', 'APP_KEY']) {
    const env = { ...REQUIRED };
    delete env[name];
    assert.throws(() => loadConfig(env), new RegExp(`${name} is required`), name);
  }
});

test('v0.3 mode oidc: OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET required; PLATFORM_URL, APP_KEY and APP_ID neither required nor read', () => {
  const c = loadConfig(OIDC);
  assert.equal(c.adminSignin, 'oidc');
  assert.equal(c.oidcIssuer, 'https://idp.signin.test/realms/acme');
  assert.equal(c.clientId, 'mailadmin-portal');
  assert.equal(c.oidcClientSecret, 'dummy-oidc-client-secret-0123456789');
  assert.equal(c.oidcScopes, 'openid email profile');
  assert.equal(c.oidcEmailVerified, 'required');
  assert.equal(c.platformUrl, '');
  assert.equal(c.appKey, '');
  // not read: an invalid value of these three is no problem in this mode
  const odd = loadConfig({ ...OIDC, PLATFORM_URL: 'not a url', APP_KEY: ' ', APP_ID: 'Not_Valid!' });
  assert.equal(odd.platformUrl, '');
  assert.equal(odd.clientId, 'mailadmin-portal');
  for (const name of ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET']) {
    const env = { ...OIDC };
    delete env[name];
    assert.throws(() => loadConfig(env), new RegExp(`${name} is required`), name);
  }
  // optional settings of the mode
  const set = loadConfig({ ...OIDC, OIDC_SCOPES: ' email  openid groups ', OIDC_EMAIL_VERIFIED: 'ignore', OIDC_DISCOVERY_URL: 'http://idp:8080/realms/acme' });
  assert.equal(set.oidcScopes, 'email openid groups');
  assert.equal(set.oidcEmailVerified, 'ignore');
  assert.equal(set.oidcDiscoveryUrl, 'http://idp:8080/realms/acme');
  assert.throws(() => loadConfig({ ...OIDC, OIDC_EMAIL_VERIFIED: 'no' }), /OIDC_EMAIL_VERIFIED must be required or ignore/);
});

test('v0.3 OIDC_SCOPES must contain openid and email, as scope tokens', () => {
  for (const bad of ['openid profile', 'email profile', 'openidemail', 'openid,email', 'openid email "x"', 'openid email \\x']) {
    assert.throws(() => loadConfig({ ...OIDC, OIDC_SCOPES: bad }), /OIDC_SCOPES must/, bad);
  }
  assert.equal(loadConfig({ ...OIDC, OIDC_SCOPES: 'openid email' }).oidcScopes, 'openid email');
});

test('v0.3 the OIDC client secret never appears in a configuration problem', () => {
  const secret = 'dummy-oidc-client-secret-0123456789';
  for (const env of [
    { ...OIDC, OIDC_SCOPES: 'profile' },
    { ...OIDC, OIDC_ISSUER: 'nope' },
    { ...OIDC, OIDC_CLIENT_SECRET: secret, PORT: 'many' },
  ]) {
    assert.throws(() => loadConfig(env), (err: Error) => !err.message.includes(secret));
  }
});

test('v0.3 mode off: none of the sign-in service settings is required or read', () => {
  const c = loadConfig({ ...BASE, ADMIN_SIGNIN: 'off', OIDC_ISSUER: 'nope', PLATFORM_URL: 'nope', OIDC_SCOPES: 'profile' });
  assert.equal(c.adminSignin, 'off');
  assert.equal(c.adminMailboxSignin, false);
  assert.equal(c.oidcIssuer, '');
  assert.equal(c.platformUrl, '');
  assert.equal(c.appKey, '');
  assert.equal(c.oidcClientSecret, null);
  assert.equal(c.oidcDiscoveryUrl, undefined);
});

test('v0.3 ADMIN_MAILBOX_SIGNIN: off by default, on or off, anything else names it', () => {
  assert.equal(loadConfig(REQUIRED).adminMailboxSignin, false);
  assert.equal(loadConfig({ ...REQUIRED, ADMIN_MAILBOX_SIGNIN: 'on' }).adminMailboxSignin, true);
  assert.equal(loadConfig({ ...REQUIRED, ADMIN_MAILBOX_SIGNIN: 'off' }).adminMailboxSignin, false);
  for (const bad of ['yes', 'true', '1', 'ON']) {
    assert.throws(() => loadConfig({ ...REQUIRED, ADMIN_MAILBOX_SIGNIN: bad }), /ADMIN_MAILBOX_SIGNIN must be on or off/, bad);
  }
});

test('v0.3 off with the mailbox switch on needs a valid address in BOOTSTRAP_SERVER_ADMINS, naming it', () => {
  const off = { ...BASE, ADMIN_SIGNIN: 'off', ADMIN_MAILBOX_SIGNIN: 'on' };
  for (const list of [undefined, '', ' , ', 'not-an-address', 'root@', 'Root Admin <root@ops.test>']) {
    const env: Record<string, string> = { ...off };
    if (list !== undefined) env.BOOTSTRAP_SERVER_ADMINS = list;
    assert.throws(() => loadConfig(env), /BOOTSTRAP_SERVER_ADMINS/, String(list));
  }
  const c = loadConfig({ ...off, BOOTSTRAP_SERVER_ADMINS: 'not-an-address, Root@Ops.Test' });
  assert.equal(c.adminMailboxSignin, true);
  assert.deepEqual(c.bootstrapAddresses, ['root@ops.test']);
  // with a sign-in service, no bootstrap address is needed for the switch
  assert.equal(loadConfig({ ...REQUIRED, ADMIN_MAILBOX_SIGNIN: 'on' }).adminMailboxSignin, true);
});

test('v0.3 both ways off loads (only self-service and /setup remain)', () => {
  const c = loadConfig({ ...BASE, ADMIN_SIGNIN: 'off' });
  assert.equal(c.adminSignin, 'off');
  assert.equal(c.adminMailboxSignin, false);
});

test('v0.3 bootstrapAddresses: the valid addresses of BOOTSTRAP_SERVER_ADMINS, normalized, without duplicates', () => {
  assert.deepEqual(loadConfig(REQUIRED).bootstrapAddresses, []);
  assert.deepEqual(loadConfig({ ...REQUIRED, BOOTSTRAP_SERVER_ADMINS: ' Root@Ops.Test , x, root@ops.test,boss@alpha.test' }).bootstrapAddresses, ['root@ops.test', 'boss@alpha.test']);
});

test('mode oidc keeps OIDC_ISSUER exactly as written (only trimmed), a trailing slash too; mode stack cuts the slashes as in 0.2.0', () => {
  assert.equal(loadConfig({ ...OIDC, OIDC_ISSUER: ' https://auth.example.test/application/o/mailadmin/ ' }).oidcIssuer, 'https://auth.example.test/application/o/mailadmin/');
  assert.equal(loadConfig({ ...OIDC, OIDC_ISSUER: 'https://tenant.example.test/' }).oidcIssuer, 'https://tenant.example.test/');
  assert.equal(loadConfig({ ...OIDC, OIDC_ISSUER: 'https://idp.signin.test/realms/acme' }).oidcIssuer, 'https://idp.signin.test/realms/acme');
  assert.equal(loadConfig({ ...REQUIRED, OIDC_ISSUER: 'https://signin.test/realms/saas-stack//' }).oidcIssuer, 'https://signin.test/realms/saas-stack');
  assert.throws(() => loadConfig({ ...OIDC, OIDC_ISSUER: 'not a url/' }), /OIDC_ISSUER/);
});
