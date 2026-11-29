# docker-mailserver-portal

A web portal for [docker-mailserver](https://github.com/docker-mailserver/docker-mailserver):
mailbox owners reset and change their passwords themselves, domain admins manage the
mailboxes and aliases of their domains, and the operator gets pages for domains, quotas, DNS,
DKIM and fail2ban. It runs next to the mail server as two small containers and changes
docker-mailserver's own files with the mail server's own tools: mailboxes stay lines in
those files, and the mail server runs on without the portal.

This is an independent project. It is not affiliated with or endorsed by the
docker-mailserver maintainers.

**Documentation:** <https://ittrail.github.io/docker-mailserver-portal/> ·
[Installation](docs/install.md) · [Configuration](docs/configuration.md) ·
[Security](docs/security.md)

## What it looks like

<p>
  <a href="docs/assets/screenshots/06-admin-home-en-1280.png"><img src="docs/assets/screenshots/06-admin-home-en-1280-top.png" alt="The overview of a server admin: counters for DNS problems, banned addresses, nearly full mailboxes and domains over budget, and the status of mail server and portal" width="49%"></a>
  <a href="docs/assets/screenshots/07-domains-en-1280.png"><img src="docs/assets/screenshots/07-domains-en-1280-top.png" alt="The list of domains, filtered by name: per domain the DNS state, mailboxes, aliases, storage used and domain admins; one domain has a red DNS badge" width="49%"></a>
</p>
<p>
  <a href="docs/assets/screenshots/v03-quota-set-en-1280.png"><img src="docs/assets/screenshots/v03-quota-set-en-1280-top.png" alt="The top of a mailbox's page: its state, how much is used, and the quota that was just set to 1 GB" width="49%"></a>
  <a href="docs/assets/screenshots/12-dns-mixed-en-1280.png"><img src="docs/assets/screenshots/12-dns-mixed-en-1280-top.png" alt="The top of a domain's DNS check: when it last ran, the button to run it now, and the MX check with the record to enter and what DNS holds" width="49%"></a>
</p>

Each picture shows the top of a page and opens the whole page. A mailbox owner's own page, at
phone width:

<p>
  <a href="docs/assets/screenshots/v03-owner-usage-en-360.png"><img src="docs/assets/screenshots/v03-owner-usage-en-360.png" alt="The page of a mailbox owner at phone width: how full the mailbox is, the form to change the password and the recovery address" width="240"></a>
</p>

The pages are in German and English.

## Who it is for

docker-mailserver is configured through files and a setup script. That works well for one
operator and less well once you host mail for other people. The portal puts three roles on
top of a docker-mailserver:

| Role | Who | What they do |
|---|---|---|
| **Mailbox owner** | Anybody with a mailbox. No account needed | Reset a forgotten password, change the password, set a recovery address, get the settings for a mail program |
| **Domain admin** | The person responsible for one or more domains | Mailboxes, passwords, quotas, aliases and forwardings of those domains; sees their DNS check and DKIM keys |
| **Server admin** | The operator | All of that for every domain, plus domains, limits, budgets, DKIM keys, the trash, fail2ban, admins and the audit log |

## What it can do

**For mailbox owners, without an account**

- Forgot password: a link goes to a confirmed recovery address. The page answers the same
  way, and after the same minimum time, whether the mailbox exists or not.
- Sign in with the mailbox password to change it, to set a recovery address (it takes effect
  after a confirmation by mail), and to see how full the mailbox is.
- A page with the settings for mail programs; a profile for iPhone, iPad and Mac that holds
  no password; answers for autoconfig (Thunderbird and others) and autodiscover (classic
  Outlook) for every domain of the server.

**Overview**

- Counters that link to the matching list: domains with DNS problems, banned addresses,
  mailboxes that are nearly full, domains over their budget. A domain admin gets the
  counters of their own domains.
- For server admins the state of mail server and portal: reachable or not, read-only mode,
  the versions.

**Domains**

- A list with search and filters. Per domain: the state of the DNS check with the names of
  the failed checks, mailboxes, aliases, storage used.
- Adding a domain makes a DKIM key and shows the DNS records to enter.
- A mailbox limit and a storage budget per domain. The budget caps the quotas a domain's
  admins can hand out. Both bind domain admins, not server admins.

**Mailboxes**

- Create a mailbox with a start password, or with a link that is valid for 24 hours and
  works once, so that the person sets the password themselves.
- Set a password, make such a link, register a recovery address.
- A quota per mailbox, usage in the lists, a mark from 90 % full.
- Deactivate and reactivate: logins end at once, the mail stays.
- Delete into a trash, after typing the address. A server admin can restore the mailbox with
  its mail for 14 days (a setting).
- A domain admin cannot change the mailbox of another admin.

**Aliases and catch-all**

- Aliases with several targets, also outside the server; forwardings with or without a copy
  in the mailbox.
- Catch-alls, for server admins only. The portal shows which mailboxes receive nothing of
  their own under a catch-all ("send-only", a
  [property of docker-mailserver](docs/dms-notes.md#f5-under-a-catch-all-a-mailbox-without-a-line-of-its-own-receives-nothing))
  and can switch each one.
- A warning when an alias is a login name that takes another mailbox's password
  ([also a property of the image](docs/dms-notes.md#f11-alias-addresses-are-login-names)).

**DNS and DKIM**

- Checks MX, SPF, DKIM and DMARC of every domain, daily and on demand. It asks the domain's
  own name servers first and shows the record to enter next to what DNS holds.
- A domain whose mail runs elsewhere, or that is not in public DNS, is not reported as
  broken.
- Changing a DKIM key in steps: the new key becomes active only when its DNS record is
  right, and the mail server goes back to the old key if it cannot sign with the new one.
- The portal never changes DNS itself.

**Fail2ban** (server admins)

- The banned addresses of all jails, with the addresses that were tried and the latest log
  lines; filters by tried address, IP, domain and jail.
- Unban once, until the next restart, or for good with a note. Permanent exceptions for
  addresses and networks.
- Thresholds: matches before a ban, period, ban duration.

**Admins**

- Server admins and domain admins are listed by mail address. The last server admin cannot
  be removed.
- Sign-in through an OpenID Connect provider (authorization code flow with PKCE), or with
  the password of the admin's own mailbox once a server admin released that for the
  address. [The second way has no second factor](docs/sign-in.md#what-this-way-does-not-give-you).
- An audit log of every change made through the portal, including refused and failed ones.

**Safety nets**

- A read-only mode in which the portal shows everything and changes nothing on the mail
  server. A new installation starts in it. What the portal keeps in its own database, such
  as the list of admins or a domain's budget, can be saved in this mode too
  ([details](docs/operations.md#read-only-mode)).
- Before the worker replaces one of docker-mailserver's configuration files, it stores a
  copy of it.
- At most 10 mailboxes are deleted per hour (a setting).
- Limits for wrong passwords and link requests, per address and per client.
- The pages load nothing from other servers.

The names in the pages (the operator, the sign-in service) come from settings. With the
required settings alone the portal runs with neutral defaults.

Not in it: a webmail, LDAP accounts, an API for other programs, a second factor of its own.

## How it is built

```text
 browsers                         mail programs, other mail servers
    |                                            |
    | https                                      | SMTP, IMAP
    v                                            |
+------------------+                             |
| reverse proxy    |  (yours)                    |
+------------------+                             |
    | http                                       |
    v                                            |
+------------------+   SMTP 587                  |
| mailadmin-portal |---(its own mails)-------+   |
| web pages,       |                         |   |
| database         |                         v   v
| no Docker socket |               +------------------------+
+------------------+               | mailserver             |
    | http, shared secret          | (docker-mailserver)    |
    | internal network only        | accounts, aliases,     |
    v                              | quotas, DKIM keys,     |
+------------------+  docker exec  | fail2ban, the mail     |
| mailadmin-worker |-------------->|                        |
| 29 fixed tasks   |  in this one  +------------------------+
| Docker socket    |  container
+------------------+
```

- **The portal** serves the web pages and keeps its own state in a SQLite database: admins,
  recovery addresses, limits, the audit log. It has no access to the mail server's files and
  no Docker socket. For every change it sends a task to the worker.
- **The worker** is the only part that touches the mail server. It accepts 29 fixed tasks
  from the portal, checks each one again, and runs the mail server's own tools inside its
  container.
- **docker-mailserver** stays as it is. Mailboxes, aliases and quotas remain lines in its
  files.

**The worker needs the Docker socket.** docker-mailserver has no API; it is changed with
commands inside its container, and from outside that means `docker exec`. Whoever controls
the Docker socket controls the host. The worker is therefore a separate program that
publishes no port, is reachable from the portal only, takes no command from a request, and
runs in the one container it is told. [Security](docs/security.md) describes this in full,
including what these measures do not cover.

## Quick start

The example stack in [`deploy/`](deploy/) is one compose file with docker-mailserver, the
portal and the worker. Shortened to its core, with example values where the file reads them
from `.env`:

```yaml
services:
  mailserver:
    image: ghcr.io/docker-mailserver/docker-mailserver:16.0.1   # pinned by digest in the full file
    container_name: mailserver
    # … ports, volumes, ENABLE_FAIL2BAN and ENABLE_QUOTAS

  mailadmin-portal:
    image: ghcr.io/ittrail/docker-mailserver-portal:v0.3.1
    ports:
      - "127.0.0.1:8080:8080"          # plain HTTP, for your reverse proxy
    environment:
      PUBLIC_URL: https://mailadmin.example.com
      MAIL_SERVER_NAME: mail.example.com
      MAIL_SERVER_IP: 203.0.113.10
      WORKER_TOKEN: "…"                # openssl rand -hex 32
      ADMIN_SIGNIN: "off"              # no sign-in service: admins use their mailbox password
      ADMIN_MAILBOX_SIGNIN: "on"
      BOOTSTRAP_SERVER_ADMINS: admin@example.com
      SMTP_USER: portal@example.com    # the mailbox the portal sends its mails from
      SMTP_PASSWORD: "…"
      SMTP_FROM: "Mail administration <portal@example.com>"
    volumes:
      - mailadmin-data:/data
    networks: [default, mailadmin-internal]

  mailadmin-worker:
    image: ghcr.io/ittrail/docker-mailserver-portal-worker:v0.3.1
    environment:
      WORKER_READ_ONLY: "true"         # start read-only; "false" allows changes
      WORKER_TOKEN: "…"
      MAILSERVER_CONTAINER: mailserver
    group_add: ["<group id of the Docker socket>"]
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
    networks: [mailadmin-internal]     # internal: no port, no way out
```

The full file adds the hardening of both containers (non-root, read-only file system, no
capabilities) and takes every value from a `.env` file. To start it:

```sh
mkdir mail && cd mail
curl -fsSLO https://github.com/ittrail/docker-mailserver-portal/raw/v0.3.1/deploy/compose.yaml
curl -fsSLO https://github.com/ittrail/docker-mailserver-portal/raw/v0.3.1/deploy/env.example
cp env.example .env && chmod 600 .env
# fill in .env, then:
docker compose up -d
docker exec -ti mailserver setup email add admin@example.com     # the first server admin
docker exec -ti mailserver setup email add portal@example.com    # the mailbox the portal sends from
```

Required values in `.env`: `MAIL_SERVER_NAME`, `MAIL_SERVER_IP`, `PUBLIC_URL`,
`BOOTSTRAP_SERVER_ADMINS`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`, `WORKER_TOKEN` and
`DOCKER_GID`.

`setup email add` asks for the password of the new mailbox. Set up TLS for the mail server
before its ports are open to the internet; the compose file holds two commented lines for
certificates from Let's Encrypt, and the portal needs STARTTLS on port 587 to send its own
mails.

Then put a reverse proxy with a certificate in front of port 8080, sign in with the first
server admin's mailbox password, compare what the portal shows with your server, and set
`WORKER_READ_ONLY` to `"false"`. The [installation guide](docs/install.md) walks through
each step, also for a docker-mailserver you already run.

## Tested with

- **docker-mailserver 16.0.1**, the image pinned by digest in
  [`tests/stack/compose.yaml`](tests/stack/compose.yaml). Other versions are not tested. The
  worker depends on details of the image; [the notes](docs/dms-notes.md) list them.
- **Accounts in files** (`postfix-accounts.cf`). LDAP is not supported.
- **`linux/amd64`**: the full test run, which starts a real docker-mailserver and checks
  the worker's tasks, the rights of each role, the pages in a browser and the security
  properties. It takes about 90 minutes.
- **`linux/arm64`**: the images are built and started once. Nothing else is tested on that
  platform.
- **OpenID Connect**: a sign-in through Dex is part of the test run. Other providers are
  not.

## Status

Version 0.3.1, the first public release. This is a 0.x project: settings and behaviour can
change between versions, and [`CHANGELOG.md`](CHANGELOG.md) says what did. Portal and worker
are always used in the same version. In production since November 2026.

Built and run in production by IT Trail GmbH.

[Contributing](CONTRIBUTING.md) · [Reporting a vulnerability](SECURITY.md) ·
[Development](docs/development.md)

## Licence

[MIT](LICENSE)
