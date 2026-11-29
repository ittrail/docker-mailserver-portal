---
title: Overview
nav_order: 1
---

# docker-mailserver-portal

A web portal for a mail server that runs
[docker-mailserver](https://github.com/docker-mailserver/docker-mailserver). Mailbox owners
reset and change their passwords themselves, the admins of a domain manage its mailboxes
and aliases, and the operator of the server gets pages for domains, quotas, DNS, DKIM and
fail2ban.

This is an independent project. It is not affiliated with or endorsed by the
docker-mailserver maintainers.

## Who it is for

You run docker-mailserver with accounts in its files (`postfix-accounts.cf`, not LDAP), and
you are tired of doing every password reset, every new mailbox and every unban yourself on
the command line. Or your customers ask for a place where they can do these things
themselves.

| Role | Who | What they do in the portal |
|---|---|---|
| Mailbox owner | Anybody with a mailbox. No account needed | Reset a forgotten password by a link to a recovery address, change the password, set the recovery address, see how full the mailbox is, get the settings for a mail program |
| Domain admin | The person responsible for one or more domains, a customer for example | Create, deactivate and delete mailboxes, set passwords and quotas, manage aliases and forwardings, see the DNS check and the DKIM keys of their domains |
| Server admin | You | Everything a domain admin can do, for all domains. Also: add domains, set limits and budgets, change DKIM keys, restore deleted mailboxes, unban addresses and set fail2ban's thresholds, appoint admins, read the audit log |

The pages are in German and English. The language follows the browser, and every page has
a switch.

## How it is built

The portal consists of two programs next to the mail server:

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

- **The portal** (`mailadmin-portal`) serves the web pages. It keeps its own state in a
  small SQLite database: who is an admin, recovery addresses, limits, the audit log. It has
  no access to the mail server's files and no Docker socket. For every change it sends a
  task to the worker.
- **The worker** (`mailadmin-worker`) is the only part that touches the mail server. It
  accepts a fixed list of 29 tasks from the portal, checks each one again, and carries it out
  with commands inside the mail server container. For that it needs the Docker socket.
  [Security](security.md) says plainly what that means and what limits it.
- **docker-mailserver** stays what it is. The portal adds no database and no daemon to it.
  Mailboxes, aliases and quotas remain lines in its files, and you can go on using
  `setup email add` and the other tools next to the portal.

## What it does not do

- It is no webmail. It can link to yours.
- It never changes DNS. It shows the records to enter and checks them.
- It does not work with accounts in LDAP.
- It has no second factor of its own for admins. Use a sign-in service for that, see
  [Admin sign-in](sign-in.md).

## Tested with

- docker-mailserver 16.0.1, the image pinned by digest in the test stack.
  [Notes on the image](dms-notes.md) lists the behaviour the worker depends on.
- `linux/amd64` with the full test run. The images are also built for `linux/arm64`; there
  they are only started, not tested.

## Where to go next

| If you want to | Read |
|---|---|
| Try it | [Installation](install.md) |
| Look up a setting | [Configuration](configuration.md) |
| Decide how admins sign in | [Admin sign-in](sign-in.md) |
| Know what the pages do | [Domains, mailboxes and aliases](domains-and-mailboxes.md), [Quota and budget](quota.md), [DNS check and DKIM](dns-and-dkim.md), [Fail2ban](fail2ban.md), [Mail program setup](mail-clients.md) |
| Run it | [Operations](operations.md), [Upgrading](upgrading.md) |
| Judge the risk | [Security](security.md) |
| Understand the oddities of the image | [Notes on the docker-mailserver image](dms-notes.md) |
| Change the code | [Development](development.md) |
