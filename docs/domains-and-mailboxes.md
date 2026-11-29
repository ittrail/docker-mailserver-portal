---
title: Domains, mailboxes and aliases
nav_order: 5
---

# Domains, mailboxes and aliases

This page says what the portal shows and changes for domains, mailboxes, aliases, catch-alls
and deleted mailboxes, and what a mailbox owner can do without an admin.

The portal has no list of its own for these things. It reads the mail server's files through
the worker on every page: `postfix-accounts.cf`, `postfix-virtual.cf` and `dovecot-quotas.cf`.
A mailbox you create with `setup email add` shows up in the portal, and a mailbox created in
the portal is an ordinary account line. You can use both side by side.

## Who may do what

| | Server admin | Domain admin | Mailbox owner |
|---|---|---|---|
| See domains, mailboxes, aliases, trash, DNS check, DKIM keys | all domains | their domains | no |
| Add a domain, set its mailbox limit and storage budget | yes | no | no |
| Create, deactivate, reactivate and delete mailboxes | yes | in their domains | no |
| Set a password, make a link, register a recovery address | yes | in their domains | own mailbox: change the password, set a recovery address |
| Set or remove a quota | yes | in their domains, within the budget | no |
| Add and remove alias targets | yes | in their domains | no |
| Add or change a catch-all | yes | no | no |
| Restore a mailbox from the trash | yes | no | no |
| Make DKIM keys, fail2ban, admins, audit log | yes | no | no |

**Protected addresses.** A mailbox whose address is a server admin or a domain admin, or
stands in `BOOTSTRAP_SERVER_ADMINS`, can be changed by a server admin only. That covers its
password, links, recovery address, quota, deactivating, deleting, the receiving switch and
its alias lines. Otherwise a domain admin could set the password of a server admin's mailbox
and take over that person's rights. The lists mark such a mailbox as "protected".

The portal checks these rules before it sends a task, and the worker checks them again.

## Domains

![The list of domains, filtered by name: per domain the DNS state, mailboxes, aliases, storage used and domain admins, and below the list the form to add a domain](assets/screenshots/07-domains-en-1280.png)

A domain exists on a docker-mailserver as soon as a mailbox or an alias uses it. The domain
list shows every such domain and every domain added in the portal. Per domain it shows the
state of the DNS check, the number of mailboxes and aliases, the storage used, the budget
and the domain admins. The filter (name, DNS state, storage) is a plain form, so its state
is in the address and can be bookmarked.

In the picture the filter holds "eta", and the list shows the five domains whose name
contains it.
`metal-workshop.test` carries a red label that names what its DNS check found: "DKIM is
missing · check SPF and DMARC".

**Adding a domain** (server admins) does two things: the portal remembers the domain, and
the worker makes a DKIM key for it that waits for its DNS record. The page then shows every
record that belongs in the domain's DNS zone. The domain is marked "portal only" until it
has its first mailbox or alias. The portal never changes DNS itself; see
[DNS check and DKIM](dns-and-dkim.md).

The portal cannot remove a domain. A domain is gone from the mail server when its last
mailbox and alias are gone.

**Mailbox limit.** A server admin can set the highest number of mailboxes a domain may have.
Active and deactivated mailboxes both count. The limit binds domain admins, not server
admins. Empty means no limit.

The storage budget of a domain is described under [Quota and budget](quota.md).

## Mailboxes

### Creating a mailbox

The form asks for the address and for the first password:

- **A link** (the default way): the person sets their password themselves. The link is valid
  for 24 hours (`ADMIN_LINK_TTL_SECONDS`), works once, and is shown to the admin once.
- **A start password** that the admin types in.

