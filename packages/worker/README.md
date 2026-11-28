# mailadmin-worker

Internal HTTP service that holds the Docker socket and runs the 29 fixed tasks of
`@mailadmin/contract` inside the docker-mailserver container (`docker exec`, argument
arrays only). Only the portal talks to it, with a bearer token. It has no runtime
dependency besides the contract.

## Environment

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `WORKER_TOKEN` | yes | – | Bearer token, 32–1024 printable characters. Never logged. |
| `MAILSERVER_CONTAINER` | yes (since 0.2.0) | – | Name of the docker-mailserver container, resolved on every call (Docker's name rule). |
| `PORT` | no | `8081` | HTTP port. |
| `DOCKER_SOCKET` | no | `/var/run/docker.sock` | Socket path or `tcp://host:port`. |
| `WORKER_READ_ONLY` | no | on | Anything but the literal `false` refuses every write task (`READ_ONLY`). |
| `MAX_DELETES_PER_HOUR` | no | `10` | Delete breaker: further `mailbox.delete` → `LIMIT_EXCEEDED`. |
| `TRASH_RETENTION_DAYS` | no | `14` | Deleted mail directories are purged after this. |
| `BACKUP_KEEP` | no | `50` | Backups kept per file. |
| `DKIM_KEY_BITS` | no | `2048` | 2048, 3072 or 4096. |
| `LOG_LEVEL` | no | `info` | `debug`, `info`, `warn`, `error`. Trail lines are always written. |

Missing required variables, or values the worker does not understand, end the start with
exit 1 and one JSON log line `{"level":"error","msg":"worker not started","reason":…}`.
Since 0.3.0 the reason names every problem at once, separated by `; ` (never the token's
value).

Endpoints: `GET /healthz` (no token) and `POST /v1/tasks/<task>` with
`{ "actor": …, "params": … }` → `{ ok, result | error }` (see the contract, 1.3.0).

**Quotas** (since 0.3.0; the rules are the numbered comment above `TaskMap` in the
contract). `mailbox.setQuota` (both kinds of admin) sets a mailbox's own limit in whole MiB
or removes it (`null`: the server's default applies again); `mailbox.create` takes an
optional `quotaBytes`. The worker writes `/tmp/docker-mailserver/dovecot-quotas.cf` itself,
always as `address:<n>M`, with backup and compare-and-swap like every other file, and
answers only after Dovecot reports the new limit (also when the file holds it already and
nothing is written). `status.get` → `mailserver.quota` says
whether the image's quota configuration is active (`/etc/dovecot/conf.d/90-quota.conf`)
and Dovecot's default (`doveconf -h quota_storage_size`; `0` = none), cached 300 s.
`MailboxInfo.quotaSource` is `own`, `default` or `off`; a deactivated mailbox reports the
limit it will have again; `DomainInfo.quotaAssignedBytes` and `unlimitedMailboxes` sum active
and deactivated mailboxes; a trash item carries the quota of its own, and restoring sets it
again (an own line `address:0`, "no limit" against a default, comes back as `address:0`;
the trash item shows `quotaBytes: null` for it, as for none).

*Budget.* A domain admin's request carries `budgetBytes` (a number, or `null` for none);
anybody else's must not. With a number, the worker sums the limits of the domain's other
mailboxes from the quota file and the default while it holds its write queue (never from
the request): a change that would go above it is `CONFLICT budget`, a mailbox without a
quota of its own is `CONFLICT quota_required`, lowering a limit is always allowed. An own
line the worker cannot read (written by hand, e.g. `45g`) counts with the limit Dovecot
reports for it; one Dovecot does not report either is left out of the sum, and a `warn`
counts them. A quota below what the mailbox holds is `CONFLICT usage` for everybody.

*Image finding F16.* The image finds a mailbox's line with `grep -i "<address>:"` and takes
the first hit: unanchored, `.` matching any character, comment lines included. So
`ida@x` without a line of its own takes the limit of `frida@x`. The worker therefore orders
the lines (a line some mailbox depends on goes before every other line its pattern hits)
and writes a **protective line** `address:<default>` (`0` when there is no default) for a
mailbox that would otherwise take over another's. On a server with a default limit, a
mailbox with a protective line gets a tenth of the default as grace instead of the
server's global grace (read in the image's helper, not tested with mail). A line is the
quota line of an address only when that lookup can hit it: `ida@x : 5G` (a blank before the
colon) is not `ida@x`'s line, while blanks or a UTF-8 BOM in front of the address do not
matter. A hand-written file the worker cannot order this way (it would need two lines each
before the other) is `COMMAND_FAILED` with `applied: 'no'`, and nothing is written.

The worker plans the file on every task that changes a quota or adds an active mailbox
(`setQuota`, `create`, `reactivate`, `restore`) and writes the quota line before the
account. Then it reads back from Dovecot the limit of the mailbox the task is about: a
different value is polled until the task's deadline; no row at all is polled for 10 s,
then the task goes on (adding a mailbox does not depend on Dovecot reporting it). When the
task changed the quota file, every other active mailbox's limit is read too (theirs depend
on that file alone), polled for up to 10 s until none differs or is missing. A limit that
still differs undoes the account change and the quota file: `COMMAND_FAILED` with
`rolledBack: true`. The quota file goes back only while the account is verifiably out
(the accounts file read again); when taking it out fails, or an account write's outcome is
unknown, the planned file stays, because the account could take over another mailbox's
limit without it (`rolledBack: false`, `applied: 'unknown'`). A mailbox Dovecot reports
nothing for is not a difference; one `warn` line counts them. A read of everybody that
returns nothing at all is a failure. When doveconf cannot be read, `create`, `reactivate`
and `restore` go on without planning or read-back (as 0.2.0 did, with a `warn`) only if
the quota file has no line and the request sets no quota; otherwise `COMMAND_FAILED`
with `applied: 'no'`. `delete` removes the mailbox's line (and any protective line nobody needs any
more); `deactivate` leaves the file alone, so a deactivated mailbox keeps its quota. Lines
the worker does not know stay where they are; a line written by hand counts as that
mailbox's own quota and keeps its value until somebody changes that mailbox. With quotas
off (`ENABLE_QUOTAS=0`) the worker never touches the file.

