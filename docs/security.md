---
title: Security
nav_order: 12
---

# Security

This page says what each part can reach, what limits it, and what the portal does not do.
To report a vulnerability, see
[`SECURITY.md`](https://github.com/ittrail/docker-mailserver-portal/blob/main/SECURITY.md).

## The worker has the Docker socket

**The worker's container mounts `/var/run/docker.sock`. Whoever controls the Docker socket
controls the host: they can start a container with the host's file system in it.** Nothing
in the worker's configuration takes that away. Decide with this in mind whether the portal
fits your server.

**Why it has it.** docker-mailserver has no API. Its accounts, aliases, quotas, DKIM keys and
fail2ban are files and command line tools inside the container. To change them from outside,
something has to run commands in that container, and on Docker that is the Docker API's
`exec`. The alternative would be to put the web application into the mail server's
container or to give it the mail server's volumes. Then the part that faces the internet
would hold the mail.

**What limits it.**

- **The worker is a separate, small program.** It has no web pages, no database and no
  dependency besides the shared list of tasks. The portal, which faces the internet, has no
  Docker socket and no volume of the mail server.
- **Only the portal reaches it.** The worker publishes no port and sits in a Docker network
  that is marked `internal`. It accepts a request only with the shared secret
  `WORKER_TOKEN` (at least 32 characters, compared in constant time).
- **It runs a fixed list of 29 tasks.** No task takes a command, a path or a script from the
  request. Values from a request are checked against fixed patterns and then passed as
  separate arguments, never as part of a shell command line.
- **It uses four calls of the Docker API:** inspect one container, create an `exec` in it,
  start that `exec`, read its result. The container is the one named in
  `MAILSERVER_CONTAINER`, and no other.
- **It checks the rights again.** Every request names who acts (a server admin, a domain
  admin for certain domains, a mailbox owner). The worker checks that against the task and
  its target before it does anything, with the same code the portal uses.
- **Its container is locked down** in the example stack: not root, read-only file system,
  all capabilities dropped, `no-new-privileges`. The Docker group of the host is its only
  extra right.

**What does not limit it.** These measures make it hard to get the worker to do something
that is not on its list. They do not shrink the socket. Somebody who can run their own code
inside the worker's process has the whole Docker API.

`DOCKER_SOCKET` also accepts `tcp://host:port`. So a filtering proxy for the Docker socket
that lets only the four calls above through can sit between the worker and Docker. This
set-up is not part of the tests.

## What the worker changes on the mail server

The worker runs its commands as root inside the mail server container. It reads and
rewrites these files of docker-mailserver, and no others:

- `postfix-accounts.cf`, `postfix-virtual.cf`, `dovecot-quotas.cf`, `fail2ban-jail.cf` and
  the OpenDKIM tables in the configuration volume;
- the copies of the OpenDKIM tables and of the fail2ban file that the services read;
- new DKIM key files;
- its own folder `/tmp/docker-mailserver/mailadmin/` and the trash under `/var/mail/`.

It never changes a mail. A mail directory is only ever moved as a whole, into the trash and
back.

Safety nets for every change:

- **A copy first.** Before the worker replaces a file in the mail server's configuration
  volume, it stores a copy
  ([Operations](operations.md#what-the-worker-leaves-on-the-mail-server)).
- **One change at a time**, and each one reads the file again before it writes. The file is
  replaced only if it is still the one that was read; otherwise the worker starts again
  with the new content. Lines the worker does not change stay byte for byte.
- **Read-only switch.** With `WORKER_READ_ONLY` on, every changing task is refused before a
  single command runs.
- **The delete brake.** At most `MAX_DELETES_PER_HOUR` mailboxes in 60 minutes.
- **The trash.** A deleted mailbox keeps its mail for `TRASH_RETENTION_DAYS`.
- **A check after the change.** The worker waits until the mail server has applied exactly
  the content it wrote. A new DKIM key is tested with a signed test message, and the old
  tables come back when that fails.

The package's
[README](https://github.com/ittrail/docker-mailserver-portal/blob/main/packages/worker/README.md)
lists every path and every command.

## The portal

The portal faces the internet. In the example stack it runs as a non-root user with a
read-only file system, without capabilities, and it writes only to its data volume.

- **Sessions.** One cookie, `__Host-mailadmin`, with `Secure`, `HttpOnly` and
  `SameSite=Lax`. A sign-in gets a new session id. Admin sessions end after 30 minutes
  without a request and after 8 hours at the latest; a mailbox owner's session lasts 15
  minutes. All three are settings.
- **Rights are read from the database on every request,** never from the session. A removed
  admin loses access at the next click.
- **Every form that changes something carries a CSRF token,** and the origin of the request
  is checked before the token.
- **Headers.** A strict Content Security Policy with a nonce per request, no framing, no
  referrer, HSTS. The pages load nothing from other servers: no fonts, no scripts, no
  analytics.
- **Public forms give nothing away.** "Forgot password", the sign-in with a mailbox
  password and the Apple profile answer the same way, and after the same minimum time,
  whether the address exists or not.
- **Counters.** Wrong passwords and link requests are limited per address and per client.
  An IPv6 client counts as its /64 network.
  [Configuration](configuration.md#limits) lists the numbers.
- **Links** (reset, set a password, confirm a recovery address) are random 256-bit tokens.
  The database stores only their SHA-256 hash. A link works once and expires. Opening it
  shows a page with a button; only pressing the button uses it up, so a mail scanner that
  fetches the address does not burn the link.
- **Passwords.** The portal stores no mailbox password. A new password must pass the rules
  in [Domains, mailboxes and aliases](domains-and-mailboxes.md#passwords). To check a
  password, the worker compares it with the hash in the mail server's accounts file.
- **Protected addresses.** A domain admin cannot change the mailbox of an admin
  ([who may do what](domains-and-mailboxes.md#who-may-do-what)).
- **Logs** name the route pattern of a request, never its address, and the audit log holds
  no password, token or link.
- **Other host names.** Under a host name that is not the one of `PUBLIC_URL`, the portal
  answers only the setup addresses for mail programs and `/healthz`.

## What the portal holds

Plan your backups and access rights with this list:

| Where | What |
|---|---|
| The portal's environment | `WORKER_TOKEN`, the password of the sending mailbox (`SMTP_PASSWORD`), and the client secret or app key of the sign-in service |
| The worker's environment | `WORKER_TOKEN` |
| The database | The admins' addresses and roles, recovery addresses of mailboxes, the audit log with the IP address of each action, hashes of open links, sessions |
| The mail server's volumes | Everything the worker wrote: see [Operations](operations.md#what-the-worker-leaves-on-the-mail-server). The trash holds mail |

Keep the env file readable for root only, and never use it as the `env_file` of the mail
server's container: every process in that container would see the secrets.

## Things to know

- **Mailbox passwords travel from the portal to the worker over plain HTTP** inside the
  internal Docker network, when somebody signs in with one or sets one. The network is not
  reachable from outside the host, but it is not encrypted.
- **The worker's commands run as root in the mail server container.** That is how
  docker-mailserver's own `setup` tool runs too.
- **Password hashes can show up in the process list of the mail server container** for a
  moment while docker-mailserver rebuilds its user database. This comes from the image,
  see [F14](dms-notes.md#f14-hashes-in-the-process-list).
- **A reverse proxy that is not named in `TRUSTED_PROXIES`** makes every visitor count as
  one client. The counters then lock everybody out together after a few wrong passwords.

## What is missing on purpose

- **No second factor for the sign-in with the mailbox password.** The mail server has none
  for IMAP either, and the portal does not add one. With `ADMIN_MAILBOX_SIGNIN=on`, a
  mailbox password is the key to the administration for every released address. That is why
  each address has to be released by a server admin, why a released mailbox has no "forgot
  password" and no recovery address, and why the recommended way for admins is a sign-in
  service that can ask for a second factor. [Admin sign-in](sign-in.md#what-this-way-does-not-give-you)
  has the full list of limits.
- **fail2ban does not see sign-ins at the portal.** The portal's own counters apply.
- **No API for other programs.** The worker's interface is internal and can change with
  every version.
- **No accounts in LDAP.** The portal works with docker-mailserver's file-based accounts
  only.
