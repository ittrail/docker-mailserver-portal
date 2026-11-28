# mailadmin-portal

The web pages of a mail administration for one docker-mailserver (header
"Mail-Verwaltung · <label>", with `OPERATOR_NAME` set "<operator> Mail-Verwaltung · <label>"):

- **self-service without an account**: forgot password (reset link by mail), set a password over
  a link, sign in with the mailbox password to change it or set a recovery address, and the
  settings for mail apps (`/setup`, with a profile for iPhone, iPad and Mac);
- **domain admins**: mailboxes, aliases and catch-all, trash, DNS check and DKIM view of their
  domains;
- **server admins**: everything, plus domains, limits, DKIM keys, fail2ban (bans, exceptions,
  thresholds), admins and the audit log.

The portal changes nothing on the mail server itself. Every change is a task sent to
`mailadmin-worker` (`@mailadmin/contract`), checked with `checkScope` first. Admins sign in
through a sign-in service (the saas-stack one or any OpenID provider, with the vendored
`@saas-stack/oidc`) or, once a server admin releases it, with their mailbox password
([Admin sign-in](#admin-sign-in)). German and English;
no third-party request from any page; every page works without JavaScript. With JavaScript, a
form locks its buttons and shows a spinner from the first submit until the answer arrives, so
a second click or Enter sends nothing (since 0.1.1; `public/app.js`).

Nothing in `src/` or `public/` names an instance: names, hosts, ports and the time zone come
from the environment ([Environment](#environment)); `test/unit/no-instance-values.test.ts`
fails when an old instance value comes back.

Since 0.3.0 (this version):

- **admin sign-in, two switches** ([Admin sign-in](#admin-sign-in)): `ADMIN_SIGNIN` (`stack`,
  `oidc` or `off`, required, no default) picks the sign-in service; `ADMIN_MAILBOX_SIGNIN=on`
  lets admins sign in with their mailbox password once a server admin has released that
  for their address. Mode `oidc` works with any OpenID provider and never calls the stack;
- **storage** ([Storage](#storage-quota-and-budget)): a quota per mailbox (set at create and
  on the mailbox page), a budget per domain, usage in the lists, on the domain page and on
  the owner's page, two new overview counters;
- **the way back to 0.2.0**: `node dist/src/cli/db-back-to-v2.js` in the image
  ([Back to 0.2.0](#back-to-020));
- the URLs of `app.js` and `style.css` carry the version (`?v=0.3.1`), so an update arrives
  without a hard reload; the thresholds page says the sentence about the ban duration once.

Since 0.2.0:

- **instance settings**: `MAIL_SERVER_NAME` and `MAIL_SERVER_IP` are
  required; everything else has a default that names no instance. `OPERATOR_NAME` goes into the
  title, the footer ("Betrieben von …" / "Run by …"), the mails and the Apple profile;
  without it the portal is plainly "Mail-Verwaltung". A missing required variable or an
  invalid value ends the start with exit code 1 and one log line naming the variable and the
  reason (never the value of a secret);
- **`/setup`** (public, the fourth way on the start page): user name rule, one block per
  offered service (IMAP, POP3, SMTP, filters) with server, port, encryption and sign-in
  method, the recommended entry first; webmail and "forgot password" links; a Thunderbird
  note; the form for the **Apple profile** (`POST /setup/apple`, [Mail apps](#mail-apps));
- **autoconfig and autodiscover** for Thunderbird & co. and classic Outlook, answered under
  any host name; every other path under a foreign host name is a plain 404 ([Mail apps](#mail-apps));
- **DNS tab**: a neutral group "Automatische Einrichtung (optional)" with the autoconfig CNAME
  and the SRV records, each present, missing or differs. It never changes the domain's label
  or the counters;
- **fail2ban thresholds** (`/admin/fail2ban/settings`, server admins): matches before a ban,
  period and ban duration for all jails, the image values, jails with their own values, a
  warning for a jail that did not take a value at run time, and "restore the image values".
  The page says that a changed ban duration also moves the end of current bans made since the
  mail server last started; older bans keep theirs.

Since 0.1.2:

- the overview starts with counters, each a link: DNS errors and DNS warnings "n von m
  Domains" (to the filtered domain list) and, for server admins, banned addresses (to the
  fail2ban page). A domain admin sees only their domains and no bans counter. Each worker read
  of the overview waits at most 1.5 s; what did not come in time shows a dash and keeps its link;
- the overview names each version: portal, mailserver service (worker), mailserver;
- the domain list has a search (name, substring) and a DNS filter as a GET form, so the state
  is in the URL and works without JavaScript; it says "n von m Domains", and a badge names the
  failed checks ("DKIM fehlt");
- DNS: a domain whose mail runs elsewhere shows its checks as "nicht bewertet" (neutral), and a
  domain missing from public DNS has its own label, neither an error nor "elsewhere";
- the audit log names every action in plain words, shows details labelled, keeps the raw code
  in a title and under "Rohdaten", and a sign-out records the session's role;
- texts with a count use one/other plural forms (`{n|# Postfach|# Postfächer}`).

## Running it

| Command | What |
|---|---|
| `npm run build` | builds `../contract`, then the portal (`dist/`) |
| `npm test` | build, then every test (`node --test`, unit and HTTP, fakes only, no network) |
| `npm run test:docker` | the same inside `node:24-alpine` from a clean copy (`npm ci` from the lockfiles). **Only this run counts.** Container label `mailadmin-pdev`, npm cache volume `mailadmin-pdev-npm-cache` |
| `npm run dev` | the portal in `node:24-alpine` (label `mailadmin-pdev`) with the fake worker, a mailer that prints every mail to the container log, the fake DNS and a test sign-in: **https://localhost:38080** (self-signed, accept it once), sign-in page **http://localhost:38081**. Pick `root@ops.test` (server admin), `anna@alpha.test` (domain admin of alpha.test and iota.test) or any other address (no role). The start line in `docker logs -f mailadmin-pdev-dev` prints a mailbox password. `DEV_PORT=38090 npm run dev` moves both ports (portal on `DEV_PORT`, sign-in on the next) when 38080 is taken; `DEV_MINIMAL=1` leaves the optional instance settings unset; `DEV_NO_SIGNER=1` lets the fake worker sign without reporting a signer. `npm run dev -- stop` removes the container |
| `npm run routes` | prints the route manifest as JSON |
| `npm start` | `node dist/src/main.js` with the environment below |

The vendored sign-in package must be built once: `npx tsc -p ../../vendor/saas-stack-oidc/tsconfig.build.json`.

### Image

```sh
docker build -f packages/portal/Dockerfile -t mailadmin-portal:<tag> .   # from the repository root
```

`node:24-alpine`, production dependencies only, `USER node` (uid 1000), `EXPOSE 8080`,
`VOLUME /data`, `HEALTHCHECK` on `/healthz`. Meant to run with `read_only: true`,
`cap_drop: [ALL]`, `no-new-privileges` and a tmpfs on `/tmp`; it writes only to `/data`.
`packages/portal/Dockerfile.dockerignore` keeps local `node_modules`, `dist`, tests and
databases out of the build context.

## Environment

"Required" variables have no default: without one the start ends (exit code 1). A set but
invalid value ends it the same way. Every missing or invalid variable of one start is named
in that one log line, each with its reason, so all of them can be fixed at once; a secret's
value never appears in it.

URL settings (`PUBLIC_URL`, `OIDC_ISSUER`, `PLATFORM_URL`, `WORKER_URL`, `WEBMAIL_URL`,
`OIDC_DISCOVERY_URL`, `OIDC_TOKEN_ENDPOINT`) are parsed, not matched by their start: `http`
or `https` (`PUBLIC_URL`: `https` only), a host, no white space. Host names are compared in
one form: lower case, without the trailing dot of a fully qualified name, so
`https://MailAdmin.Example.org.` is the same `PUBLIC_URL` as `https://mailadmin.example.org`.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `PUBLIC_URL` | yes | – | the https origin people use, e.g. `https://mailadmin.example.org`; its host name is the only one the pages answer under (any case, with or without a trailing dot) |
| `MAIL_SERVER_NAME` | yes | – | the mail server's host name: what mail apps use, what the certificate names, the expected MX target |
| `MAIL_SERVER_IP` | yes | – | the mail server's IPv4 or IPv6 address, which SPF must allow |
| `WORKER_TOKEN` | yes, ≥ 32 chars | – | bearer token for the worker |
| `ADMIN_SIGNIN` | yes (since 0.3.0) | – | the admins' sign-in service: `stack`, `oidc` or `off` ([Admin sign-in](#admin-sign-in)). Missing: the start ends with `ADMIN_SIGNIN is required: stack, oidc or off` |
| `ADMIN_MAILBOX_SIGNIN` | no | `off` | `on`: admins may sign in with their mailbox password, each address once a server admin released it |
| `OIDC_ISSUER` | modes `stack`, `oidc` | – | issuer of the sign-in service as it stands in its tokens, e.g. `https://auth.example.org/realms/saas-stack`. Mode `oidc`: exactly as in the tokens' `iss`, with or without the slash at the end; mode `stack` cuts slashes at the end as up to 0.2.0 |
| `PLATFORM_URL` | mode `stack` | – | the sign-in stack's platform URL; not read in the other modes |
| `APP_KEY` | mode `stack` | – | the app's key from the stack's "Add app"; not read in the other modes |
| `OIDC_CLIENT_ID` | mode `oidc` | – | the client at the provider (at most 255 printable characters, no spaces) |
| `OIDC_CLIENT_SECRET` | mode `oidc` | – | its secret, sent in the body of the token request; secret like `WORKER_TOKEN`, never in a log line, the audit log or a page |
| `OIDC_SCOPES` | no | `openid email profile` | mode `oidc`: space-separated, must contain `openid` and `email` |
| `OIDC_EMAIL_VERIFIED` | no | `required` | mode `oidc`: `required` refuses an ID token without `email_verified: true`; `ignore` takes `email` when the claim is missing (only for a provider where nobody can choose their own address). An `email_verified` that is there and not `true` is refused in both settings |
| `SMTP_USER` / `SMTP_PASSWORD` | yes | – | the portal's sender mailbox |
| `SMTP_FROM` | yes | – | sender of the portal's mails, e.g. `Mail-Verwaltung <portal@example.org>` |
| `PORT` | no | `8080` | |
| `DATA_DIR` | no | `/data` | holds `mailadmin.sqlite` |
| `SERVER_LABEL` | no | first label of `MAIL_SERVER_NAME` | shown in the page header |
| `TRUSTED_PROXIES` | no | empty: no proxy is trusted | comma list of IPs/CIDRs whose `X-Forwarded-For` counts (client address for limits and the audit log). Empty is right when the portal is reached directly; behind a proxy it must name the proxy ([Updating from 0.1.x](#updating-from-01x)) |
| `OPERATOR_NAME` | no | empty | who runs the instance: title ("<name> Mail-Verwaltung"), footer ("Betrieben von <name>."), mails, `PayloadOrganization` of the Apple profile, name in the autoconfig file. At most 100 characters, no braces |
| `SIGNIN_NAME` | no | "Anmeldedienst" / "sign-in service" | the admin sign-in's name in texts ([below](#signin_name-in-sentences)). At most 100 characters, no braces |
| `WEBMAIL_URL` | no | empty: no link | link "Webmail im Browser öffnen" on the start page and on `/setup` |
| `TIME_ZONE` | no | `UTC` | IANA zone for every time shown and for the day filter of the audit log, e.g. `Europe/Vienna` |
| `CLIENT_IMAP` | no | `993/tls,143/starttls` | IMAP for mail apps: comma list of `port/tls` or `port/starttls`; the first entry is the recommended one (marked "empfohlen" on `/setup` when there is more than one) |
| `CLIENT_POP3` | no | empty: not offered | POP3, same format |
| `CLIENT_SMTP` | no | `465/tls,587/starttls` | outgoing mail, same format |
| `CLIENT_SIEVE` | no | empty: not offered | ManageSieve (filters), same format; shown on `/setup` only |
| `APPLE_PROFILE_SIGNING` | no | `auto` | `auto`: the worker signs the Apple profile with the mail server's certificate when it can; `off`: always unsigned |
| `RL_SETUP_PER_IP` / `RL_SETUP_WINDOW_SECONDS` | no | `30` / `900` | requests per client to `POST /setup/apple`, autoconfig and autodiscover (each its own bucket); above: 429 with `Retry-After`. Signing as a whole has its own fixed limit ([Mail apps](#mail-apps)) |
| `WORKER_URL` | no | `http://mailadmin-worker:8081` | |
| `OIDC_DISCOVERY_URL` | no | unset | modes `stack`, `oidc`: passed to the client when set (a provider behind a proxy) |
| `OIDC_TOKEN_ENDPOINT` | no | unset | modes `stack`, `oidc`: the token endpoint, when it differs from discovery (the stack's gateway) |
| `APP_ID` | no | `mailadmin` | mode `stack`: client id is `<APP_ID>-app` |
| `BOOTSTRAP_SERVER_ADMINS` | no | empty | comma list; added as server admins at every start, never removed; always protected ([Roles](#roles)). With `ADMIN_SIGNIN=off` and `ADMIN_MAILBOX_SIGNIN=on` it must name at least one valid address |
| `SMTP_HOST` / `SMTP_PORT` | no | `mailserver` / `587` | STARTTLS required |
| `SMTP_TLS_SERVERNAME` | no | `MAIL_SERVER_NAME` | name checked in the certificate |
| `SMTP_TLS_CA_FILE` | no | unset | extra CA (test environment) |
| `MAIL_RETRY_DELAYS_SECONDS` | no | `5,15,45` | seconds before each retry of a failed mail; empty: no retries; 1–600 each, at most 6 ([Mail delivery](#mail-delivery)) |
| `DNS_SPF_SUGGESTION` | no | `v=spf1 a:{server} ~all` | the SPF record the DNS tab suggests; `{server}` is `MAIL_SERVER_NAME`, `{domain}` the domain |
| `DNS_DMARC_SUGGESTION` | no | `v=DMARC1; p=none; pct=100; rua=mailto:postmaster@{domain}; adkim=s; aspf=r` | same placeholders |
| `DNS_PUBLIC_RESOLVERS` | no | `1.1.1.1,9.9.9.9` | fallback when the domain's nameservers do not answer |
| `DNS_SERVER_OVERRIDE` | no | unset | `host[:port]`; every DNS question goes there, no nameserver discovery (test environment) |
| `DNS_CHECK_HOUR_UTC` | no | `4` | the daily check runs at the first scheduler tick at or after this hour, once per UTC day |
| `RESET_LINK_TTL_SECONDS` | no | `1800` | |
| `ADMIN_LINK_TTL_SECONDS` | no | `86400` | |
| `RECOVERY_CONFIRM_TTL_SECONDS` | no | `86400` | |
| `MAILBOX_SESSION_SECONDS` | no | `900` | |
| `ADMIN_SESSION_IDLE_SECONDS` / `ADMIN_SESSION_MAX_SECONDS` | no | `1800` / `28800` | |
| `RL_PASSWORD_PER_ADDRESS` / `RL_PASSWORD_PER_IP` / `RL_PASSWORD_WINDOW_SECONDS` | no | `5` / `20` / `900` | |
| `RL_LINK_PER_ADDRESS` / `RL_LINK_PER_IP` / `RL_LINK_WINDOW_SECONDS` | no | `3` / `10` / `3600` | |
| `LOGIN_MIN_RESPONSE_MS` | no | `500` | floor for mailbox-login and forgot responses |
| `AUDIT_RETENTION_DAYS` | no | `365` | |
| `DKIM_RETIRE_REMINDER_DAYS` | no | `7` | |
| `LOG_LEVEL` | no | `info` | `debug`, `info`, `warn`, `error` |

**Per client** means, for every per-client limit (`RL_PASSWORD_PER_IP`, `RL_LINK_PER_IP`,
`RL_SETUP_PER_IP`): an IPv4 address; an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) as that
IPv4 address; any other IPv6 address as its /64, because one connection usually gets a whole
/64. The audit log keeps the full address.

### Updating from 0.2.x

1. **Add `ADMIN_SIGNIN: stack`.** Without it 0.3.0 does not start, so no update changes the
   sign-in silently. With `stack` and nothing else new the admin sign-in is exactly that of
   0.2.0: the same redirect, no new form, the same texts.
2. The database goes to schema version 3 at the first start (two new tables, nothing
   existing changed). Copy `/data` first; [Back to 0.2.0](#back-to-020) says how to return.

### Updating from 0.1.x

1. **`TRUSTED_PROXIES` first.** The default no longer trusts any proxy. Behind a reverse proxy
   that it does not name, every visitor counts as the proxy's address: all of them share one
   key for the password, link and setup limits, and the audit log shows the proxy. Set it to
   the proxy's address. The portal says so in its log: the first time a request from a peer
   that `TRUSTED_PROXIES` does not name carries `X-Forwarded-For`, it writes one `warn` line
   (once per process) naming that peer and the variable. The line holds no other value from
   the request.
2. Set `MAIL_SERVER_NAME` and `MAIL_SERVER_IP` (they were defaults before). Without them the
   start ends with one line that names both.
3. The old fixed values are no defaults any more: to keep today's texts and times, also set
   `OPERATOR_NAME`, `SIGNIN_NAME`, `TIME_ZONE`, `DNS_SPF_SUGGESTION` and, where offered,
   `CLIENT_POP3`, `CLIENT_SIEVE` and `WEBMAIL_URL`.
4. DNS reports stored by 0.1.x have no "Automatische Einrichtung" group. The DNS tab shows
   them as before; the group lists the suggested records without a state until the next check
   reads them.

### `SIGNIN_NAME` in sentences

The name stands in these positions; it must read right in each:

- German, always after "beim" or "vom" (dative): "mit Anmeldung beim {signin}", "Die
  Anmeldung beim {signin} ist im Moment nicht möglich", "vom {signin} abgelehnt". So it is a
  masculine or neuter noun: "Anmeldedienst" (default), "Example Login". A feminine name
  ("die Anmeldung") would read wrong.
- English, always after "the": "signing in at the {signin}", "The {signin} cannot be
  reached". So it is a common noun phrase: "sign-in service" (default), "Example Login".
- The admin invitation mail and the audit texts use the same positions.

## Admin sign-in

### Two switches

| Setting | Values | Meaning |
|---|---|---|
| `ADMIN_SIGNIN` | `stack`, `oidc`, `off` | the sign-in service: the saas-stack one as up to 0.2.0, any OpenID provider, or none |
| `ADMIN_MAILBOX_SIGNIN` | `off` (default), `on` | admins may sign in with their mailbox password, as far as released |

| Combination | `/admin/login` | Who gets in |
|---|---|---|
| `stack` or `oidc`, switch `off` | redirect to the service, as in 0.2.0 | every listed admin through the service |
| `stack` or `oidc`, switch `on` | one page: the service's button ("Sign in with {signin}", `GET /admin/login/service`), then "or with the mailbox password" and the form | through the service as before; with the mailbox password only addresses a server admin released |
| `off`, switch `on` | the form only | the addresses of `BOOTSTRAP_SERVER_ADMINS` count as released while they stand there; others once released |
| `off`, switch `off` | 404 "The administration is not set up here" (`admin-not-set-up`), on every `/admin…` path | nobody: only self-service and `/setup`; the start page shows no admin link; one `warn` line at the start |

- Roles stay in the portal's database by address and are read on every request.
- The session remembers its way (`service` or `mailbox`); the audit entry `admin.signin`
  carries it, and the status panel of the overview names the ways switched on.
- A session begun through the sign-in service also remembers its issuer. On every request it
  ends when `ADMIN_SIGNIN` is `off`, or when the issuer it remembers is not `OIDC_ISSUER`
  (any more): a change of service signs everybody out of it. A session written by 0.2.0
  remembers none and counts as one of the current service, so the update to 0.3.0 with
  `stack` signs nobody out.
- Sign-out: mode `stack` signs out at the stack as in 0.2.0; mode `oidc` only when the
  provider's discovery document names an `end_session_endpoint` on the issuer's origin
  (scheme, host and port). Without one, or with one on another origin, just the portal
  session ends and the browser goes to `/`; for another origin one `info` line says so (the
  page's `form-action` allows the issuer's origin only, so a browser would stop that
  redirect). The vendored client would guess a Keycloak path; that guess is not made.
- The admin invitation mail names the ways that work for the address, and for the mailbox
  password says that a server admin must release it first.

### Any OpenID provider (`ADMIN_SIGNIN=oidc`)

| Setting | Required | Meaning |
|---|---|---|
| `OIDC_ISSUER` | yes | the provider's address, exactly as in the tokens' `iss`, with or without the slash at the end (Authentik and Auth0 end in one); discovery is asked at the issuer without that slash plus `/.well-known/openid-configuration` |
| `OIDC_CLIENT_ID` | yes | |
| `OIDC_CLIENT_SECRET` | yes | secret; like `WORKER_TOKEN`, never in the repository |
| `OIDC_SCOPES` | no | default `openid email profile` |
| `OIDC_EMAIL_VERIFIED` | no | `required` (default) or `ignore` |
| `OIDC_DISCOVERY_URL`, `OIDC_TOKEN_ENDPOINT` | no | as before, for a provider behind a proxy |

- **The provider must offer:** the authorization code flow with PKCE (S256); a confidential
  client whose secret travels in the body of the token request (`client_secret_post`); an ID
  token signed with RSA or ECDSA; a discovery document.
- **Register at the provider:** the redirect URI `<PUBLIC_URL>/admin/callback`, and for the
  sign-out `<PUBLIC_URL>/` as the post-logout redirect URI.
- **No registration:** in this mode the portal never calls the stack and neither requires
  nor reads `PLATFORM_URL`, `APP_KEY` and `APP_ID`.
- Otherwise as in mode `stack`: the same checks of the ID token, the same "no access" page,
  the same session. The button is named after `SIGNIN_NAME`.
- **`OIDC_EMAIL_VERIFIED=ignore`** is for providers that do not send `email_verified`
  (Microsoft Entra ID, for example). The portal then takes the address from `email` when
  the claim is missing; an `email_verified` that is there and not `true` is refused in both
  settings. Switch it on only where nobody at the provider can choose their own address: else
  anyone who can name themselves `boss@example.org` there gets that admin's rights.
- Worked examples for providers, and which of them the test stack runs, are in
  `docs/sign-in.md`.

### Sign-in with the mailbox password (`ADMIN_MAILBOX_SIGNIN=on`)

On this way the mailbox password is the key to the administration: whoever knows it, can
set it or gets a link to reset it has the rights of the address. There is no second factor.
So the switch alone changes nothing for anybody: **a server admin releases the way for each
admin address** (page "Admins", section "Sign-in with the mailbox password"). The exception
is the mode without a sign-in service (`off` + `on`), where the bootstrap addresses count as
released.

- **Releasing** works only for addresses with a role that are a mailbox of this server, not
  deactivated, and not an alias login name. The dialog says what it means and asks one
  thing: set a new password now (default; pass it on by another way) or keep the present
  one. Always: open links of the mailbox expire, its mailbox sessions end and its recovery
  address is removed.
- **While a release row exists, the mailbox has no "forgot password"** (the public answer
  stays the same, no link goes out) **and no recovery address** (neither the owner nor an
  admin can set one). Otherwise whoever holds the recovery mailbox would hold the admin's
  rights. No link sets its password either: an admin creates none (the mailbox page says so
  instead of the form), and a link made before the release shows "link no longer valid" and
  is used up (audit `mailbox.password_reset`, refused `blocked`). A server admin sets a
  forgotten password directly. The same holds for a bootstrap address while
  `ADMIN_SIGNIN=off`, and for a release row while the switch is off.
- **With the switch off**, the section on the page "Admins" stays as long as a release row
  exists: it lists only those rows, offers only "take back" and says that the sign-in is
  switched off and that a release still blocks "forgot password" and the recovery address
  until it is taken back. With no row it is not shown. A row whose address has no role any
  more shows "no admin role any more" (switch on or off) and can be taken back.
- **A release counts for the roles the address had when it was given:** every role row of
  the address must be strictly older than the release. A new role (through the portal, or
  written while running 0.2.0) ends it until a server admin releases again; the page then
  shows "release no longer valid". Adding a role through the portal deletes the release and
  says so; removing the last role deletes it too.
- **Signing in** at `/admin/login`: checked like `/mailbox/login` (the same worker task, the
  same minimum answer time, one answer for a wrong password, an unknown address, a
  deactivated mailbox and too many attempts) and with **the same counters**
  (`RL_PASSWORD_PER_ADDRESS`, `RL_PASSWORD_PER_IP`), because the same secret is guessed.
  Right password, but no role or not released: "no access", no session. Released: an admin
  session with the usual times (`ADMIN_SESSION_IDLE_SECONDS`, `ADMIN_SESSION_MAX_SECONDS`).
- **Such a session ends** when the mailbox password is changed or reset through the portal,
  when the mailbox is deactivated or deleted, and when the release ends; on every request
  the portal also checks that role, release and switch still hold.
- **Start with `ADMIN_SIGNIN=off` and the switch on:** for every bootstrap address the portal
  lets open links expire, ends its mailbox sessions and removes its recovery address; one log
  line (address masked, with the counts) and one audit entry `admin.bootstrap_cleanup` per
  address. The portal cannot set a password: the operator answers for the password of every
  address they list there.
- **Audit:** `admin.signin` with the way (`mailbox`, or `mailbox:<reason>` when refused or
  failed), `admin.mailbox_signin_grant` (`new_password` or `keep_password`),
  `admin.mailbox_signin_revoke` (`manual`, `role_added`, `role_removed`). Passwords never
  reach a log line, an audit entry or a page.

### Operator's notes on the mailbox password

- No second factor. Where possible, limit `/admin` to known IP addresses at the proxy, and
  switch this way on only when no sign-in service is at hand.
- Whoever forgets their password needs a server admin. The only server admin of an instance
  without a sign-in service needs the operator at the server (`setup email update`).
- Whoever floods an admin address with wrong passwords closes this way for it as long as
  they keep going. Through the sign-in service, when one is on, the person still gets in.
- fail2ban does not see these sign-ins: the portal checks the password itself.
- A password changed on the server past the portal ends no session; the session runs out
  after `ADMIN_SESSION_MAX_SECONDS` (8 hours) at the latest.
- Only passwords in the form the worker can check work (F10).

**Hinweise für Betreiber (Deutsch):**

- Es gibt keinen zweiten Faktor. Wo es geht, `/admin` am Proxy auf bekannte IP-Adressen
  beschränken, und den Weg nur einschalten, wenn kein Anmeldedienst zur Hand ist.
- Wer sein Passwort vergisst, braucht einen Server-Admin. Der einzige Server-Admin einer
  Instanz ohne Anmeldedienst braucht den Betreiber am Server (`setup email update`).
- Wer eine Admin-Adresse mit falschen Passwörtern überzieht, sperrt diesen Weg für sie,
  solange er weitermacht. Über den Anmeldedienst kommt die Person weiter hinein, wenn einer
  eingeschaltet ist.
- fail2ban sieht diese Anmeldungen nicht; das Portal prüft das Passwort selbst.
- Ein Passwort, das am Portal vorbei am Server geändert wird, beendet keine Sitzung; sie
  läuft spätestens nach 8 Stunden ab.
- Es gehen nur Passwörter in der Form, die der Arbeiter prüfen kann (F10).

## Storage: quota and budget

Shown and changeable only when the mail server can do quotas (`ENABLE_QUOTAS` on); else the
fields are missing and the status panel of the overview says so (`status-quota`).

- **Quota per mailbox:** server admins, and domain admins in their domains (for protected
  addresses only server admins). Whole MB from 10 MB to 1 TB, counted as the mail server
  does (1 GB = 1024 MB). A dot or comma with exactly three digits after it (`50.000`,
  `1,024`) is refused as ambiguous, for quota and budget alike: thousands are written
  without a dot, a fraction like `5,5` (`0,125` stays valid: a whole part 0 groups nothing).
  A quota below what the mailbox already holds is refused, with the
  usage in the message. "Remove quota" brings back the server's default. A field at create;
  a panel on the mailbox page. The form says what happens when the mailbox is full: every
  further mail is refused or returned to the sender; before that the mailbox gets two
  warning mails. A deleted mailbox keeps its quota in the trash; deactivating changes
  nothing.
- **Usage:** "3,2 von 5 GB" in the mailbox list, "fast voll" from 90 %, "voll" from 100 %;
  the owner sees the same with a bar on their page.
- **Budget per domain** (server admins, on the domain page next to the mailbox limit; empty
  means none): the quotas of all mailboxes of the domain (active and deactivated, not the
  trash) may not add up to more. It binds domain admins at create and when setting a quota:
  in a domain with a budget every new mailbox needs a quota, and they cannot remove one. It
  does not bind server admins, who see a warning. Existing mailboxes without a quota stay
  unlimited and do not count; the domain page names them. The worker checks the budget
  itself while it holds the quota file, so two requests at once cannot overrun it together.
- **Overview:** "Postfächer fast voll" and "Domains über Budget", each a link; the domain
  list shows usage and budget and has a storage filter (`?storage=full|over`), the mailbox
  list `?filter=unlimited|full`.
- **Audit:** `domain.budget_set`, `mailbox.quota_set`, `mailbox.quota_remove`, each with the
  old and the new value.

## Back to 0.2.0

Portal 0.2.0 does not start on a database at schema version 3. Before going back, stop the
portal 0.3.0 and run, in its image, with the same `/data` volume:

```sh
docker run --rm -v <data volume>:/data mailadmin-portal:0.3.0 node dist/src/cli/db-back-to-v2.js
# or in a compose project, with the portal stopped:
docker compose run --rm --no-deps <portal service> node dist/src/cli/db-back-to-v2.js
```

(`npm run db:back-to-v2` in `packages/portal` runs the same file.) It sets the schema
version to 2, removes the entry of migration 3 from `schema_migrations`, **keeps** both new
tables (`domain_storage`, `mailbox_signin_grants`) and the budgets, **deletes every release**
(the rows of `mailbox_signin_grants`) and **ends every admin session begun with the mailbox
password**; it prints what it did with the counts and exits 0. It refuses with exit code 1
and changes nothing when there is no database or it is not at version 3. Then 0.2.0 starts;
a later 0.3.0 takes the database to version 3 again and finds its tables, without releases:
a server admin releases again. Why the releases go: 0.2.0 knows no release, so it offers
"forgot password" and the recovery address for every mailbox; a password set that way under
0.2.0 must not become an admin key on the way forward. The timestamp rule would not catch
it, since no role changes.

## Mail apps

**`/setup`** needs no session; its one form (the Apple profile) carries a CSRF token like
`/forgot`, so the page opens an anonymous session for it.

**Apple profile** (`POST /setup/apple`):

- the address is trimmed and lower-cased, must pass `isSafeAddress` and its domain must be
  on this server (`domains.list` as actor `system`). Whether the mailbox exists is neither
  checked nor said: every refusal (unknown domain, malformed address, a name longer than 100
  characters, counted as code points, or with control characters, U+FFFE, U+FFFF or the bidi
  controls U+202A–202E and U+2066–2069) gives the same message with status 200, and none of
  these characters is echoed into the form;
- the answer is a `.mobileconfig` with one `com.apple.mail.managed` payload: IMAP from the
  first `CLIENT_IMAP` entry, SMTP from the first `CLIENT_SMTP` entry, the whole address as
  user name, no password. Identifiers and UUIDs (version 5) depend only on server and address,
  so loading it again replaces the installed profile;
- `Content-Type: application/x-apple-aspen-config`, `Content-Disposition: attachment`,
  `Cache-Control: no-store`, no cookie;
- **signing:** with `APPLE_PROFILE_SIGNING=auto` and a worker status that says signing is
  possible, the worker signs it (`profile.sign`). Its answer goes out only when it is a
  signature of this profile: base64 of DER that starts with `0x30` and holds the profile's own
  bytes (the signature is not detached). Anything else, and any failure, sends the unsigned
  profile and logs one `warn` line (`apple profile sent unsigned`, with the error code, never
  the address; the worker client's own line stays at `debug`);
- **signing as a whole** is limited to **60 profiles a minute** across all clients
  (`SIGN_PER_MINUTE` in `src/setup/settings.ts`, a constant, no variable): each signature is an
  openssl run inside the mail server container, and the per-client limit does not bound many
  clients. Beyond it a profile goes out unsigned, with one `warn` line a minute at most
  (`reason: "sign_limit"`);
- **what `/setup` says:** the signer by the name the worker reported; "not signed" when the
  profile goes out unsigned (`off`, the worker cannot sign, or its status cannot be read);
  nothing about a signer when the worker can sign but reports no signer. A failed sign drops the
  cached status, so the page claims nothing until a fresh status says signing is possible. The
  status read waits at most 1.5 s, and a failed read is not repeated for 30 s. A request
  refused by the limit (429) asks the worker nothing. The page never promises that a device
  shows the profile as verified: that was not tried on a device;
- the worker down and no domain list cached yet: status 503 with "try again later" on `/setup`.

**Autoconfig and autodiscover**, outside the page pipeline, no session,
no cookie, `Cache-Control: no-store`:

| Request | Domain | Answer |
|---|---|---|
| `GET /mail/config-v1.1.xml`, `GET /.well-known/autoconfig/mail/config-v1.1.xml` | of `emailaddress` when given and not empty, else the Host (lower case, without a trailing dot) without a leading `autoconfig.` | 200 `text/xml` (Mozilla clientConfig 1.1: every IMAP, POP3 and SMTP entry, user name `%EMAILADDRESS%`, `password-cleartext`), 404 when not hosted or the address is malformed, 503 when the worker is down and nothing is cached |
| `POST /autodiscover/autodiscover.xml` (any case) | of `<EMailAddress>` in the body (fixed pattern, no XML parser), at most 10 240 bytes (413 above) | 200 `text/xml` (POX: IMAP, POP3 when offered, SMTP; the first entry of each), otherwise 404; `GET` is 405 |

- These paths and `/healthz` answer under **any host name**. Every other request under a host
  name that is not `PUBLIC_URL`'s gets a plain `404` before any session is read, without
  `Set-Cookie`. The reverse proxy must pass the original `Host` on.
- Under a foreign host every answer is plain text or XML, a `500` too, and carries no
  `Strict-Transport-Security` and no `Cross-Origin-Resource-Policy`: that host name belongs to
  the customer.
- The domain list and the signing status are cached for 300 s; parallel requests share one
  worker call. A failed refresh of the domain list keeps the last list; a failed read of the
  signing status counts as "not signed" for 30 s.
- The new Outlook does not read autodiscover for other servers; `/setup` covers it.

**DNS tab, "Automatische Einrichtung (optional)":** `autoconfig.<domain>` CNAME to the portal's
host, `_autodiscover._tcp.<domain>` SRV `0 0 443 <portal host>.`, `_imaps._tcp.<domain>` SRV to
the first `tls` IMAP entry, `_pop3s._tcp.<domain>` (only with a `tls` POP3 entry) and
`_submissions._tcp.<domain>` to the first `tls` SMTP entry, each at `MAIL_SERVER_NAME`. Read
with every DNS check where the domain's mail runs here; shown neutral as "vorhanden", "fehlt"
or "weicht ab" (with the value found), or "nicht geprüft" for the group when DNS did not
answer. They never count as an error. An autoconfig host per domain needs a proxy host with a
certificate for that name.

## Mail delivery

The portal sends six kinds of mail. Each one has the name the audit entry uses:

- `reset_link`: the forgot-password link, to the recovery address;
- `admin_link`: an admin's set-password link, to the recovery address;
- `recovery_confirm`: the confirmation link for a new recovery address, to that address;
- `password_notice`: "your password was changed", to the mailbox and to its recovery address;
- `recovery_notice`: "your recovery address changed", to the mailbox;
- `admin_invite`: how to sign in, to a newly added admin.

How a mail is sent:

- **The request never waits for it.** Each mail goes to an in-memory outbox and is sent in
  the background. The answer and its timing stay the same whether a mail goes out, waits or
  fails: forgot password still answers after `LOGIN_MIN_RESPONSE_MS`, with the same page.
- **Retries.** One attempt at once, then one more after each delay in
  `MAIL_RETRY_DELAYS_SECONDS`. With the default `5,15,45` that is four attempts over about
  a minute: long enough for the Dovecot reload after an account change, or a mail server
  restart. Every attempt opens a new connection, with the 15 s connect timeout.
- **What is retried:** timeouts, refused, reset or dropped connections (at any stage), TLS
  handshake errors, and any SMTP 4xx reply. An SMTP 5xx reply (refused login, rejected
  recipient) is permanent and fails at once.
- **At most 200 mails** wait for a retry. Beyond that, a mail whose attempt fails is not
  queued; it fails at once (log line `mail retry queue full`).
- **Shutdown:** attempts under way finish. Mails waiting for a retry are dropped, and their
  number is logged (`mail retries dropped at shutdown`). The outbox is not persisted.
- **Logs:** each failed attempt logs `mail not sent` (warn), with its codes, never the
  server's reply text. A success after a retry logs `mail sent after retry` (info), with the
  attempt number.
- **A final failure** (the last attempt, a 5xx, or a full queue) logs `mail failed` (error).
  It also writes one audit entry:
  - action `mail.failed`, outcome `failed`, role `system`, no actor;
  - target: the mailbox or admin the mail was about, so the domain filter finds it;
  - detail, for example `kind=reset_link to=c…e@e…e.test attempts=4 error=timeout`:
    - a recovery address is masked as everywhere else; a mailbox of this server and an
      admin address are shown in full;
    - `error` is `timeout`, `connection`, `smtp-4xx` or `smtp-5xx`;
    - ` queue=full` is added when the queue was full.
  - Never a link, token, password or the SMTP password.
- **In the Protokoll page**, the action filter always offers `mail.failed`, even before the
  first one. An admin can check for lost mails at any time.
- Pages that say a mail "is on its way" keep that wording. With retries it is true in the
  common case, and the audit entry covers the rest.

## Roles

| Role | Who | Gets |
|---|---|---|
| `public` | anyone | start page, forgot/reset, mailbox sign-in, recovery confirmation, admin sign-in, mail app setup (`/setup`, Apple profile, autoconfig, autodiscover) |
| `mailbox` | signed in with the mailbox password | own password and recovery address |
| `domain_admin` | address listed for one or more domains | mailboxes, aliases, catch-all, trash (view), DNS and DKIM view of those domains |
| `server_admin` | address listed as server admin | everything |

- Rights are read from the database on **every** request, never from the session: removing an
  admin takes effect at their next click.
- A signed-in person with no entry sees "no access" (403) and can sign out.
- **Protected addresses**: an address that is a server or domain admin, and since 0.3.0 every
  address of `BOOTSTRAP_SERVER_ADMINS` in every mode (also after its removal from the server
  admins: the next start adds it again), can be changed only by a server admin (password,
  link, recovery, quota, deactivate, delete, receiving switch, alias lines). A domain admin
  gets 403 and the worker is not called.
- Before every worker call the portal runs `checkScope` from the contract with the same actor
  object it then sends; the worker checks again.
- The portal creates no account in the sign-in stack. Each person signs in there with exactly
  the listed address; MFA is set up in their account at the sign-in service (the note
  `admins-mfa` is not shown with `ADMIN_SIGNIN=off`).
- A server admin releases the sign-in with the mailbox password per address
  ([Admin sign-in](#sign-in-with-the-mailbox-password-admin_mailbox_signinon)); a domain
  admin can release neither themselves nor others.

## What is lost if the database is lost

`/data/mailadmin.sqlite` holds only portal state; mailboxes, aliases, DKIM keys and fail2ban
live on the mail server. Lost would be:

- the admin lists (`server_admins`, `domain_admins`). `BOOTSTRAP_SERVER_ADMINS` brings the
  server admins back at the next start; domain admins must be added again;
- recovery addresses of mailboxes (`recovery_contacts`): owners must set them again;
- portal-only domains and mailbox limits (`domains`);
- domain budgets (`domain_storage`) and releases of the sign-in with the mailbox password
  (`mailbox_signin_grants`), since 0.3.0. The quotas themselves live on the mail server;
- open reset/admin/confirm links (`links`), sessions, rate-limit counters (everyone signs in again);
- the audit log (`audit`), stored DNS check results (`dns_results`), fail2ban exception notes
  (`fail2ban_notes`).

Back it up with the `/data` volume (SQLite in WAL mode: copy while stopped, or use
`sqlite3 .backup`).

## Runtime dependencies

| Package | Why |
|---|---|
| `express` 5 | routing, url-encoded form parsing and static assets with a small, well-known surface |
| `nodemailer` | SMTP with STARTTLS, a checked server name and an optional CA for the portal's mails |
| `@mailadmin/contract` (local) | the binding task names, types, validators and `checkScope` shared with the worker |
| `@saas-stack/oidc` (vendored) | the stack's sign-in (discovery, PKCE, nonce, ID-token validation, app registration), used as it is |

Everything else is Node itself: `node:sqlite` (database), `node:dns` (DNS check, injected
resolver), `node:crypto` (tokens, hashes), `node:test` (tests). No other dependency.

**`assets/common-passwords.txt`** (3,000 entries, refused as new passwords): from SecLists by
Daniel Miessler and contributors, MIT licence,
`Passwords/Common-Credentials/xato-net-10-million-passwords-1000000.txt`, fetched 2026-11-25;
lower-cased, 12–64 printable ASCII characters, the first 3,000 distinct entries in frequency
order. The file header repeats this.

## Security in short

- the public forms answer the same way and take at least `LOGIN_MIN_RESPONSE_MS`, whether the
  address exists or not;
- links are random 256-bit tokens stored only as SHA-256 hashes, single-use, with a TTL; a GET
  on a link shows a page with a button, only the POST uses it;
- CSRF token on every POST, checked after an origin check: `Origin` equal to `PUBLIC_URL`
  passes; the literal `Origin: null` (what every browser sends on a form POST under
  `Referrer-Policy: no-referrer`) passes only with `Sec-Fetch-Site: same-origin` or without
  `Sec-Fetch-Site`; any other `Origin` is refused; without `Origin`, `Sec-Fetch-Site` must be
  absent, `same-origin` or `none`. `same-site` is always refused (Roundcube is a sibling
  host). Strict CSP with a per-request nonce;
  session cookie `__Host-mailadmin` (`Secure; HttpOnly; SameSite=Lax; Path=/`);
- request logs carry the route pattern (`/reset/:token`), never the URL; the logger also
  redacts fields named like secrets;
- the public pages do not need the sign-in stack: if it is down, self-service works and the
  admin sign-in says so; registration retries in the background (mode `stack` only);
- the admin sign-in with the mailbox password shares the counters of `/mailbox/login`, takes
  at least `LOGIN_MIN_RESPONSE_MS`, and counts only while released; a released mailbox has
  no reset link and no recovery address ([Admin sign-in](#admin-sign-in));
- `OIDC_CLIENT_SECRET` and mailbox passwords never reach a log line, an audit entry or a page.

## Route manifest

`npm run routes` prints it with `params` and `csrf`; the rights tests walk it.

| Method | Path | Minimum role |
|---|---|---|
| GET | `/healthz` | public |
| GET | `/assets/*` | public |
| GET | `/mail/config-v1.1.xml`, `/.well-known/autoconfig/mail/config-v1.1.xml` | public, any host, no CSRF |
| POST | `/autodiscover/autodiscover.xml` | public, any host, no CSRF (the only POST without) |
| GET | `/` | public |
| GET | `/setup` | public |
| POST | `/setup/apple` | public |
| GET, POST | `/forgot` | public |
| GET, POST | `/reset/:token` | public |
| GET, POST | `/mailbox/login` | public |
| GET | `/mailbox` | mailbox |
| POST | `/mailbox/password` | mailbox |
| POST | `/mailbox/recovery` | mailbox |
| POST | `/mailbox/logout` | public |
| GET, POST | `/recovery/confirm/:token` | public |
| GET | `/admin/login` | public |
| POST | `/admin/login` | public (since 0.3.0; the mailbox password; 404 while `ADMIN_MAILBOX_SIGNIN` is off) |
| GET | `/admin/login/service` | public (since 0.3.0; starts the sign-in service; 404 with `ADMIN_SIGNIN=off`) |
| GET | `/admin/callback` | public |
| POST | `/admin/logout` | public |
| GET | `/admin` | domain_admin |
| GET | `/admin/domains` | domain_admin |
| POST | `/admin/domains` | server_admin |
| GET | `/admin/domains/:domain` | domain_admin |
| POST | `/admin/domains/:domain/limit` | server_admin |
| POST | `/admin/domains/:domain/budget` | server_admin (since 0.3.0) |
| GET | `/admin/domains/:domain/dns` | domain_admin |
| POST | `/admin/domains/:domain/dns/check` | domain_admin |
| GET | `/admin/domains/:domain/dkim` | domain_admin |
| POST | `/admin/domains/:domain/dkim/create` · `/discard` · `/switch` | server_admin |
| GET, POST | `/admin/domains/:domain/mailboxes` | domain_admin |
| GET | `/admin/domains/:domain/mailboxes/:address` | domain_admin |
| POST | `/admin/domains/:domain/mailboxes/:address/password` · `/link` · `/recovery` | domain_admin |
| POST | `/admin/domains/:domain/mailboxes/:address/quota` · `/quota/remove` | domain_admin (since 0.3.0) |
| POST | `/admin/domains/:domain/mailboxes/:address/receive` | domain_admin |
| GET, POST | `/admin/domains/:domain/mailboxes/:address/send-only` | domain_admin |
| GET, POST | `/admin/domains/:domain/mailboxes/:address/deactivate` | domain_admin |
| POST | `/admin/domains/:domain/mailboxes/:address/reactivate` | domain_admin |
| GET, POST | `/admin/domains/:domain/mailboxes/:address/delete` | domain_admin |
| GET | `/admin/domains/:domain/aliases` | domain_admin |
| POST | `/admin/domains/:domain/aliases/add` · `/remove` | domain_admin |
| GET | `/admin/domains/:domain/trash` | domain_admin |
| POST | `/admin/domains/:domain/trash/:id/restore` | server_admin |
| GET | `/admin/fail2ban` | server_admin |
| POST | `/admin/fail2ban/unban` | server_admin |
| GET, POST | `/admin/fail2ban/ignores` | server_admin |
| GET, POST | `/admin/fail2ban/settings` | server_admin |
| POST | `/admin/fail2ban/settings/reset` | server_admin |
| POST | `/admin/fail2ban/ignores/remove` | server_admin |
| GET | `/admin/admins` | server_admin |
| POST | `/admin/admins/server` · `/server/remove` · `/domain` · `/domain/remove` | server_admin |
| GET, POST | `/admin/admins/mailbox-signin` (`?email=` on GET) | server_admin (since 0.3.0; 404 while `ADMIN_MAILBOX_SIGNIN` is off) |
| POST | `/admin/admins/mailbox-signin/remove` | server_admin (since 0.3.0; also while the switch is off; 404 when there is no release to take back) |
| GET | `/admin/audit` | server_admin |

## `data-testid` list

Every form, action button, status badge and flash message has one. Placeholders:
`<addr>` mailbox address, `<alias>`/`<target>` alias line, `<domain>`, `<email>` admin
address, `<ip>` IP or network, `<jail>`, `<id>` trash id or audit row id, `<n>` page number,
`<check>` `mx|spf|dkim|dmarc`, `<level>` `green|yellow|red|info`, `<slot>` `active|pending`,
`<code>` the form's error code (below), `<CODE>` a worker error code (`WORKER_UNREACHABLE`,
`MAILSERVER_UNAVAILABLE`, `READ_ONLY`, …).

**Every page.** `brand`, `lang-de`, `lang-en`, `nav-overview`, `nav-domains`, `nav-fail2ban`,
`nav-admins`, `nav-audit`, `admin-logout-form`, `mailbox-logout-form`, `logout-button`,
`busy-status` (the status line that says "Sending …" while a form is busy), `footer-operator`
(only with `OPERATOR_NAME`);
messages `error-400`, `error-403`, `error-404`, `error-500`, `error-csrf`, `back-home`.

**Start and self-service** (`/`, `/forgot`, `/reset/:token`, `/mailbox…`, `/recovery/confirm/:token`).
`start-ways`, `start-forgot`, `start-mailbox-login`, `start-admin-login`, `start-setup`,
`start-setup-apple`, `start-webmail` (only with `WEBMAIL_URL`); `forgot-form`,
`forgot-address`, `forgot-submit`, `forgot-sent`; `reset-mailbox`, `reset-form`, `reset-submit`,
`reset-done`, `reset-failed`, `reset-again`, `reset-unknown`, `reset-unknown-login`,
`reset-unknown-forgot`, `link-invalid`, `link-invalid-forgot`, `readonly-notice`;
`password-new`, `password-again`, `password-error-<code>`; `mailbox-login-form`,
`mailbox-login-address`, `mailbox-login-password`, `mailbox-login-submit`,
`mailbox-login-forgot`, `login-unavailable`, `login-failed`; `mailbox-signed-in`,
`password-form`, `password-submit`, `recovery-current`, `recovery-pending`,
`badge-recovery-pending`, `recovery-form`, `recovery-address`, `recovery-error-<code>`,
`recovery-submit`; `recovery-confirm-form`, `recovery-confirm-submit`, `recovery-confirmed`;
flashes `flash-password-changed`, `flash-password-failed`, `flash-password-unknown`,
`flash-recovery-pending`. Since 0.3.0: `mailbox-usage` (the bar), `mailbox-usage-text`,
`mailbox-usage-nolimit`; `recovery-blocked` (instead of the recovery form while the mailbox's
admin sign-in is released), `recovery-error-blocked`.

**Mail app setup** (`/setup`). `setup-account`, `setup-forgot`, `setup-webmail` (only with
`WEBMAIL_URL`), `setup-apple` (the section, `id="apple"`), `setup-apple-signed` or
`setup-apple-unsigned`, `setup-apple-form`, `setup-apple-address`, `setup-apple-name`,
`setup-apple-submit`, `setup-apple-after`, after a POST without a profile `setup-apple-refused`,
`setup-apple-later` (503) or `setup-limited` (429); `setup-other` (Thunderbird note);
`setup-<service>` per offered service (`imap`, `pop3`, `smtp`, `sieve`), `setup-<service>-<port>`
per entry, `setup-<service>-recommended` on the first.

**Admin sign-in and overview** (`/admin…`). `signin-unavailable`, `signin-failed`,
`signin-again`, `no-access`, `no-access-logout-form`, `no-access-logout`; since 0.3.0
`admin-not-set-up` (both switches off), `admin-login-service` (the service's button) or
`admin-login-service-unavailable`, `admin-login-or`, `admin-login-form`,
`admin-login-address`, `admin-login-password`, `admin-login-submit`, `admin-login-failed`,
`admin-login-unavailable`, `no-access-no-role` and `no-access-not-released` (inside
`no-access`, after a right mailbox password), `status-signin-ways`, `status-way-service`,
`status-way-mailbox`, `status-quota`, `badge-quota-on|off|unknown`; `signed-in-as`,
`server-status`, `portal-status` (instead of `server-status` while the worker is unreachable:
only the portal version), `version-portal`, `version-worker`, `version-mailserver`,
`badge-mailserver`, `badge-readonly`, `worker-unreachable`, `home-counters`, `counter-dns-red`,
`counter-dns-yellow`, `counter-bans` (server admins only), `counter-nearly-full`,
`counter-over-budget` (since 0.3.0), each with `data-state`
`zero|attention|unavailable`, `home-domain-list`, `domain-link-<domain>`, `home-domains`, `home-fail2ban`, `home-admins`,
`home-audit`; on every domain page `readonly-banner`, `unreachable-banner`, `crumb-domains`,
`crumb-domain`, `tab-overview`, `tab-mailboxes`, `tab-aliases`, `tab-trash`, `tab-dns`,
`tab-dkim`, `worker-error-<CODE>`.

**Domains, DNS, DKIM.** `domain-filter-form`, `domain-filter-q`, `domain-filter-dns` (values
`red|yellow|green|elsewhere|missing|none`), `domain-filter-submit`, `domain-filter-clear`,
`domain-count`, `domains-none-match`, `domain-list`, `domains-empty`, `domain-row-<domain>`,
`domain-counts-<domain>`, `domain-portal-only-<domain>`, `dns-light-<domain>-<level>`
(`info` = mail runs elsewhere), `dns-light-<domain>-missing` (not in public DNS),
`dns-light-<domain>-none`, `domain-add-panel`, `domain-add-form`, `domain-add-name`,
`domain-add-submit`, `domain-add-error-<code>`; `domain-facts`, `domain-mailboxes`,
`domain-limit`, `domain-admins`, `limit-panel`, `limit-form`, `limit-input`, `limit-submit`,
`limit-error-<code>`; since 0.3.0 in the list `domain-filter-storage` (values `full|over`),
`domain-storage-<domain>`, `domain-over-budget-<domain>`, `domain-nearly-full-<domain>`, on
the domain page `storage-block`, `storage-used`, `storage-used-meter`, `storage-budget`,
`storage-assigned`, `storage-assigned-meter`, `storage-left`, `storage-over`,
`storage-unlimited`, `storage-unlimited-link`, `budget-panel`, `budget-form`, `budget-size`,
`budget-unit`, `budget-submit`, `budget-error-<code>`, flashes `flash-budget-set`,
`flash-budget-cleared`, `flash-budget-below-assigned`; `dns-check-form`, `dns-check-submit`, `dns-checked`, `dns-unchecked`,
`dns-not-here`, `dns-missing`, `dns-records`, `level-<check>-<level>` (for a domain whose mail
runs elsewhere or that is missing from public DNS the element also has `data-rated="no"` and
shows "nicht bewertet"; the suffix stays the computed level), `answered-<check>`, `record-<check>`,
`record-value-<check>`; the optional group `dns-setup` (absent where mail runs elsewhere or the
domain is missing from public DNS), `setup-records`, `setup-record-<kind>`, `setup-value-<kind>`,
`setup-state-<kind>-<state>` (`<kind>` `autoconfig|autodiscover|imaps|pop3s|submissions`,
`<state>` `present|missing|differs`, always `badge-muted`), `setup-unchecked`; `dkim-active`, `dkim-unsigned`, `dkim-pending`, `dkim-no-pending`,
`dkim-retired`, `dkim-retired-<selector>`, `dkim-removable-<selector>`, `dkim-oneline-<slot>`,
`dkim-split`, `dkim-split-pending`, `dkim-check-<slot>`, `dkim-create-form`/`-submit`,
`dkim-discard-form`/`-submit`, `dkim-switch-form`/`-submit`, `switch-refused`,
`switch-rolled-back`, `switch-no-pending`; flashes `flash-domain-added`, `flash-limit`,
`flash-dns-checked`, `flash-dkim-created`, `flash-dkim-discarded`, `flash-switched`,
`flash-worker-error-<CODE>`.

**Mailboxes.** List: `mailbox-list`, `mailboxes-empty`, `mailbox-counts`, `mailbox-limit`,
`mailbox-row-<addr>`, `mailbox-link-<addr>`, `badge-active-<addr>`, `badge-deactivated-<addr>`,
`badge-recovery-yes-<addr>`, `badge-recovery-no-<addr>`, `badge-protected-<addr>`,
`delivery-copy-<addr>`; create `create-panel`, `create-form`, `create-local`, `mode-link`,
`mode-password`, `create-delivery` (fieldset), `create-delivery-own`,
`create-delivery-sendonly`, `create-submit`, `create-error-<code>`. Since 0.3.0: list
`mailbox-filter-<filter>` (`unlimited|full`), `mailbox-filter-clear`, `quota-usage-<addr>`,
`badge-nearly-full-<addr>`, `badge-full-<addr>`; create `create-size`, `create-unit`,
`create-size-required` or `create-size-optional` (the hint), flash `flash-created-over-budget`;
detail `mailbox-quota`, `badge-nearly-full`, `badge-full`, `quota-panel`, `quota-hint-full`,
`quota-budget-note`, `quota-deactivated-note`, `quota-form`, `quota-size`, `quota-unit`,
`quota-submit`, `quota-remove-form`, `quota-remove-submit`, `quota-error-<code>` (also
`size_ambiguous`: "50.000" or "1,024", a separator with exactly three digits
after it, unless the whole part is 0; the same `budget-error-size_ambiguous`), flashes
`flash-quota-set`, `flash-quota-removed`, `flash-quota-over-budget`; `admin-recovery-blocked`
(instead of the recovery form, and no `link-send`, while the admin sign-in is released).
Detail (same badges
without the `-<addr>` suffix): `mailbox-facts`, `mailbox-recovery`, `protected-note`,
`delivery-own`, `admin-password-panel`, `admin-password-form`, `admin-password-submit`,
`admin-link-form-panel`, `admin-link-form`, `link-send`, `admin-link-submit`, while the
mailbox is released `admin-link-blocked` instead of the form and `link-error-blocked` for a
POST,
`admin-link-panel`, `admin-link`, `admin-link-sent`, `admin-recovery-panel`,
`admin-recovery-form`, `admin-recovery-address`, `admin-recovery-submit`, `state-panel`,
`deactivate-link`, `reactivate-form`, `reactivate-submit`, `delete-link`,
`<form>-error-<code>`, `back-to-mailbox`. Dialogs: `deactivate-form`, `deactivate-submit`,
`delete-form`, `delete-confirm`, `delete-submit`, `confirm-cancel`, `deactivate-what`,
`delete-what`, `pointing-aliases`, `pointing-<alias>`, `pointing-none`, `pointing-foreign`,
`deactivate-catchall`, `delete-catchall`, `deactivate-catchall-target`,
`delete-catchall-target`, `alias-login-foreign-password` (in the deactivate dialog of the
login's target). Flashes: `flash-created`, `flash-password-set`, `flash-recovery-set`,
`flash-reactivated`, `flash-deactivated`, `flash-deleted`.

**Receiving under a catch-all (F5, send-only).** Inside a row (`mailbox-row-<addr>`) or on the
detail page: `mailbox-redirected` (neutral badge "Nur zum Senden – Eingang geht an …" /
"Send-only – incoming mail goes to …"), `mailbox-receiving` ("Empfängt eigene Post"),
`mailbox-make-receiving` (form) with `mailbox-make-receiving-submit`, `mailbox-make-sendonly`
(link to the confirmation), `mailbox-forward-only` (neutral note: forward without a copy).
Confirmation page: `sendonly-what`, `sendonly-target`, `sendonly-form`, `sendonly-submit`,
`sendonly-not-possible`, `sendonly-error-<code>`. After create: `create-receiving-failed`
(the mailbox exists as send-only for now; carries the switch). Banner `catchall-banner`,
`catchall-sendonly` (list), `catchall-sendonly-<addr>`, `catchall-sendonly-none`; flashes
`flash-made-receiving`, `flash-made-sendonly`, error `receive-error-<code>`.

**Leftover mail directory.** `error-conflict-maildir`: on create and on restore from the
trash, when the worker answers CONFLICT with `details.conflict = 'maildir'` ("Für diese
Adresse liegen noch alte Maildaten auf dem Server. Der Server-Admin muss sie zuerst
wegräumen."). Any other CONFLICT keeps `worker-error-CONFLICT`.

**Aliases.** `alias-list`, `aliases-empty`, `alias-row-<alias>`, `alias-kind-<kind>-<alias>`,
`forward-no-copy-<alias>` (neutral note), `dangling-<alias>-<target>`, `target-redirected-<alias>-<target>`
(neutral: the target forwards on), `alias-remove-form-<alias>-<target>`,
`alias-remove-<alias>-<target>`, `alias-login-foreign-password` (inside `alias-row-<alias>`:
F11, red), `aliases-login-note` (calm note: aliases are login names), `alias-add-panel`,
`alias-add-form`, `alias-local`, `alias-target`, `alias-add-submit`, `alias-error-<code>`,
`catchall-panel`, `catchall-form`, `catchall-target`, `catchall-submit`,
`catchall-add-sendonly`, `catchall-add-sendonly-<addr>`, `catchall-add-sendonly-none` (no
catch-all yet, or one that leaves nobody send-only), `catchall-add-existing` (a catch-all
exists: one sentence pointing to the send-only list in `catchall-banner`);
flashes `flash-alias-added`, `flash-alias-removed`.

**Trash.** `trash-list`, `trash-empty`, `trash-ask`, `trash-row-<id>`, `trash-purge-<id>`,
`restore-open-<id>`, `restore-form-<id>`, `restore-submit-<id>`, `restore-error-<code>`,
`flash-restored`.

**Fail2ban** (`/admin/fail2ban…`). `ban-filter-form`, `filter-<key>`, `filter-error-<key>`,
`filter-submit`, `filter-clear`, `ban-total`, `ban-list`, `bans-empty`, `ban-<ip>`,
`ban-jail-<ip>-<jail>`, `ban-logins-<ip>`, `ban-lines-open-<ip>`, `unban-open-<ip>`,
`unban-form-<ip>`, `unban-mode-<mode>`, `unban-note`, `unban-submit-<ip>`,
`unban-error-<code>`, `pager`, `pager-current`, `pager-page-<n>`, `ignores-link`;
exceptions `crumb-fail2ban`, `ignores-runtime`, `ignore-runtime-<ip>`, `ignores-permanent`,
`ignore-permanent-<ip>`, `ignore-note-<ip>`, `ignore-remove-<scope>-<ip>`,
`ignore-remove-submit-<scope>-<ip>`, `remove-error-<code>`, `ignore-add-form`, `ignore-ip`,
`ignore-note`, `ignore-add-submit`, `ignore-error-<code>`; flashes `flash-unbanned`,
`flash-ignore-added`, `flash-ignore-removed`. Thresholds (`/admin/fail2ban/settings`):
`f2b-settings-link` (on the ban list), `f2b-common-maxretry`, `f2b-common-findtime`,
`f2b-common-bantime`, `f2b-common-signins`, `f2b-image`, `f2b-customized` or
`f2b-not-customized`, `f2b-jail-<jail>`, `f2b-jail-<jail>-maxretry|findtime|bantime`,
`f2b-jail-own-<jail>`, `f2b-jail-unsync-<jail>`, `f2b-unsync-banner`, `f2b-settings-form`,
`f2b-maxretry`, `f2b-findtime`, `f2b-findtime-unit`, `f2b-bantime`, `f2b-bantime-unit`,
`f2b-signins-hint`, `f2b-bantime-current` (current bans move with a changed ban duration),
`f2b-error-<field>` (`maxRetry|findTime|banTime`), `f2b-settings-submit`, `f2b-reset-form`,
`f2b-reset-current`, `f2b-reset-submit`; flashes `flash-f2b-saved`, `flash-f2b-reset`.

**Admins** (`/admin/admins`). `admins-mfa`, `server-admins`, `server-admin-row-<email>`,
`server-admin-remove-<email>` (+ `-submit`), `server-admin-add-form`, `server-admin-email`,
`server-admin-invite`, `server-admin-add-submit`, `domain-admins`, `domain-admins-empty`,
`domain-admin-group-<domain>`, `domain-admin-row-<domain>-<email>`,
`domain-admin-remove-<domain>-<email>` (+ `-submit`), `domain-admin-add-form`,
`domain-admin-email`, `domain-admin-domain`, `domain-admin-invite`, `domain-admin-add-submit`,
`admins-error-<code>` (`email`, `exists`, `last`, `not_found`, `domain`, `domain_unknown`);
flashes `flash-admin-added`, `flash-admin-removed`. Since 0.3.0, with `ADMIN_MAILBOX_SIGNIN=on`
(with it off only while a release row exists, then with `mailbox-signin-off`, the rows of the
releases and no `mailbox-signin-grant-<email>`):
section `mailbox-signin`, `mailbox-signin-row-<email>`, `mailbox-signin-state-<email>` (its
`data-state` `released|not_released|stale|bootstrap|no_mailbox|no_role`),
`mailbox-signin-grant-<email>` (link to the dialog), `mailbox-signin-remove-<email>`
(+ `-submit`); dialog `mailbox-signin-dialog`, `mailbox-signin-form`,
`mailbox-signin-mode-new`, `mailbox-signin-mode-keep`, `password-new`, `password-again`,
`mailbox-signin-submit`, `mailbox-signin-cancel`, `mailbox-signin-error-<code>` (`mode`,
`no_role`, `no_mailbox`, `deactivated`, `bootstrap`, `email`); flashes
`flash-mailbox-signin-granted`, `flash-mailbox-signin-revoked`.

**Audit log** (`/admin/audit`). `audit-filter-form`, `audit-filter-from`, `audit-filter-to`,
`audit-filter-actor`, `audit-filter-domain`, `audit-filter-action`, `audit-filter-submit`,
`audit-filter-clear`, `filter-error-<key>`, `audit-total`, `audit-list`, `audit-empty`,
`audit-row-<id>`, `audit-action-<id>` (the readable name, the code in its `title`; an unknown
code is shown as it is), `audit-outcome-<outcome>` (`ok`, `refused`, `failed`, …),
`audit-role-<id>` (absent when the entry has no role), `audit-detail-<id>` (labelled parts),
`audit-detail-raw-<id>` (instead, when the detail cannot be read), `audit-raw-<id>` (the
`<details>` with code, outcome and detail as recorded), `pager`, `pager-current`,
`pager-page-<n>`. The action filter's option values are the codes, the labels the names.

**Form error codes** (`<form>-error-<code>`): `local`, `limit`, `confirm`, `deactivated`,
`not_found`, `invalid`, `self`, `target`, `alias`, `delivery` (no receiving choice in a
catch-all domain), `not_switchable`, since 0.3.0 `blocked` (recovery while released) and the
size codes `size_empty`, `size_not_a_number`, `size_not_whole_mb`, `size_too_small`,
`size_too_large`, `size_unit`, and the worker's quota refusals `budget`, `usage`,
`quota_required`, `quota_off`; plus the password policy codes on `password-error-<code>`.