Reading tasks and the update itself write nothing: until an admin sets a quota or a mailbox
needs protection, `dovecot-quotas.cf` stays as it is (0 bytes as the image creates it).

**fail2ban thresholds** (`fail2ban.settings.get|set|reset`, server admins). fail2ban reads
`jail.conf`, `jail.d/*.conf`, `jail.local`, `jail.d/*.local` (each directory sorted; a later
value wins; a value in a jail's own section beats every `[DEFAULT]`). The worker reports the
image's values (all of those but the user copy), the common values (image overlaid by
`[DEFAULT]` of `fail2ban-jail.cf`), and per jail what `fail2ban-client get` says, which keys
the jail sets itself (`custom` sets `bantime = 180d` in the image) and whether that matches.
`set` writes the three keys into `[DEFAULT]` of `fail2ban-jail.cf` and its run-time copy
(backup, compare-and-swap, every other byte kept), then `fail2ban-client set <jail> <key>
<seconds>` for each key a jail does not set itself; `reset` removes the three keys and
applies the image's values the same way. No reload, no restart: bans and run-time
exceptions stay. A ban made since fail2ban last started has no ban time of its own, so its
end follows the jail's new `bantime`. A ban restored at fail2ban's start gets the shorter of
its own ban time and the jail's at that moment, and keeps it. `fail2ban.bans.list` therefore
takes the end from fail2ban (`get <jail> banip --with-time`, one call per jail with current
bans, within the one Python run), with the start from the database row (exact Unix seconds).
It falls back to the row's ban time when fail2ban gives none for an address. A restart of
fail2ban alone (`supervisorctl restart fail2ban`) reads the jail files again: the worker's
values stay (they are in the files), values set by hand at run time and `until_restart`
exceptions are gone.

