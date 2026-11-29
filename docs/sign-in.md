---
title: Admin sign-in
nav_order: 4
---

# Admin sign-in

This page is about how server admins and domain admins sign in. Mailbox owners need no
account: they sign in with their mailbox password or use a link, see
[Domains, mailboxes and aliases](domains-and-mailboxes.md#what-a-mailbox-owner-can-do).

Who is an admin is stored in the portal's database, by mail address. The sign-in only
proves that somebody holds an address. The roles are read from the database on every
request, so a removed admin loses access at their next click.

## Two switches

| Setting | Values | Meaning |
|---|---|---|
| `ADMIN_SIGNIN` | `oidc`, `stack`, `off`. Required, no default | The sign-in service: any OpenID Connect provider, the sign-in of the IT-Trail SaaS Stack, or none |
| `ADMIN_MAILBOX_SIGNIN` | `off` (default), `on` | Admins may sign in with the password of their own mailbox, each address only after a server admin released it |

The portal does not start without `ADMIN_SIGNIN`. So no installation gets a sign-in by
accident.

## The four combinations

| `ADMIN_SIGNIN` | `ADMIN_MAILBOX_SIGNIN` | What `/admin/login` shows | Who gets in |
|---|---|---|---|
| `oidc` or `stack` | `off` | The redirect to the sign-in service | Every address with a role, through the service |
| `oidc` or `stack` | `on` | One page with both: the button of the service, below it the form for address and mailbox password | Through the service as before. With the mailbox password only addresses that a server admin released |
| `off` | `on` | The form only | The addresses of `BOOTSTRAP_SERVER_ADMINS`, which count as released, and every address a server admin released |
| `off` | `off` | A page that says the administration is not set up here (status 404), on every address under `/admin` | Nobody. Only the self-service and `/setup` work. The start page has no admin link, and the portal writes one warning into its log at the start |

With a sign-in service and the mailbox switch on, the page shows both ways:

![The sign-in page with both ways: the button of the sign-in service and the form for the mailbox password](assets/screenshots/v03-signin-both-en-1280.png)

With `ADMIN_SIGNIN=off` it shows the form alone. This is the page of the example stack:

![The sign-in page with the form alone: mailbox address and password, and the note that a server admin must have released this way for the address](assets/screenshots/v03-signin-mailbox-en-1280.png)

Which combination to take:

- **You run an OpenID Connect provider** (Keycloak, Dex, Authentik, …): `oidc`, and leave the
  second switch `off`. The provider can ask for a second factor; the portal cannot.
- **You have none:** `off` with `ADMIN_MAILBOX_SIGNIN=on`. This is what the example stack
  uses, because it needs no other service. Read [the limits](#what-this-way-does-not-give-you)
  first.
- **Both** is for an installation with a provider where some admins have no account there.

More facts that hold for every combination:

- A person who signs in and has no role sees a page "no access" and can sign out.
- The overview names the ways that are switched on, and the audit log records with every
  sign-in which way was used.
- A session that began through the sign-in service ends at its next request when
  `ADMIN_SIGNIN` is `off`, or when `OIDC_ISSUER` is no longer the issuer the session began
  with. Switching the service off or changing it signs out everybody who came in through it.
  Sessions that began with a mailbox password go on.
- The first server admins come from `BOOTSTRAP_SERVER_ADMINS`. The portal adds these
  addresses as server admins at every start and never removes them. Server admins add
  further admins on the page "Admins".

## Any OpenID Connect provider (`ADMIN_SIGNIN=oidc`)

### What the provider must offer

- The authorization code flow with PKCE (`S256`).
- A confidential client whose secret travels in the body of the token request
  (`client_secret_post`).
- An ID token signed with RSA or ECDSA (`RS…`, `PS…` or `ES…`) that carries `email` and
  normally `email_verified`.
- A discovery document at `<OIDC_ISSUER>/.well-known/openid-configuration`.

### What to register at the provider

| What | Value |
|---|---|
| Redirect URI | `<PUBLIC_URL>/admin/callback`, for example `https://mailadmin.example.com/admin/callback` |
| Post-logout redirect URI | `<PUBLIC_URL>/`, for example `https://mailadmin.example.com/`. Only needed when the provider has an end-session endpoint |
| Scopes | `openid email profile` (the default of `OIDC_SCOPES`; `openid` and `email` must be among them) |
| Grant | Authorization code only |

### Settings

```yaml
    environment:
      ADMIN_SIGNIN: "oidc"
      OIDC_ISSUER: "https://auth.example.com/realms/main"   # exactly as in the tokens' iss
      OIDC_CLIENT_ID: "mailadmin"
      OIDC_CLIENT_SECRET: "${OIDC_CLIENT_SECRET:?set OIDC_CLIENT_SECRET in the env file}"
      # OIDC_SCOPES: "openid email profile"        # the default
      # OIDC_EMAIL_VERIFIED: "required"            # the default; "ignore" only as described below
      # OIDC_DISCOVERY_URL: "…"                    # only when the portal cannot reach the issuer's public address
      # OIDC_TOKEN_ENDPOINT: "…"
      BOOTSTRAP_SERVER_ADMINS: "anna@example.com"
```

- **The issuer is compared character by character** with the `iss` of the tokens, including
  a slash at the end. If the provider's issuer ends in a slash, `OIDC_ISSUER` must end in one
  too; if not, it must not. The field `issuer` of the provider's discovery document shows the
  right value. This was checked against a provider built for the portal's tests, not against
  a real provider whose issuer ends in a slash.
- The client secret is a secret like `WORKER_TOKEN`. Keep it out of the repository, and out
  of any env file that the mail server's container also reads.
- In this mode the portal neither needs nor reads `PLATFORM_URL`, `APP_KEY` and `APP_ID`.
- A person signs in at the provider with exactly the address that is listed as an admin.
  The portal creates no account at the provider.
- **Sign-out:** the portal sends the browser to the provider's end-session endpoint only when
  the discovery document names one on the issuer's own origin (scheme, host and port).
  Otherwise only the portal's session ends and the browser goes to the start page.

### Example: Keycloak

**Not run in the test stack.** There is no Keycloak in it. The steps follow Keycloak's admin
console and were not checked against a running Keycloak. What the test stack does run is a
stand-in provider with the behaviour that matters here: a fixed client with a secret, and a
discovery document that names an end-session endpoint.

1. In the realm, **Clients → Create client**: type "OpenID Connect", client ID `mailadmin`.
2. **Capability config:** "Client authentication" on, "Standard flow" on, everything else
   off.
3. **Login settings:** "Valid redirect URIs" `https://mailadmin.example.com/admin/callback`,
   "Valid post logout redirect URIs" `https://mailadmin.example.com/`. Leave "Web origins"
   empty.
4. **Advanced → Advanced settings:** "Proof Key for Code Exchange Code Challenge Method"
   `S256`.
5. **Credentials:** "Client Authenticator" "Client Id and Secret". Copy the secret into
   `OIDC_CLIENT_SECRET`.
6. Every admin's user needs "Email verified" on. Otherwise the portal shows "no access".

Then `OIDC_ISSUER: "https://keycloak.example.com/realms/<realm>"`. Keycloak names an
end-session endpoint, so signing out of the portal should also sign out at Keycloak.

### Example: Dex

**Run in the test stack:** Dex v2.46.1 with a static client and static users. The tests
check Dex's discovery document, a whole sign-in, a wrong password, a wrong client secret
([`tests/contract/03-dex.test.ts`](https://github.com/ittrail/docker-mailserver-portal/blob/main/tests/contract/03-dex.test.ts)),
and the portal itself against Dex: a server admin signs in, a person without a role gets "no
access", and sign-out ends the portal's session
([`tests/security/86-oidc.test.ts`](https://github.com/ittrail/docker-mailserver-portal/blob/main/tests/security/86-oidc.test.ts)).

From Dex's `config.yaml`:

```yaml
issuer: https://dex.example.com/dex
staticClients:
  - id: mailadmin
    name: Mailadmin
    secret: "<a long random secret, for example from: openssl rand -hex 32>"
    redirectURIs: ["https://mailadmin.example.com/admin/callback"]
```

Then `OIDC_ISSUER: "https://dex.example.com/dex"` (exactly Dex's `issuer`),
`OIDC_CLIENT_ID: "mailadmin"` and the secret.

- Dex names no end-session endpoint. Signing out ends the portal's session only, and Dex
  needs no post-logout address.
- With its static users (`enablePasswordDB`) Dex sends `email_verified: true`. With another
  connector (LDAP, GitHub, …) check what Dex sends before you rely on it.

### When `OIDC_EMAIL_VERIFIED=ignore` is safe

With the default `required` the portal lets in only ID tokens with `email_verified: true`.
Some providers do not send the claim at all, Microsoft Entra ID for example. For them there
is `ignore`: the portal then takes the address from `email` when the claim is missing. A
token that says `email_verified: false` is refused in both settings.

The rights hang on the address. Whoever can write an admin's address into their own account
at the provider gets that admin's rights with `ignore`. Switch it on only when all of this
is true:

- Nobody can choose or change their own address at the provider. It comes from a directory
  that only administrators maintain.
- There is no self-registration, and there are no guest accounts whose address the guest
  brings along.
- The provider really does not send `email_verified`. If it does, stay with `required`.

The test stack runs `ignore` against its stand-in provider only: an address without the
claim gets in, one with `email_verified: false` does not. Entra ID itself is not part of any
test.

## The IT-Trail SaaS Stack (`ADMIN_SIGNIN=stack`)

This mode is for installations that run on the IT-Trail SaaS Stack. The portal registers
itself as an app at the stack's platform and signs admins in at the stack's sign-in. It
needs `OIDC_ISSUER`, `PLATFORM_URL` and `APP_KEY`; `APP_ID` has a default. Nobody else needs
this mode: with any other provider use `oidc`.

## Sign-in with the mailbox password (`ADMIN_MAILBOX_SIGNIN=on`)

On this way the mailbox password is the key to the administration. Whoever knows it, can
set it, or gets a link to reset it, has the rights of that address. There is no second
factor. So the switch alone opens nothing: **a server admin releases the way for each
address.**

The one exception is the combination `off` and `on`, where nobody could get in otherwise:
there the addresses of `BOOTSTRAP_SERVER_ADMINS` count as released for as long as they stand
in that setting.

### Releasing an address

A server admin releases an address on the page "Admins", in the section "Sign-in with the
mailbox password".

![The page that releases the sign-in with the mailbox password for henry@gamma.test: what the release means, and the choice between a new password and the present one](assets/screenshots/v03-release-dialog-en-1280.png)

- Only an address that has a role, is a mailbox on this server, is not deactivated and is
  not an alias login name can be released. A domain admin can release neither themselves
  nor others.
- The page asks one thing: set a new password now (the default) or keep the present one.
  Pass a new password on by another way, never by mail to the same mailbox.
- Always: open links for the mailbox expire, its mailbox sessions end, and its recovery
  address is removed.

### While an address is released

- **It has no "forgot password".** The public page answers as always, but no link goes out.
- **It has no recovery address.** Neither the owner nor an admin can set one. Otherwise
  whoever holds the recovery mailbox would hold the admin's rights.
- **No link sets its password.** An admin cannot make one; the mailbox page says so. A link
  made before the release is used up and does not work again after the release is taken
  back. A server admin sets a forgotten password directly on the mailbox page.
- The same holds for the addresses of `BOOTSTRAP_SERVER_ADMINS` while `ADMIN_SIGNIN` is
  `off`, also while the second switch is still `off`. At every start in the combination
  `off` and `on` the portal lets their open links expire, ends their mailbox sessions and
  removes their recovery addresses. The portal cannot set their passwords: you answer for
  the password of every address you list there.

### When a release ends

- A server admin takes it back, or the address loses its last role.
- **A release counts for the roles the address had when it was given.** When a role is
  added (a domain admin becomes server admin, for example), the release no longer counts
  until a server admin releases again. The page then says "release no longer valid".
- If you switch `ADMIN_MAILBOX_SIGNIN` off again, stored releases stay. They go on blocking
  "forgot password" and the recovery address. The page "Admins" then lists them with a note
  and offers only to take them back.

### Signing in

- At `/admin/login`, with address and password. Alias login names do not work, only real
  mailboxes.
- A wrong password, an unknown address, a deactivated mailbox and too many attempts all get
  the same answer after the same minimum time.
- The counters are those of the mailbox owner's sign-in, shared with it, because the same
  secret is guessed: by default 5 wrong passwords per address and 20 per client in 15
  minutes (`RL_PASSWORD_PER_ADDRESS`, `RL_PASSWORD_PER_IP`, `RL_PASSWORD_WINDOW_SECONDS`).
- The right password of an address without a role or without a release: "no access", no
  session.
- The session runs like any admin session: by default it ends after 30 minutes without a
  request, and after 8 hours at the latest.
- Such a session ends when the mailbox password is changed or reset through the portal,
  when the mailbox is deactivated or deleted, and when the release ends. On every request
  the portal checks again that role, release and switch still hold.
- The audit log records every sign-in with its way, every release and every taking back.

### What this way does not give you

Read this before you switch it on.

- **No second factor.** Where you can, limit `/admin` to known IP addresses at the reverse
  proxy. Switch this way on only when no sign-in service is at hand.
- **Whoever forgets their password needs a server admin.** The only server admin of an
  installation without a sign-in service needs you at the server. The mail server's own tool
  then sets the password; it asks for it, so the password does not land in the shell
  history:

  ```sh
  docker exec -it mailserver setup email update anna@example.com
  ```

- **Whoever floods an admin's address with wrong passwords closes this way for it** for as
  long as they keep going, because the counters are per address. Through the sign-in
  service, when one is on, the person still gets in.
- **fail2ban does not see these sign-ins.** The portal has the worker check the password
  against the stored hash; nothing appears in the mail server's log.
- **A password changed on the server, past the portal,** with the command above for
  example, ends no running session. The session ends after 8 hours at the latest
  (`ADMIN_SESSION_MAX_SECONDS`).
- **Only passwords in a form the worker can check work**, which is SHA512-CRYPT, see
  [F10](dms-notes.md#f10-password-hashes). Passwords set through the portal or with
  `setup email` have this form.
