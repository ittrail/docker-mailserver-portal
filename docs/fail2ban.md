---
title: Fail2ban
nav_order: 8
---

# Fail2ban

docker-mailserver bans an IP address after too many failed logins when fail2ban is on
(`ENABLE_FAIL2BAN=1`, and the container needs the capability `NET_ADMIN`). The usual support
case follows: somebody typed an old password into a mail program a few times, and now
nothing works from their office.

The pages under "Bans" are for that case. They are for server admins only. Without a running
fail2ban in the mail server the worker's fail2ban tasks fail, and the pages show an error.

## The ban list

![The ban list with three bans. The first is opened: the address that was tried, the five latest log lines, and the form to unban with its three choices](assets/screenshots/14-fail2ban-en-1280.png)

The list shows the banned addresses of all jails, newest first, 50 per page. Per address:

- the jails that banned it, since when and until when;
- the number of failures;
- the addresses that were tried from it, the most frequent first (at most 20);
- the latest matching log lines (at most 5).

You can filter by the address that was tried, by an IP address or its start, by domain and
by jail. To help a person, filter by their mail address: the ban that names it is their
office or their phone. In the picture the first ban names `lea@beta.test` as the address
that was tried.

Dovecot's log line for a wrong password contains a few characters of a hash of the password
that was tried. The worker removes that part before a log line leaves it, so the portal
never shows it.

## Unbanning

"Unban" lifts the ban in every jail that holds it. It asks how:

| Choice | What it does | How long it holds |
|---|---|---|
| Once | Lifts the ban | The address is banned again after the next failures |
| Until the mail server restarts | Lifts the ban and tells fail2ban to ignore the address | Until the mail server or fail2ban restarts |
| Never ban it again | Lifts the ban, and writes the address into the mail server's `fail2ban-jail.cf` as an exception. A note is required: who, and why | Until a server admin removes the exception |

A person who still has the wrong password in a mail program is banned again within minutes
after "once". Fix the password first, or choose "until the mail server restarts".

## Exceptions

![The exceptions page after an address was added: three exceptions at run time with their jails, three permanent ones, the new one with its note, who added it and when, and the form to add one](assets/screenshots/15-ignores-en-1280.png)

The page "Exceptions" shows what fail2ban ignores:

- **At run time:** what fail2ban ignores right now. An entry without a permanent
  counterpart is gone after the mail server restarts.
- **Permanent:** the entries of `fail2ban-jail.cf`, each with its note, who added it and
  when.

A server admin can add a permanent exception by hand, for an address or for a network. A
network may be at most a /16 for IPv4 and a /32 for IPv6, so nobody switches fail2ban off
for half the internet by a typing mistake. Each entry can be removed again.

The worker writes a permanent exception into the file in the configuration volume and into
the copy fail2ban reads, and sets it at run time. It never runs `fail2ban-client reload`,
because a reload drops every run-time exception
([F8](dms-notes.md#f8-fail2ban-counting-database-reload)).

If your `fail2ban-jail.cf` already has an `ignoreip` line, the portal shows its entries as
permanent exceptions without a note.

## Thresholds

[![The top of the thresholds page after saving: the values in force, below them the values of the image, and the list of what each jail applies](assets/screenshots/19-f2b-settings-en-1280-top.png)](assets/screenshots/19-f2b-settings-en-1280.png)

The picture shows the top of the page.
[The whole page](assets/screenshots/19-f2b-settings-en-1280.png) goes on with the form
"Change the values" and the button "Restore the image values".

The page "Ban thresholds" sets when fail2ban bans and for how long, for all jails together:

| Value | Meaning | Allowed |
|---|---|---|
| Matches before a ban | fail2ban's `maxretry` | 2 to 100 |
| Period | `findtime`: the matches must fall into this time | 10 minutes to 30 days |
| Ban duration | `bantime` | 10 minutes to 365 days. There is no permanent ban |

What the page tells you besides:

- **How many failed sign-ins a number of matches means.** fail2ban counts log lines, not
  sign-ins. One failed sign-in over IMAP, POP3 or webmail makes two matches. With the image's
  6 matches an address is banned after the third wrong password.
- **The values of the image**, so that you see what you are changing, and a button "Restore
  the image values".
- **Jails with values of their own.** A jail that sets a value itself keeps it. In the image
  the jail `custom` has its own ban duration.
- **A jail that did not take a new value at run time.** The value is in the configuration
  then and applies once the mail server container is created again.

A changed ban duration also moves the end of current bans, for bans made since the mail
server last started. Older bans keep their end.

The worker writes the three values into `[DEFAULT]` of `fail2ban-jail.cf`, and sets them at
run time per jail. Bans and run-time exceptions stay; nothing is restarted.

## Good to know

- **Webmail counts double.** A webmail in front of the mail server signs in over IMAP, so
  every wrong password there makes two matches. fail2ban bans the address the IMAP
  connection comes from. If that is the webmail's own address for every user, a few wrong
  passwords ban the webmail for everybody.
- **The portal's own sign-ins are not seen by fail2ban.** The portal checks mailbox
  passwords through the worker, not over IMAP. Its own limits apply instead, see
  [Configuration](configuration.md#limits).
- After a restart of the mail server, fail2ban can count a few old log lines again, so an
  address can be banned sooner than the threshold says
  ([F8](dms-notes.md#f8-fail2ban-counting-database-reload)).
- Every unban, every exception and every change of the thresholds is in the audit log.