**Signing Apple profiles** (`profile.sign`, system actor; works read-only) and
`status.get` → `mailserver.signing` (cached 300 s). The certificate is the one Postfix
names: `smtpd_tls_chain_files` (key first, then the chain) or `smtpd_tls_cert_file` /
`smtpd_tls_key_file`. Paths must match `^/[A-Za-z0-9._/-]+$`. Only the chain file is read
(`openssl x509`); the key's path goes to `openssl smime -sign -binary -nodetach -md sha256
-outform PEM -signer <chain> -inkey <key> -certfile <chain>`, nothing else ever reads it.
The profile goes in on stdin and comes back byte for byte inside the signature (base64 DER).
Not possible → `CONFLICT` with `details.reason` `unavailable`, `no_certificate`,
`self_signed` (subject = issuer) or `expired`.

Routing facts the worker computes from the files (it never changes anything for them):
`MailboxInfo.redirectedTo` (first hop: the mailbox's own alias line that leaves it out,
or the domain's catch-all when the mailbox has no line of its own) and
`AliasInfo.loginPasswordOf` (an alias with a local target is also a login name; the image
picks its password with an unanchored `grep` over the accounts file, which can hit a
different mailbox first, e.g. `frida@x` for target `ida@x`). An identity line
`addr addr` — which keeps a mailbox in a catch-all domain receiving its own mail — is
written only when asked: `alias.addTarget` with `alias` = `target`.

## What it touches in the mailserver

Read and (atomically: temp file, read back, compare-and-swap, `mv`) rewritten:
`/tmp/docker-mailserver/postfix-accounts.cf`, `postfix-virtual.cf`, `dovecot-quotas.cf` (since 0.3.0),
`opendkim/KeyTable`, `opendkim/SigningTable`, `fail2ban-jail.cf`, and the runtime copies
`/etc/opendkim/KeyTable`, `/etc/opendkim/SigningTable`, `/etc/fail2ban/jail.d/user-jail.local`.
Untouched lines stay byte for byte and in order. Every file the worker writes ends with
`\n`: a file read without one gets it on the first change (otherwise the image's own
`setup email add` can glue two accounts into one line). New key files go to `opendkim/keys/<domain>/` and
`/etc/opendkim/keys/<domain>/`. Mail directories under `/var/mail/<domain>/<local>` are
only ever renamed (never changed). Commands: `cat`, `test`, `mkdir`, `cp`, `mv`, `rm`,
`ls`, `du`, `stat`, `chown`, `install`, `find`, `doveadm quota get|kick`, `doveconf -h
quota_storage_size` (since 0.3.0, read only),
`opendkim-genkey`, `supervisorctl restart|status opendkim`, `fail2ban-client`,
`postconf -x` (TLS settings, read only), `openssl x509` (the certificate chain only) and
`openssl smime -sign` (since 0.2.0); read only: `/etc/fail2ban/jail.conf`, `jail.local`,
`jail.d/*.conf|*.local`; and
constant scripts that take values only as positional arguments: `sh` (write a temp file,
compare-and-swap with `sha512sum` + `mv`, quota read, quota configuration read, "has
mail" check, public key) and
`python3` (fail2ban database read-only, DKIM milter self-check).

The worker creates (mode 0700, root):

| Path | What |
|---|---|
| `/tmp/docker-mailserver/mailadmin/deactivated.cf` | Account lines of deactivated mailboxes, verbatim. |
| `/tmp/docker-mailserver/mailadmin/deactivated-positions.json` | Where each such line stood. |
| `/tmp/docker-mailserver/mailadmin/trash.json` | Trash index. |
| `/tmp/docker-mailserver/mailadmin/dkim.json` | Pending and retired DKIM selectors. |
| `/tmp/docker-mailserver/mailadmin/quota-protective.json` | The protective lines the worker wrote in `dovecot-quotas.cf` (address → value), since 0.3.0. A line that no longer reads exactly so counts as a quota of its own. |
| `/tmp/docker-mailserver/mailadmin/backups/<file>.<yyyymmddThhmmssZ>[-n]` | Copy of every file before it is replaced. |
| `/var/mail/.mailadmin-trash/<trashId>/maildir` | Mail directories of deleted mailboxes. |

## Restoring by hand

- **A backup:** `docker exec <ms> ls /tmp/docker-mailserver/mailadmin/backups`, then
  `docker exec <ms> cp -p /tmp/docker-mailserver/mailadmin/backups/postfix-accounts.cf.<stamp> /tmp/docker-mailserver/postfix-accounts.cf`.
  The image's change detector applies it within a few seconds. For DKIM tables copy to
  both `opendkim/` and `/etc/opendkim/`, then `supervisorctl restart opendkim`.
- **A trashed mailbox:** look up the id in `mailadmin/trash.json`; move
  `/var/mail/.mailadmin-trash/<id>/maildir` to `/var/mail/<domain>/<local>`; add the
  account with `setup email add <address> <password>`; remove the entry from `trash.json`.
- **A deactivated mailbox:** move its line from `mailadmin/deactivated.cf` back into
  `postfix-accounts.cf`.
- **The quota file:** copy `backups/dovecot-quotas.cf.<stamp>` back like the accounts file.
  Mind F16 when you edit it by hand: a mailbox whose address ends like another's takes the
  first line that matches it. The next quota task of the worker orders the file again.

## Guard rails

- **Read-only switch** (default on): write tasks answer `READ_ONLY` before any command; the
  trash purge does not run.
- **Scope** is checked before any handler runs (contract `checkScope`).
- **Serial write queue:** one change at a time; every handler re-reads what it changes.
- **Compare-and-swap in one exec:** the swap is a constant script that gets the temp
  file, the target and the SHA-512 of the target as the worker read it; it hashes the
  live file and runs `mv` only when it is unchanged, else exits 75 and renames nothing.
  The worker then re-reads, re-applies its change to the new content and tries again, at
  most three times, then `COMMAND_FAILED` with `applied: 'no'`. What remains is the gap
  between `sha512sum` and `mv` inside that one script (two process starts, a few ms in
  the test stack) instead of a full exec round trip; the image's own tools take no lock
  the worker could share.
- **Delete breaker:** at most `MAX_DELETES_PER_HOUR` deletes per rolling hour.
- **Applied check:** after an accounts/alias/quota change the worker waits until the
  image's change detector has applied exactly that content; otherwise `COMMAND_FAILED`
  with `applied: 'unknown'`. After a quota change it also waits until Dovecot reports the
  new limit (see Quotas). All waits of one task share one deadline, 60 s from its first
  write. An undo restores the files first, then waits for the detector until at most 65 s
  after the first write; when that runs out, it logs a `warn` and answers as rolled back
  (the files are back, the next pass of the detector applies them). So the worker answers
  within about 65 s on every path; the portal waits 70 s.
- **DKIM:** a new key signs only after `activatePending`, which restarts OpenDKIM alone and
  checks a locally signed test message (milter protocol, nothing is sent); on failure the
  previous tables are restored (`rolledBack: true`).
- **Trail:** one `audit` log line per write task, accepted or refused. No password, hash,
  token or private key is ever logged or returned.

## Known limits

- An account whose address starts with `-` cannot be protected: the image hands it to `grep` as options (confirmed with the image's GNU grep 3.11: `invalid option`, exit 2). The read-back then undoes quota changes that would touch it. The portal cannot create such addresses.
- Protective lines keep the default they were written with until the next quota task.
- A mailbox Dovecot never reports adds the settle window (10 s) to every quota-changing task.

## Tests

```sh
npm test                 # unit tests (local Node)
npm run test:docker      # unit tests in node:24-alpine (the one that counts)
npm run test:integration # real docker-mailserver image, project mailadmin-wdev, removed afterwards
INTEGRATION_FILTER=dkim KEEP_STACK=1 npm run test:integration
```

Image: `docker build -f packages/worker/Dockerfile -t mailadmin-worker:dev .` from the
repository root. Run it with `--read-only --cap-drop ALL`, `-e WORKER_TOKEN=…`,
`-e MAILSERVER_CONTAINER=<name of the mailserver container>` and the socket's group as a
supplementary group.
