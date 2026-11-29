---
title: Configuration
nav_order: 3
---

# Configuration

Portal and worker are configured through environment variables only. This page lists every
setting of both programs with its default and an example. The example stack in
[`deploy/compose.yaml`](https://github.com/ittrail/docker-mailserver-portal/blob/main/deploy/compose.yaml)
sets the required ones; [Installation](install.md) walks through it.

## How the settings are read

- **A required setting has no default.** Without it the program does not start.
- **A value the program does not understand ends the start as well.** Both programs exit
  with code 1 and write one log line that names every missing or invalid setting at once,
  each with its reason. The value of a secret never appears in that line.
- With `restart: unless-stopped`, Docker starts the container again and again, and it never
  becomes healthy. Read the last log line:

```sh
docker compose logs --tail 1 mailadmin-portal
# {"ts":"…","level":"error","msg":"configuration: MAIL_SERVER_NAME is required; MAIL_SERVER_IP is required"}

docker compose logs --tail 1 mailadmin-worker
# {"ts":"…","level":"error","msg":"worker not started","reason":"MAILSERVER_CONTAINER is required: the name of the docker-mailserver container"}
```

- In the portal, a setting that is set but empty counts as not set. The one exception is
  `MAIL_RETRY_DELAYS_SECONDS`, where empty means "no retries".
- Addresses that are URLs (`PUBLIC_URL`, `OIDC_ISSUER`, `PLATFORM_URL`, `WORKER_URL`,
  `WEBMAIL_URL`, `OIDC_DISCOVERY_URL`, `OIDC_TOKEN_ENDPOINT`) must be `http` or `https` with
  a host and without white space.

## Portal

### Required

| Setting | Default | Example | Meaning |
|---|---|---|---|
| `PUBLIC_URL` | none, required | `https://mailadmin.example.com` | The address people use. `https` only, without path, query or user. The pages answer only under this host name (see [Reverse proxy](install.md#reverse-proxy)) |
| `MAIL_SERVER_NAME` | none, required | `mail.example.com` | The host name of the mail server: what mail programs use, what the certificate names, and the MX target the DNS check expects |
| `MAIL_SERVER_IP` | none, required | `203.0.113.10` | The public IPv4 or IPv6 address of the mail server. The DNS check tests that SPF allows it |
| `WORKER_TOKEN` | none, required | output of `openssl rand -hex 32` | The secret the portal shows the worker. At least 32 characters. The worker must get the same value |
| `ADMIN_SIGNIN` | none, required | `off` | How admins sign in: `oidc`, `stack` or `off`. See [Admin sign-in](sign-in.md) |
| `SMTP_USER` | none, required | `portal@example.com` | The mailbox the portal sends its mails from |
| `SMTP_PASSWORD` | none, required | | The password of that mailbox |
| `SMTP_FROM` | none, required | `Mail administration <portal@example.com>` | The sender of the portal's mails |

### Admin sign-in

Each mode reads only its own settings. [Admin sign-in](sign-in.md) explains them.

| Setting | Default | Example | Meaning |
|---|---|---|---|
| `ADMIN_MAILBOX_SIGNIN` | `off` | `on` | `on`: admins may sign in with their mailbox password, each address after a server admin released it |
| `BOOTSTRAP_SERVER_ADMINS` | empty | `anna@example.com,ben@example.com` | Comma-separated addresses. They are added as server admins at every start and are never removed by the portal. Entries that are no valid address are skipped. With `ADMIN_SIGNIN=off` and `ADMIN_MAILBOX_SIGNIN=on` at least one valid address is required |
| `OIDC_ISSUER` | none; required in modes `oidc` and `stack` | `https://auth.example.com/realms/main` | The issuer of the sign-in service. Mode `oidc`: exactly as it stands in the tokens' `iss`, with or without the slash at the end. Mode `stack`: slashes at the end are cut off |
| `OIDC_CLIENT_ID` | none; required in mode `oidc` | `mailadmin` | The client at the provider. At most 255 printable characters without spaces |
| `OIDC_CLIENT_SECRET` | none; required in mode `oidc` | | The client's secret. It is sent in the body of the token request |
| `OIDC_SCOPES` | `openid email profile` | `openid email` | Mode `oidc`. Separated by spaces. `openid` and `email` must be among them |
| `OIDC_EMAIL_VERIFIED` | `required` | `ignore` | Mode `oidc`. `required` refuses an ID token without `email_verified: true`. `ignore` accepts a token in which the claim is missing. Read [When `ignore` is safe](sign-in.md#when-oidc_email_verifiedignore-is-safe) first |
| `OIDC_DISCOVERY_URL` | not set | `http://keycloak:8080/realms/main` | Modes `oidc` and `stack`. Where the portal fetches the discovery document, when it cannot reach the issuer under its public address. Either the address of the document or the address it hangs under |
| `OIDC_TOKEN_ENDPOINT` | not set | `http://keycloak:8080/realms/main/protocol/openid-connect/token` | Modes `oidc` and `stack`. The token endpoint, when it differs from what discovery names |
| `PLATFORM_URL` | none; required in mode `stack` | `https://platform.example.com` | Mode `stack` only: the platform address of the IT-Trail SaaS Stack |
| `APP_KEY` | none; required in mode `stack` | | Mode `stack` only: the app's key from the stack. A secret |
| `APP_ID` | `mailadmin` | `mailadmin` | Mode `stack` only. Lower-case letters, digits and hyphens. The client id is `<APP_ID>-app` |
| `SIGNIN_NAME` | "sign-in service" in English, "Anmeldedienst" in German | `Example Login` | What the texts call the sign-in service. At most 100 characters, no braces. See [below](#names-in-texts) |

### Names and texts

| Setting | Default | Example | Meaning |
|---|---|---|---|
| `OPERATOR_NAME` | empty | `Example Hosting` | Who runs the installation. It stands in the page title, the footer ("Run by …"), the mails, the Apple profile and the autoconfig answer. At most 100 characters, no braces |
| `SERVER_LABEL` | the first label of `MAIL_SERVER_NAME` | `mail` | The short name of the server in the page header |
| `WEBMAIL_URL` | not set: no link | `https://webmail.example.com` | A link to the webmail on the start page and on `/setup` |
| `TIME_ZONE` | `UTC` | `Europe/Vienna` | The IANA time zone of every time the pages show and of the day filter in the audit log |

### Network

| Setting | Default | Example | Meaning |
|---|---|---|---|
| `PORT` | `8080` | `8080` | The port the portal listens on inside its container |
| `DATA_DIR` | `/data` | `/data` | The folder that holds the database `mailadmin.sqlite` |
| `WORKER_URL` | `http://mailadmin-worker:8081` | `http://mailadmin-worker:8081` | Where the portal reaches the worker |
| `TRUSTED_PROXIES` | empty: no proxy is trusted | `10.0.0.5` or `10.0.0.0/24` | Comma-separated IP addresses or networks whose `X-Forwarded-For` counts. Behind a reverse proxy this must name the proxy, see [Reverse proxy](install.md#reverse-proxy) |

### Mails the portal sends

The portal sends its mails through the mail server itself, over SMTP with STARTTLS.
[Operations](operations.md#mails-the-portal-sends) lists the mails and what happens when one
cannot be sent.

| Setting | Default | Example | Meaning |
|---|---|---|---|
| `SMTP_HOST` | `mailserver` | `mailserver` | The host the portal sends through: the name of the mail server's service in the compose network |
| `SMTP_PORT` | `587` | `587` | STARTTLS is required on it |
| `SMTP_TLS_SERVERNAME` | the value of `MAIL_SERVER_NAME` | `mail.example.com` | The name the portal checks in the mail server's certificate |
| `SMTP_TLS_CA_FILE` | not set | `/pki/ca.crt` | An extra certificate authority, for a mail server whose certificate no public authority signed |
| `MAIL_RETRY_DELAYS_SECONDS` | `5,15,45` | `10,60` | The seconds before each retry of a mail that could not be sent. At most six numbers from 1 to 600. Set but empty: no retries |

### Mail programs

These settings say what the page `/setup`, the Apple profile, autoconfig and autodiscover
offer. They do not change the mail server. See [Mail program setup](mail-clients.md).

| Setting | Default | Example | Meaning |
|---|---|---|---|
| `CLIENT_IMAP` | `993/tls,143/starttls` | `993/tls` | IMAP: a comma-separated list of `port/tls` or `port/starttls`. The first entry is the recommended one |
| `CLIENT_POP3` | empty: not offered | `995/tls` | POP3, same format |
| `CLIENT_SMTP` | `465/tls,587/starttls` | `587/starttls` | Outgoing mail, same format |
| `CLIENT_SIEVE` | empty: not offered | `4190/starttls` | ManageSieve (mail filters), same format. Shown on `/setup` only |
| `APPLE_PROFILE_SIGNING` | `auto` | `off` | `auto`: the worker signs the Apple profile with the mail server's certificate when it can. `off`: profiles are never signed |
| `RL_SETUP_PER_IP` | `30` | `60` | Requests per client and window to each of the three public setup answers (Apple profile, autoconfig, autodiscover). Above that the answer is `429` |
| `RL_SETUP_WINDOW_SECONDS` | `900` | `900` | The length of that window |

### DNS check and DKIM

See [DNS check and DKIM](dns-and-dkim.md).

| Setting | Default | Example | Meaning |
|---|---|---|---|
| `DNS_SPF_SUGGESTION` | `v=spf1 a:{server} ~all` | `v=spf1 mx include:{server} ~all` | The SPF record the DNS page suggests. `{server}` stands for `MAIL_SERVER_NAME`, `{domain}` for the domain |
| `DNS_DMARC_SUGGESTION` | `v=DMARC1; p=none; pct=100; rua=mailto:postmaster@{domain}; adkim=s; aspf=r` | `v=DMARC1; p=quarantine; rua=mailto:dmarc@example.com` | The DMARC record the DNS page suggests. Same placeholders |
| `DNS_PUBLIC_RESOLVERS` | `1.1.1.1,9.9.9.9` | `192.0.2.53` | Comma-separated IP addresses of resolvers the check falls back to when a domain's own name servers do not answer |
| `DNS_SERVER_OVERRIDE` | not set | `192.0.2.53:5353` | `host[:port]`. Every DNS question goes there, and the name servers of a domain are not looked up. For test environments |
| `DNS_CHECK_HOUR_UTC` | `4` | `2` | The hour (0 to 23, UTC) from which the daily check of all domains runs |
| `DKIM_RETIRE_REMINDER_DAYS` | `7` | `7` | Read and checked at the start (a whole number from 0), but not used by this version: the DKIM page always names the day 7 days after a key was retired |

### Links and sessions

| Setting | Default | Example | Meaning |
|---|---|---|---|
| `RESET_LINK_TTL_SECONDS` | `1800` | `3600` | How long a "forgot password" link is valid |
| `ADMIN_LINK_TTL_SECONDS` | `86400` | `172800` | How long a link is valid that an admin makes for a mailbox |
| `RECOVERY_CONFIRM_TTL_SECONDS` | `86400` | `86400` | How long the link is valid that confirms a new recovery address |
| `MAILBOX_SESSION_SECONDS` | `900` | `600` | The length of a mailbox owner's session |
| `ADMIN_SESSION_IDLE_SECONDS` | `1800` | `900` | An admin session ends after this time without a request |
| `ADMIN_SESSION_MAX_SECONDS` | `28800` | `14400` | An admin session ends after this time at the latest |

### Limits

"Per client" means: an IPv4 address; an IPv6 address by its /64 network, because one
connection usually gets a whole /64. The client address comes from the connection, or from
`X-Forwarded-For` when a trusted proxy sends it.

| Setting | Default | Example | Meaning |
|---|---|---|---|
| `RL_PASSWORD_PER_ADDRESS` | `5` | `5` | Wrong mailbox passwords per address in one window. It counts for the owner's sign-in and for the admin sign-in with the mailbox password together |
| `RL_PASSWORD_PER_IP` | `20` | `20` | Wrong mailbox passwords per client in one window |
| `RL_PASSWORD_WINDOW_SECONDS` | `900` | `900` | The length of that window |
| `RL_LINK_PER_ADDRESS` | `3` | `3` | "Forgot password" requests per address in one window |
| `RL_LINK_PER_IP` | `10` | `10` | "Forgot password" requests per client in one window |
| `RL_LINK_WINDOW_SECONDS` | `3600` | `3600` | The length of that window |
| `LOGIN_MIN_RESPONSE_MS` | `500` | `500` | The shortest time the sign-in with a mailbox password and "forgot password" take to answer, whatever the outcome |

### Audit log and logging

| Setting | Default | Example | Meaning |
|---|---|---|---|
| `AUDIT_RETENTION_DAYS` | `365` | `180` | How long entries stay in the audit log |
| `LOG_LEVEL` | `info` | `warn` | `debug`, `info`, `warn` or `error` |

### Names in texts

`SIGNIN_NAME` is put into sentences, so it must read right in them:

- In English it always follows "the": "signing in at the Example Login", "The Example Login
  cannot be reached". Use a noun phrase.
- In German it always follows "beim" or "vom": "mit Anmeldung beim Example Login". Use a
  masculine or neuter noun.

`OPERATOR_NAME` stands before the title: with `Example Hosting` the page title is "Example
Hosting mail administration". Without it the title is "Mail administration", and the footer
has no "Run by …" line.

## Worker

The worker's `environment:` in the compose file. It has two required settings.

| Setting | Default | Example | Meaning |
|---|---|---|---|
| `WORKER_TOKEN` | none, required | the same value as the portal's | The secret the portal must show. 32 to 1024 printable ASCII characters without spaces |
| `MAILSERVER_CONTAINER` | none, required | `mailserver` | The name of the docker-mailserver container (`container_name`, or the name Compose gave it). The worker runs commands in this container and in no other |
| `WORKER_READ_ONLY` | on | `"false"` | Anything but the literal `false` keeps the worker read-only: it refuses every task that changes something. Start with it on, see [Installation](install.md) |
| `PORT` | `8081` | `8081` | The port the worker listens on, in the internal network only |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | `/run/docker.sock` | The path of the Docker socket inside the worker's container, or `tcp://host:port` |
| `MAX_DELETES_PER_HOUR` | `10` | `3` | At most this many mailboxes are deleted in any 60 minutes; further deletions are refused. 0 to 100000 |
| `TRASH_RETENTION_DAYS` | `14` | `30` | How long the mail of a deleted mailbox stays in the trash before the worker removes it for good. 1 to 3650 |
| `BACKUP_KEEP` | `50` | `100` | How many copies the worker keeps of each file in the mail server's configuration volume that it replaces. 1 to 10000 |
| `DKIM_KEY_BITS` | `2048` | `4096` | The size of new DKIM keys: `2048`, `3072` or `4096` |
| `LOG_LEVEL` | `info` | `warn` | `debug`, `info`, `warn` or `error`. The line the worker writes for every change is written at every level |

## Reference

The READMEs of the two packages say more about each setting and name the tests:
[portal](https://github.com/ittrail/docker-mailserver-portal/blob/main/packages/portal/README.md#environment),
[worker](https://github.com/ittrail/docker-mailserver-portal/blob/main/packages/worker/README.md#environment).