With quotas on, the form also has a field for the quota. In a domain with a catch-all it
asks whether the mailbox receives its own mail, see
[below](#catch-all-and-send-only-mailboxes).

An address has lower-case letters, digits, dot, hyphen and underscore before the `@`, with a
letter or digit at the start and at the end.

### Passwords

Every password set through the portal follows the same rules, for owners and admins: 12 to
128 printable ASCII characters, no space at the start or end, not the address itself or its
part before the `@`, and none of 3,000 very common passwords. The worker stores it as
SHA512-CRYPT, the form `setup email add` writes.

A new password is valid at once, also in mail programs. When a password changes, open links
of the mailbox expire, its sessions at the portal end, and a notice goes to the mailbox and
to its recovery address.

### The mailbox page

[![The top of the page of the mailbox olivia@gamma.test: the notice that its quota was set to 1 GB, its state and usage, and the quota panel](assets/screenshots/v03-quota-set-en-1280-top.png)](assets/screenshots/v03-quota-set-en-1280.png)

The picture shows the top of the page.
[The whole page](assets/screenshots/v03-quota-set-en-1280.png) goes on with the forms for
the password, the link and the recovery address, and with "Deactivate or delete".

An admin can:

- set the password directly;
- make a link with which the person sets it (and have it sent to the recovery address as
  well, when there is one);
- register a recovery address. It takes effect at once, and the mailbox gets a notice;
- set or remove the quota ([Quota and budget](quota.md));
- deactivate, reactivate or delete the mailbox.

### Deactivating

A deactivated mailbox can no longer sign in, not in mail programs either. Its mail, its
quota and its settings stay, and it can be reactivated at any time with its old password.
While it is deactivated, mail to it is refused, or goes to the catch-all when the domain has
one.

The worker does this by moving the account line into a file of its own
([F12](dms-notes.md#f12-an-account-line-that-is-taken-out)). On the mail server itself the
mailbox therefore looks deleted: `setup email list` no longer shows it.

Before it deactivates or deletes, the portal lists the aliases and forwardings that point
to the mailbox, and says where its mail will go.

### Deleting and the trash

![The page that confirms a deletion: what happens, what points to the mailbox, and the address to type](assets/screenshots/10-delete-confirm-en-1280.png)

Deleting asks you to type the address. Then:

- the account is removed, and the mail directory is moved to a trash folder on the mail
  server. It is not deleted;
- the recovery address, open links and sessions of the mailbox are removed at once;
- alias lines that point to the mailbox stay. The alias page marks them "target does not
  exist".

The mail stays in the trash for 14 days (`TRASH_RETENTION_DAYS` of the worker). After that
the worker deletes it for good. Until then a **server admin** can restore the mailbox from
the tab "Trash": it comes back with its mail and its quota, with a new password or a link,
and without a recovery address. Domain admins see the trash of their domains and cannot
restore.

**The delete brake.** The worker deletes at most 10 mailboxes in any 60 minutes
(`MAX_DELETES_PER_HOUR`). Further deletions are refused until the hour has passed. This
limits what a mistake or a stolen admin session can destroy at once.

## Aliases and forwarding

[![The top of the alias page of beta.test: the banner of the catch-all with six send-only mailboxes, the note that an alias to a mailbox is also a login name, the catch-all line and a mailbox forwarding](assets/screenshots/11-aliases-catchall-en-1280-top.png)](assets/screenshots/11-aliases-catchall-en-1280.png)

The picture shows the top of the page.
[The whole page](assets/screenshots/11-aliases-catchall-en-1280.png) goes on with the
aliases of the domain, a red warning at `info@beta.test`, and the forms "Add a target" and
"Catch-all".

The alias page shows every line of `postfix-virtual.cf` for the domain, with its targets:

- an **alias**: an address that is no mailbox and delivers to one or more targets;
- a **mailbox forwarding**: a line for an address that is a mailbox. Without the mailbox
  itself among the targets, nothing arrives in the mailbox any more; the page says so and
  offers "Keep a copy in the mailbox";
- the **catch-all** of the domain.

Adding a target to an address that has no line yet makes the alias. Removing the last
target removes the line. A target can be any mail address, also one outside the server.

Two things the page tells you because the image behaves that way:

- **An alias that points to a mailbox on this server is also a login name.** With the alias
  address and the mailbox's password one signs in to that mailbox over IMAP and SMTP.
- **A red warning** appears when such a login would take the password of a different
  mailbox. That happens when the target's address is the end of another address. In the
  picture's whole page the alias `info@beta.test` points to `ida@beta.test`, and the
  warning says that the login `info@beta.test` accepts the password of `frida@beta.test`.
  See [F11](dms-notes.md#f11-alias-addresses-are-login-names).

## Catch-all and send-only mailboxes

A catch-all line (`@example.com target`) receives the mail for every address of the domain
that has no line of its own in `postfix-virtual.cf`. On docker-mailserver that includes
addresses that are mailboxes: a mailbox without a line of its own can sign in and send, but
its incoming mail goes to the target of the catch-all. This surprises most people the first
time. [F5](dms-notes.md#f5-under-a-catch-all-a-mailbox-without-a-line-of-its-own-receives-nothing)
has the measurements.

[![The top of the mailbox list of kappa.test, a domain with a catch-all: the banner names the target and two send-only mailboxes, and each of the two carries a badge and a button to switch it](assets/screenshots/08-mailboxes-catchall-en-1280-top.png)](assets/screenshots/08-mailboxes-catchall-en-1280.png)

The picture shows the top of the page.
[The whole page](assets/screenshots/08-mailboxes-catchall-en-1280.png) goes on with the form
"New mailbox", which asks in this domain whether the mailbox receives its own mail.

The portal makes this visible and lets you choose:

- A banner above the mailbox list names the catch-all and its target, and lists the
  mailboxes that are send-only because of it.
- Every such mailbox carries the badge "Send-only – incoming mail goes to …".
- In the list and on the mailbox page, "Switch to: receives its own mail" writes the line
  `address address` for the mailbox. "Switch to: send-only" removes it again.
- Creating a mailbox in such a domain asks which of the two it shall be. There is no
  preselected answer.
- Before a catch-all is added to a domain, the form lists the mailboxes that would become
  send-only.

Only a server admin can add or change a catch-all, because it redirects mail of the whole
domain.

## What a mailbox owner can do

The start page of the portal needs no account. It offers four ways:

![The start page with its four ways: forgot password, sign in with the mailbox password, sign in as admin, set up a mail app](assets/screenshots/01-start-en-1280.png)

- **Forgot your password.** The owner enters the address of the mailbox. If a confirmed
  recovery address is on file, it receives a link that is valid for 30 minutes
  (`RESET_LINK_TTL_SECONDS`) and works once. The page gives the same answer after the same
  minimum time whether the mailbox exists or not, so it cannot be used to find out which
  addresses exist. Without a recovery address an admin makes a link.
- **Sign in with the mailbox password.** For 15 minutes (`MAILBOX_SESSION_SECONDS`) the
  owner can change the password and set a recovery address. A new recovery address takes
  effect only after the link in a mail to that address was confirmed (valid for 24 hours,
  `RECOVERY_CONFIRM_TTL_SECONDS`). Until then the previous one stays. With quotas on, the
  page also shows how full the mailbox is.
- **Sign in as admin**, see [Admin sign-in](sign-in.md).
- **Set up a mail app**, see [Mail program setup](mail-clients.md).

Wrong passwords and requests for links are counted per address and per client; the limits
are in [Configuration](configuration.md#limits).

A mailbox for which the admin sign-in with the mailbox password is released has no "forgot
password" and no recovery address, see
[Admin sign-in](sign-in.md#while-an-address-is-released).
