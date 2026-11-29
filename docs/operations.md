---
title: Operations
nav_order: 10
---

# Operations

What to watch, what to back up, and how to get out of trouble.

In the commands, `mailadmin-portal` and `mailadmin-worker` are the services of the example
stack and `mailserver` is the mail server's container. Run `docker compose` in the folder of
your compose file.

## Health

- Both images have a health check. `docker compose ps` shows `healthy` for both when they
  run.
- The portal answers `GET /healthz` with `{"ok":true}`, without a sign-in and under any host
  name:

  ```sh
  curl -fsS https://mailadmin.example.com/healthz
  ```

- The worker has the same address on its own port, reachable from the internal network
  only.
- `/healthz` says that the process answers. It does not say that the mail server is up. For
  that, a server admin looks at the overview.

![The overview of a server admin: counters, and the status panel with mail server, read-only mode, delete brake, trash, quotas and versions](assets/screenshots/06-admin-home-en-1280.png)

The status panel of the overview shows whether the mail server's container runs, whether
the worker is read-only, the delete brake, how long the trash keeps mail, whether quotas are
on, the ways of the admin sign-in, and the versions of portal, worker and mail server. When
the worker cannot be reached, the overview says so and shows only the portal's version.

The picture comes from this project's test stack, which sets the delete brake to 1000 per
hour for its tests. The default is 10.

## Logs

Both programs write one JSON object per line to standard output:

```sh
docker compose logs -f mailadmin-portal mailadmin-worker
```

```json
{"ts":"2026-12-01T09:14:07.512Z","level":"info","msg":"request","reqId":"…","method":"GET","route":"/admin/domains/:domain","status":200,"ms":41}
```

- The portal writes one line per request. It names the route pattern, never the address
  that was called, so no link token reaches a log.
- The worker writes one line per task that changes something, accepted or refused, at every
  log level.
- Both loggers replace the value of every field whose name looks like a secret.
  No password, hash, token or private key is logged.
- `LOG_LEVEL` is `info` by default.

Lines worth an alert:

