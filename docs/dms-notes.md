---
title: Notes on the docker-mailserver image
nav_order: 13
---

# Notes on the docker-mailserver image

The worker changes a running docker-mailserver from outside, so it depends on how the image
behaves in detail. This page lists what was observed and what the portal and the worker do
about each point. The source code and the tests point here by number (`F5`, `F16`, …).

Everything below was observed with the image that the test stack pins by digest in
[`tests/stack/compose.yaml`](https://github.com/ittrail/docker-mailserver-portal/blob/main/tests/stack/compose.yaml).
That image reports `DMS_RELEASE=v16.0.1`. Other versions were not looked at. Most findings
have an automated form in
[`tests/contract/01-image-behaviour.test.ts`](https://github.com/ittrail/docker-mailserver-portal/blob/main/tests/contract/01-image-behaviour.test.ts).

In the commands, `MS` is the name of the mail server container. The example addresses
(`ida@beta.test`, `frida@beta.test`, …) are the accounts of the test stack.

| | Finding | What the portal and the worker do |
|---|---|---|
| [F1](#f1-where-the-version-is) | No `/VERSION` file; the version is in `DMS_RELEASE` | The worker reads `DMS_RELEASE` |
| [F2](#f2-the-image-appends-a-missing-final-newline) | The image appends a missing final newline to its account files | The worker always writes one |
| [F3](#f3-setup-email-list-and-setup-alias-list-can-write) | `setup email list` and `setup alias list` can write | The worker reads with `cat` |
| [F4](#f4-when-a-change-is-applied) | A change is applied when the checksum record matches, after 3 to 7 s | The worker waits for exactly that |
| [F5](#f5-under-a-catch-all-a-mailbox-without-a-line-of-its-own-receives-nothing) | Under a catch-all, a mailbox without a line of its own receives nothing | The portal shows such a mailbox as "send-only" and can switch it |
| [F6](#f6-a-restarted-container-skips-the-setup) | A restarted container does not copy the configuration files again | The worker also writes the copies the services read |
| [F7](#f7-a-new-dkim-key-does-not-sign-until-it-is-copied) | A new DKIM key signs only after a copy and a restart of OpenDKIM | The worker does both and checks the signature |
| [F8](#f8-fail2ban-counting-database-reload) | fail2ban: two matches per failed IMAP login, a database with mixed shapes, `reload` drops runtime exceptions | The worker never reloads; the portal says how many sign-ins a threshold means |
| [F9](#f9-side-effects-of-the-setup-tools) | `setup email add` can glue two accounts; `setup email del` deletes the mail at once | The worker uses neither |
| [F10](#f10-password-hashes) | Dovecot accepts more hash forms than the worker checks | Sign-in at the portal works for SHA512-CRYPT only |
| [F11](#f11-alias-addresses-are-login-names) | An alias with a local target is a login name, and can take the wrong mailbox's password | The portal says so and warns in red |
| [F12](#f12-an-account-line-that-is-taken-out) | Removing an account line ends logins at once; the mail stays | This is how the worker deactivates a mailbox |
| [F13](#f13-quota-output) | `doveadm quota get -A` lists alias users and duplicates | The worker asks for the mailboxes by name |
| [F14](#f14-hashes-in-the-process-list) | Hashes show up in the process list while the image rebuilds its user database | Nothing; the tests account for it |
| [F15](#f15-clock-steps-in-the-test-environment) | Clock steps in the test environment make Dovecot pause | Nothing in the programs; the test probes allow for it |
| [F16](#f16-the-quota-line-of-a-mailbox-is-found-by-substring) | The quota line of a mailbox is found by substring | The worker orders the lines, writes protective lines and reads back |
| [F17](#f17-quota-on-the-running-image) | `address:0` means unlimited; a mail that does not fit is refused or returned | Protective lines carry the default; the texts say "refused or returned" |
| [F18](#f18-quota-lines-that-read-differently-than-they-look) | Some quota lines are read differently than they look | The worker treats them as the image does |

## F1 Where the version is

The image has no `/VERSION` file. The version is in the container's environment and in an
image label:

<!-- {% raw %} -->

```sh
docker exec $MS printenv DMS_RELEASE        # v16.0.1
docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' "$(docker inspect -f '{{ .Image }}' $MS)"
```

<!-- {% endraw %} -->

The worker reads `DMS_RELEASE` from the container's environment (`docker inspect`) and drops
the rest of the environment at once. The portal shows it on the overview as the version of
the mail server.

## F2 The image appends a missing final newline

Every time the image reads `postfix-accounts.cf`, `postfix-virtual.cf` and some other files,
it converts CRLF to LF and appends a final newline when one is missing. That happens at
start, in every round of the change detector, and in `setup email list` and
`setup alias list`.

```sh
docker exec $MS bash -c 'F=/tmp/docker-mailserver/postfix-accounts.cf; truncate -s -1 $F; sleep 4; tail -c1 $F | od -An -c'
#   \n
docker exec $MS grep 'final newline' /var/log/supervisor/changedetector.log
# File '/tmp/docker-mailserver/postfix-accounts.cf' was missing a final newline - this has been fixed
```

The newline was back after about 2 s, and the image's own change caused a second round of
the change detector.

What follows:

- The worker accepts both shapes and always writes a final newline. A file read without one
  gets it on the first change.
- "Untouched lines stay byte for byte" is checked per line, not on the last byte of the file.

## F3 `setup email list` and `setup alias list` can write

Both go through the function of F2. A list call on a file without a final newline appends
one:

```sh
docker exec $MS bash -c 'F=/tmp/docker-mailserver/postfix-accounts.cf; truncate -s -1 $F; setup email list >/dev/null; tail -c1 $F | od -An -c'
#   \n
```

The worker reads the files with `cat` and never calls `setup … list`. So "the read-only mode
writes nothing on the mail server" holds strictly. When you compare the portal with the
server by hand, read with `cat` too.

## F4 When a change is applied

The change detector (`check-for-changes.sh`, log `/var/log/supervisor/changedetector.log`)
runs every 2 s (`DMS_CONFIG_POLL`):

1. It writes the SHA-512 of each watched file to `/tmp/docker-mailserver-config-chksum.new`.
2. If that differs from `/tmp/docker-mailserver-config-chksum`, it rebuilds the Postfix and
   Dovecot maps and reloads the services.
3. Only then it renames the new list over the old one.

So the recorded line of a file equals the SHA-512 of its content once exactly that content
is live. From a change to "applied" took 3 to 7 s: one round is 2 to 3 s, and there are two
rounds when the image edits the file itself (F2).

After a change to accounts, aliases or quotas, the worker waits until the record holds the
hash of the content it wrote. All waits of one task end 60 s after its first write. If the
record does not match by then, the task answers `COMMAND_FAILED` with `applied: 'unknown'`.

## F5 Under a catch-all, a mailbox without a line of its own receives nothing

Postfix applies a catch-all line `@domain target` to every address of the domain that has
no line `address …` of its own in `postfix-virtual.cf`. That includes addresses that are
mailboxes. The image adds no line for a mailbox. So in a domain with a catch-all, mail to
such a mailbox goes to the target of the catch-all, not to the mailbox. The expansion is
recursive: an alias whose target is such a mailbox ends at the target of the catch-all too.

Measured with real deliveries on port 25 in the test stack:

| Sent to | Situation | Arrived in |
|---|---|---|
| `second@kappa.test`, a mailbox | catch-all `@kappa.test first@kappa.test` | `first@kappa.test` |
| `first@kappa.test`, the target itself | | `first@kappa.test` |
| `hans@beta.test`, a mailbox with the line `hans@beta.test hans@beta.test` | catch-all `@beta.test dora@beta.test` | `hans@beta.test` |
| `office@beta.test`, an alias to the mailbox `emil@beta.test`, which has no line | the same catch-all | `dora@beta.test` |

The server accepted every one of these mails (`250`).

A line that names the mailbox as its own target (`address address`, an identity line) makes
the mailbox receive its own mail again. `setup alias add` refuses to write such a line
("is already defined as an account"), so it has to be written into the file.

Some operators use this on purpose: a mailbox such as `noreply@…` is only a login for
sending, and its incoming mail lands in the main mailbox. The portal therefore treats it as a
normal state and not as an error:

- The worker computes where the mail of each mailbox goes (`redirectedTo`). The portal shows
  "Send-only – incoming mail goes to …" for a mailbox without a line of its own.
- An admin can switch a mailbox to "receives its own mail" (the worker writes the identity
  line) and back (it removes the line). The worker writes an identity line only when asked.
- Creating a mailbox in a domain with a catch-all asks which of the two it shall be. There
  is no preselected answer.

See [Domains, mailboxes and aliases](domains-and-mailboxes.md#catch-all-and-send-only-mailboxes).

## F6 A restarted container skips the setup

When the marker `/CONTAINER_START` exists, the start script logs "Container was restarted.
Skipping most setup routines." and runs no setup. The marker survives `docker restart`,
stop and start, and the restart after a reboot of the host. Only a container that is created
again runs the setup.

The setup is what copies files from the configuration volume into the container:
`fail2ban-jail.cf` to `/etc/fail2ban/jail.d/user-jail.local`, `opendkim/*` to
`/etc/opendkim/`, and more. The change detector does not watch these files.

So a change to `fail2ban-jail.cf` or to the DKIM tables in the configuration volume takes
effect only when the container is created again. The worker therefore writes both places:
the file in the configuration volume, so that the change survives a new container, and the
copy the service reads, so that it holds now.

## F7 A new DKIM key does not sign until it is copied

OpenDKIM reads `/etc/opendkim/KeyTable`, `SigningTable` and `keys/`. These are copies made at
container creation (F6). `setup config dkim` writes only into the configuration volume.

Measured with a mail from a domain without a key, DKIM header read in the receiving mailbox:

| Step | DKIM signature |
|---|---|
| `setup config dkim keysize 2048 selector mail domain kappa.test` | none |
| then `supervisorctl restart opendkim` | none |
| then copy `opendkim/*` to `/etc/opendkim/`, fix owner and mode, restart OpenDKIM | `d=kappa.test; s=mail` |

`setup config dkim` never replaces an existing key file.

The worker writes new keys and the tables into both places, restarts OpenDKIM alone, and
checks a locally signed test message before it reports success. If that check fails, it
puts the previous tables back. See [DNS check and DKIM](dns-and-dkim.md#dkim).

## F8 fail2ban: counting, database, reload

fail2ban works as on any Linux host when the container has `NET_ADMIN`: real bans from real
failed logins, in nftables, with the jails `dovecot`, `postfix` and `custom`.

**Counting.** The image sets `maxretry = 6`, `findtime = 1w`, `bantime = 1w` for all jails,
and `bantime = 180d` for the jail `custom`. A threshold counts matching log lines, not
sign-ins:

- A failed IMAP login is two matches in the jail `dovecot`. So an address is banned after
  the third failed login.
- A failed SMTP AUTH on port 587 is one match in `postfix` and one in `dovecot`. So it takes
  six.

The portal's thresholds page says how many failed sign-ins a number of matches means.

**The password fingerprint.** Dovecot's "Password mismatch" line carries
`(SHA1 of given password: …)`, some hex characters of the SHA-1 of the password that was
tried. The worker replaces that part before a log line leaves it.

**The database** (`/var/lib/fail2ban/fail2ban.sqlite3`, read with `python3`, since the image
has no `sqlite3` command):

- The column `data` is a BLOB that holds JSON with the keys `failures`, `ip4`, `matches`.
- A match is either a list of three strings or one plain string, even within one row. The
  worker joins a list and takes a string as it is, as fail2ban's own code does.
- A ban made by hand (`fail2ban-client set <jail> banip`) has no matches.
- `fail2ban-client banned` prints a Python structure, not JSON.

**Restart and reload.**

| Action | Runtime exceptions (`addignoreip`) | A changed `fail2ban-jail.cf` | Bans |
|---|---|---|---|
| `docker restart` | lost | not applied (F6) | kept |
| the container is created again | lost | applied | kept |
| `fail2ban-client reload` | lost | not applied | kept |

In the jail files, `[DEFAULT] ignoreip = …` in the user file replaces the image's
`127.0.0.1/8`. A line without it removes loopback from every jail.

What the worker does:

- Unban "once" is `unbanip` per jail. "Until restart" adds a runtime `addignoreip` per jail.
  "Permanent" also writes the `ignoreip` line into `fail2ban-jail.cf` and into its runtime
  copy.
- It never calls `reload`, which would drop every runtime exception.
- Thresholds are written into both files and set at run time per jail with
  `fail2ban-client set`, for the same reason.

**After a restart fail2ban can count lines again.** It keeps its position in the log in its
database and does not always write it before it stops. On the next start it can read the
last lines again and count them as new failures. So after a restart of the mail server, an
address can start with a few remembered failures and be banned sooner than the threshold
says.

See [Fail2ban](fail2ban.md).

## F9 Side effects of the `setup` tools

- **`setup email add` on a file without a final newline glues two accounts into one line.**
  Both accounts then fail to log in. F2 keeps the window short, but a writer that leaves no
  final newline opens it again every time.
- **`setup email del` deletes the mail directory at once.** It also removes the address from
  alias lines, deletes an alias line whose only target it was, and removes the quota line.
- `setup alias add <address of a mailbox> …` is refused (F5).
- Mixed case is not handled: `setup alias add Team@Alpha.test …` finds the existing key
  without regard to case and then fails to change it.
- The image's locks are per script and do not exclude each other. `setup` and the change
  detector run at the same time.

The worker calls none of the `setup` commands. It writes the files itself, one change at a
time, always with a final newline, and it moves the mail directory of a deleted mailbox to
a trash instead of deleting it.

## F10 Password hashes

`setup email add` and `doveadm pw -s SHA512-CRYPT` store
`{SHA512-CRYPT}$6$<salt>$<hash>`, without `rounds=`.

Dovecot accepts more forms as the stored value: the bare `$6$…` without a prefix,
`{SHA512-CRYPT}$6$rounds=100000$…`, `{BLF-CRYPT}`, `{ARGON2ID}`, `{PLAIN}`.

The worker checks a password itself, against the stored hash. It can check SHA512-CRYPT:
`{SHA512-CRYPT}$6$…`, `{CRYPT}$6$…` or the bare `$6$…`, with or without `rounds=` up to
100 000. Everything else counts as a wrong password. So a mailbox whose hash somebody wrote
by hand in another scheme logs in over IMAP, but not at the portal: neither the owner's
sign-in nor the admin sign-in with the mailbox password works for it. Passwords set through
the portal or with `setup email` have the form the worker can check.

## F11 Alias addresses are login names

With quotas enabled (`ENABLE_QUOTAS=1`, the image's default), the image adds every alias
that has a local mailbox as its target to Dovecot's user database. The alias address is then
a login name for IMAP and SMTP. It opens the target's mail directory with the target's
password.

The image finds that password with an unanchored text search for the target's address in
the accounts file and takes the first line that matches. If the target's address is the end
of another address that comes earlier in the file, the alias gets that other mailbox's
password:

| Alias | Target | Earlier account line | The alias login takes the password of |
|---|---|---|---|
| `team@alpha.test` | `carl@alpha.test` | none that matches | `carl@alpha.test` |
| `info@beta.test` | `ida@beta.test` | `frida@beta.test` | `frida@beta.test` |

In the second case Frida's password opens Ida's mailbox through `info@beta.test`. After Ida's
account line is taken out, the search still finds Frida, so that login keeps working.

The fault is in the image, and the portal does not repair it:

- The alias page says that an alias with a local target is also a login name.
- The worker computes for every alias whose password its login would take
  (`loginPasswordOf`). When that is not the target's own, the portal shows a red warning on
  the alias page and in the dialog that deactivates the target.
- The admin sign-in with the mailbox password does not accept alias login names. The worker
  checks against the account line of the address itself.

## F12 An account line that is taken out

Taking the line of a mailbox out of `postfix-accounts.cf` ends its logins about a second
later. Mail from outside is then refused with `550 5.1.1 … User unknown in virtual mailbox
table`, or goes to the target of the catch-all when the domain has one (F5). The mail
directory stays. Putting the line back makes everything work again, with the old password.

This is how the worker deactivates a mailbox: it moves the account line into a file of its
own and back.

## F13 Quota output

`doveadm -f tab quota get -A` prints two rows per entry of the user database, `STORAGE` in
KiB and `MESSAGE`. A mailbox without a limit shows `-`.

`-A` walks the user database, so it also lists the alias login names of F11, and it lists a
mailbox that is also an alias twice.

The worker does not use `-A`. It asks for exactly the mailboxes of the accounts file.

## F14 Hashes in the process list

While the change detector rebuilds Dovecot's user database, it runs one short-lived `grep`
per account whose arguments hold that account's password hash. Whoever can run `ps` in the
container, or as root on the host, can catch them while a change is applied. No plain
password is involved.

This belongs to the image. The worker runs no such command. The test that samples the
process list during a password change leaves these processes of the image out of its hash
check, counts them, and still checks every line for plain passwords.

## F15 Clock steps in the test environment

On the development machine the clock of the Docker virtual machine stepped back by up to
2.5 s about once a minute under load. Dovecot then pauses ("Time moved backwards by … seconds,
waiting … until new services are launched again"). Three effects were seen in test runs:

1. A delivery over LMTP in that moment is deferred. Postfix delivers it minutes later.
2. A submission right after a Dovecot reload is dropped ("no SASL authentication
   mechanisms"), and Postfix then holds the submission service back for 60 s
   (`service_throttle_time`).
3. An IMAP login that Dovecot had just accepted is aborted ("Internal login failure"). No
   failed password is counted.

A mail program would try again in each case. A server with a synchronised clock should not
show this at all.

The programs do nothing about it. The test probes do: they flush the queue while they wait
for a mail, open a dropped submission session again before AUTH, and repeat an IMAP login
once when Dovecot's log shows exactly this pair of lines. The test stack also sets
`service_throttle_time = 5s`, which is a deviation from the image's default for tests only.

## F16 The quota line of a mailbox is found by substring

The image reads the limit of an account from `dovecot-quotas.cf` with

```sh
grep -i "${MAIL_ACCOUNT}:" /tmp/docker-mailserver/dovecot-quotas.cf
```

and takes the first line that matches. The pattern is not anchored, a dot matches any
character, and case is ignored. It is the same kind of search as in F11.

Measured by calling the image's own function with quota files written for the purpose:

| Quota file, in this order | Account asked | Limit the account gets |
|---|---|---|
| `frida@beta.test:5120M` | `ida@beta.test` | `5120M`, Frida's |
| `frida@beta.test:5120M` | `gert@beta.test` | none |
| `frida@beta.test:5120M`, then `ida@beta.test:1024M` | `ida@beta.test` | `5120M`, Frida's line comes first |
| `ida@beta.test:1024M`, then `frida@beta.test:5120M` | `ida@beta.test` | `1024M` |
| `anna@betaXtest:300M` | `anna@beta.test` | `300M`, the dot matches any character |
| `IDA@beta.test:700M` | `ida@beta.test` | `700M` |

So a mailbox whose address is the end of another mailbox's address takes that mailbox's
limit, unless a line of its own comes earlier in the file. With `setup quota set`, a quota
for `frida@beta.test` also limits `ida@beta.test`.

Also read there:

- **Grace.** The image adds a grace of a tenth of the number as it is written: `5120M`
  gives `512M`, but `5G` gives `0G`.
- **Format.** `setup quota set` accepts `^([0-9]+(B|k|M|G|T)|0)$` with binary units.
- **Default.** `quota_storage_size` comes from `POSTFIX_MAILBOX_SIZE_LIMIT`.
- **Warnings.** At 80 % and at 95 % the image delivers a mail "quota warning" from
  `postmaster@<domain>` into the mailbox.
- With `ENABLE_QUOTAS=0` the image moves its quota configuration away and removes the check
  in Postfix.

What the worker does, on every task that changes a quota or adds an active mailbox:

- It writes whole `M`, so the grace is a real tenth.
- It orders the lines: a line that a mailbox depends on comes before every other line its
  pattern matches.
- For a mailbox that would otherwise take another's limit, it writes a **protective line**
  of its own (see F17 for its value). The portal does not show a protective line as a quota.
- It reads back from Dovecot which limits now hold. If a limit differs from the plan, it
  undoes the change and answers with an error.

See [Quota and budget](quota.md).

## F17 Quota on the running image

Measured on the running image with `ENABLE_QUOTAS=1` and a default limit set.

- **A change is applied in about 2 s**, without a restart. Taking a line out brings the
  default back the same way.
- **`address:0` means unlimited**, also while a default is set. It does not mean "use the
  default". So a protective line (F16) carries the default's value when there is a default,
  and `0` when there is none.
- **An alias login name (F11) gets its target's limit, but a mail directory of its own.**
  It does not share the target's storage.
- **A mail that does not fit is never kept or lost.** It is refused or returned:

| Case | What happens |
|---|---|
| From outside, the sending server announces the size (`MAIL FROM … SIZE=`), the mail does not fit | Refused at once: `552 5.2.2 … Mailbox is full`. The sender gets the error from their own server |
| From outside without a size, from a mailbox of this server, or to an alias of the full mailbox | Accepted, then returned to the sender as "Undelivered Mail Returned to Sender" |

- **With a grace** (every quota set through the portal has one of at least 1 MB): a mailbox
  at or over its limit refuses every mail from outside at once, with a size or without.
  Below the limit, only a mail whose announced size is more than what is left plus the grace
  is refused at once.
- **Dovecot counts a bare LF as CRLF.** 10 MiB of mail written with LF line ends showed as
  10 373 KiB.
- **Warnings.** The mailbox received the two mails "Your mailbox is now 80% full." and
  "… 95% full.".

Not measured: whether a mail that fits into the grace is stored, the extra 50 MB of the
`Trash` folder, the warning when a mailbox falls back under 100 %, POP3 and Sieve on a full
mailbox, and how a mail program shows the quota.

For the portal: its texts say that a mail to a full mailbox is "refused or returned to the
sender". Its usage bar stops at 100 %, and it shows "full" from 100 %.

## F18 Quota lines that read differently than they look

The lookup of F16 is followed by a split at the colon, and a limit holds only when that
gives exactly two fields. Checked with the image's own tools:

| File | Lookup for | What the image finds |
|---|---|---|
| `anna@beta.test:1G`, `-e@beta.test:2G` | `-e@beta.test` | `anna@beta.test:1G`. `grep` reads `-e` as an option and `@beta.test:` as the pattern, so the account gets the first line of its whole domain |
| the same | `-x@beta.test` | Nothing: `grep: invalid option`. No limit of its own at all |
| `ida@beta.test : 5G`, then `frida@beta.test:7G` | `ida@beta.test` | `frida@beta.test:7G`. A line with a blank before the colon does not match its own address |
| a UTF-8 byte order mark, then `ida@beta.test:1G` | `ida@beta.test` | The line; the limit holds |
| `ida@beta.test:1G` with CRLF | `ida@beta.test` | The line; the value keeps the CR. What Dovecot does with it was not measured |

What follows for the worker:

- A line with a blank before the colon is not the quota of the address it names. A blank or
  a byte order mark before the address does not matter.
- An account whose address starts with `-` cannot be protected by ordering lines. The portal
  cannot create such an address.
- Lines the worker writes have none of these shapes. For a file edited by hand, the
  read-back from Dovecot decides.