| Line | Meaning |
|---|---|
| `configuration: …` (portal, `error`) or `worker not started` (worker, `error`) | A setting is missing or invalid; the program exited. See [Configuration](configuration.md#how-the-settings-are-read) |
| `mail failed` (portal, `error`) | A mail could not be sent after all retries. See below |
| `X-Forwarded-For from a peer that TRUSTED_PROXIES does not name …` (portal, `warn`, once per process) | The reverse proxy is not in `TRUSTED_PROXIES`: every visitor counts as the proxy. See [Installation](install.md#reverse-proxy) |
| `no admin sign-in is switched on …` (portal, `warn`, at the start) | Both sign-in switches are off |

## The audit log

[![The top of the audit log: the filters for day, person, domain and action, and the newest entries, each with its time, who did it, the role, the client's address and the target](assets/screenshots/17-audit-en-1280-top.png)](assets/screenshots/17-audit-en-1280.png)

The picture shows the top of the page; [the whole page](assets/screenshots/17-audit-en-1280.png)
is one of five, with entries that were refused and their reasons.

The page "Audit log" (server admins) lists every change made through the portal, including
refused and failed ones: who, with which role, what, on which target, with which outcome.
It can be filtered by day, person, domain and action. Entries are kept for 365 days
(`AUDIT_RETENTION_DAYS`).

No password, token or link is ever part of an entry. A recovery address is shown masked.

The audit log is in the portal's database. The worker's log lines are a second, independent
trail of what was changed on the mail server.

## Mails the portal sends

The portal sends six kinds of mail, through the mail server, from the mailbox `SMTP_USER`:

| Mail | To |
|---|---|
| The link from "forgot password" | the recovery address |
| A link an admin made to set a password | the recovery address, when the admin asks for it |
| The confirmation of a new recovery address | that address |
| "Your password was changed" | the mailbox and its recovery address |
| "Your recovery address was changed" | the mailbox |
| The invitation for a new admin | the admin's address, when the box is ticked |

- A page never waits for a mail. Mails are sent in the background.
- A mail that cannot be sent is tried again after 5, 15 and 45 seconds
  (`MAIL_RETRY_DELAYS_SECONDS`). That covers the moment in which the mail server reloads
  after a change. A refusal with a 5xx code is final at once.
- Mails that wait for a retry are kept in memory. They are lost when the portal stops.
- **A mail that fails for good** is written to the log (`mail failed`) and to the audit log,
  as the action "mail failed" with the kind of mail and the reason. The action filter of the
  audit log always offers it, so you can check for lost mails at any time.

If no mail arrives at all, check `SMTP_USER` and `SMTP_PASSWORD`, that the mailbox exists,
and that the name in the mail server's certificate is `SMTP_TLS_SERVERNAME`. The portal
requires STARTTLS and checks the certificate.

## Backing up the database

The portal keeps its state in one SQLite database, `/data/mailadmin.sqlite`, in the volume
of the portal's container. The database runs in WAL mode, so copy it while the portal is
stopped:

```sh
P=$(docker compose ps -aq mailadmin-portal)
docker compose stop mailadmin-portal
docker cp "$P":/data ./mailadmin-data-$(date +%F)
docker compose start mailadmin-portal
```

The self-service is down for these few seconds. The mail server is not touched.

To put a copy back:

```sh
P=$(docker compose ps -aq mailadmin-portal)
docker compose stop mailadmin-portal
docker cp ./mailadmin-data-2026-12-01/. "$P":/data/
# the portal runs as user 1000 and must own its files
docker run --rm --user 0 --entrypoint chown --volumes-from "$P" \
  ghcr.io/ittrail/docker-mailserver-portal:v0.3.1 -R 1000:1000 /data
docker compose start mailadmin-portal
```

## What is lost with the database

Mailboxes, aliases, quotas, DKIM keys and fail2ban live on the mail server. They do not
depend on the portal's database. Lost with the database would be:

| What | How it comes back |
|---|---|
| Server admins | `BOOTSTRAP_SERVER_ADMINS` adds them at the next start |
| Domain admins | A server admin adds them again |
| Recovery addresses of mailboxes | Each owner sets theirs again |
| Mailbox limits and storage budgets of domains, and domains added in the portal that have no mailbox yet | A server admin sets them again |
| Releases of the sign-in with the mailbox password | A server admin releases again |
| Open links, sessions, counters | Everybody signs in again; links have to be made again |
| The audit log, stored DNS results, the notes of fail2ban exceptions | Gone. The exceptions themselves stay on the mail server |

## What the worker leaves on the mail server

The worker keeps its own files inside the mail server's volumes, so that they survive a new
container:

| Path in the mail server container | What |
|---|---|
| `/tmp/docker-mailserver/mailadmin/deactivated.cf` | The account lines of deactivated mailboxes |
| `/tmp/docker-mailserver/mailadmin/trash.json` | The index of the trash |
| `/tmp/docker-mailserver/mailadmin/dkim.json` | New and retired DKIM keys |
| `/tmp/docker-mailserver/mailadmin/quota-protective.json` | The protective quota lines it wrote ([Quota and budget](quota.md#why-the-quota-file-can-hold-lines-you-did-not-set)) |
| `/tmp/docker-mailserver/mailadmin/backups/` | A copy of every file in the configuration volume before the worker replaced it |
| `/var/mail/.mailadmin-trash/` | The mail of deleted mailboxes, until it is removed for good |

The worker keeps the newest 50 copies per file (`BACKUP_KEEP`). The copies that the services
read under `/etc` are not backed up; they hold the same content.

### Putting one file back

```sh
docker exec mailserver ls /tmp/docker-mailserver/mailadmin/backups
docker exec mailserver cp -p \
  /tmp/docker-mailserver/mailadmin/backups/postfix-accounts.cf.20261201T091407Z \
  /tmp/docker-mailserver/postfix-accounts.cf
```

The mail server applies a changed accounts, alias or quota file by itself within a few
seconds. For the DKIM tables, copy to both `/tmp/docker-mailserver/opendkim/` and
`/etc/opendkim/`, then run `supervisorctl restart opendkim` in the container
([F7](dms-notes.md#f7-a-new-dkim-key-does-not-sign-until-it-is-copied)).

### Getting a mailbox back without the portal

- **A deactivated mailbox:** move its line from `mailadmin/deactivated.cf` back into
  `postfix-accounts.cf`.
- **A deleted mailbox:** look up its id in `mailadmin/trash.json`, move
  `/var/mail/.mailadmin-trash/<id>/maildir` to `/var/mail/<domain>/<local part>`, add the
  account with `setup email add <address>`, and remove the entry from `trash.json`.

## Read-only mode

With `WORKER_READ_ONLY` set to anything but `false`, the worker refuses every task that
changes the mail server, before it runs a single command. The portal shows everything. The
pages where such changes are made carry the banner "The portal is in read-only mode. Changes
are not possible right now." and show no forms for them. The worker also removes nothing
from the trash in this mode.

Use it for the first start ([Installation](install.md)), and whenever you want to be sure
that nothing on the mail server changes: during a migration of the mail server, for example.

**What can still be saved.** The mode stops the worker, not the portal's own database. So
these work as always, also on pages that show the banner:

- **A domain's storage budget and mailbox limit.** Their forms stay on the overview of the
  domain.
- **The list of admins.** Server admins and domain admins can be added and removed.
- **A release of the sign-in with the mailbox password** that keeps the present password,
  and taking a release back. A release with a new password is refused, because setting the
  password changes the mail server.
- **The recovery address a mailbox owner registers** on their own page. Changing the
  password there is refused.
- **"Check now" on the DNS page.** The check reads the DKIM key and asks DNS; the result is
  stored in the portal.

The page of a mailbox shows an admin no forms in this mode, not for the recovery address
either. A reset link can still be requested and stays valid, but its page shows a notice in
place of the form until the mode is off.

## Changing `WORKER_TOKEN`

Make a new value with `openssl rand -hex 32`, replace it in the env file, and create both
containers again with `docker compose up -d`. Portal and worker read the same variable, so
they always change together.

## Removing the portal

Remove the two services from the compose file and run `docker compose up -d --remove-orphans`.
The mail server keeps running as it is. What stays behind:

- the worker's files listed above. Mailboxes that were deactivated through the portal stay
  deactivated until you move their lines back;
- quotas, alias lines, DKIM keys and fail2ban settings made through the portal. They are
  ordinary docker-mailserver configuration;
- the portal's volume with the database.
