---
title: Quota and budget
nav_order: 6
---

# Quota and budget

A **quota** is the storage limit of one mailbox. Dovecot enforces it. A **budget** is a
limit on the quotas a domain's admins may hand out. Only the portal and the worker know it.

Both exist only when the mail server runs with quotas (`ENABLE_QUOTAS=1`, the default of
docker-mailserver). With `ENABLE_QUOTAS=0` the portal shows no quota fields, and the status
panel of the overview says that quotas are off.

## Quota per mailbox

[![The top of the page of the mailbox olivia@gamma.test, which has no quota yet: its state and usage, and the quota panel with the size 1 GB filled in](assets/screenshots/v03-quota-form-en-1280-top.png)](assets/screenshots/v03-quota-form-en-1280.png)

The picture shows the top of the mailbox page; the other forms follow on
[the whole page](assets/screenshots/v03-quota-form-en-1280.png).

- **Who:** server admins, and domain admins in their domains. For a protected address only
  server admins.
- **Where:** a field when a mailbox is created, and a panel on the mailbox page.
- **Size:** whole MB, from 10 MB to 1 TB, in MB or GB. Sizes count as the mail server counts
  them: 1 GB is 1024 MB.
- **No guessing.** An entry with a dot or comma and exactly three digits after it, such as
  `50.000` or `1,024`, is refused, because it can mean 50 or 50000. Write thousands without a
  separator and a fraction as `5.5`.
- **Not below the usage.** A quota smaller than what the mailbox already holds is refused,
  and the message names the usage.
- **"Remove quota"** brings back the server's default, which is docker-mailserver's
  `POSTFIX_MAILBOX_SIZE_LIMIT`. The page names that default. Without a default the mailbox
  is unlimited.
- A deactivated mailbox keeps its quota. A deleted mailbox keeps it in the trash and gets it
  back when it is restored.

The worker writes the quota into `dovecot-quotas.cf` as `address:<n>M` and answers only after
Dovecot reports the new limit. A quota you set with `setup quota set` shows up in the portal
too.

## What a full mailbox does

The form says it, and so does the owner's page, because people ask:

- **A mail that does not fit is refused or returned to the sender.** It is never stored and
  never silently lost. Which of the two happens depends on how the mail arrives; the sender
  gets an error message either way. The measurements are in
  [F17](dms-notes.md#f17-quota-on-the-running-image).
- **Before that the mail server sends two warning mails into the mailbox**, at 80 and at 95
  percent.
- A quota set through the portal has a grace of a tenth on top. docker-mailserver sets that
  up, not the portal.

## Usage

- The mailbox list shows "3.2 GB of 5 GB" per mailbox, with the label "nearly full" from
  90 % and "full" from 100 %.
- The owner sees the same with a bar on their own page, after signing in with the mailbox
  password.

![The owner's page at phone width: the storage block with "3 of 10 MB" and a bar, and below it the forms for the password and the recovery address](assets/screenshots/v03-owner-usage-en-360.png)

- The overview has two counters, each a link to the filtered list: "Mailboxes nearly full"
  and "Domains over budget".
- The domain list shows usage and budget per domain and can be filtered for domains over
  budget and domains with nearly full mailboxes. The mailbox list can be filtered for
  mailboxes without a quota and for full ones.

## Budget per domain

![The overview of gamma.test after its budget was set to 50 GB: the storage block with used, assigned and still to assign, the note on mailboxes without a quota, and the forms for the budget and the mailbox limit](assets/screenshots/v03-storage-block-en-1280.png)

A server admin sets the budget on the domain page, next to the mailbox limit. Empty means no
budget. The size is in whole MB from 10 MB up, written like a quota.

- **What it limits:** the quotas of all mailboxes of the domain, active and deactivated, may
  not add up to more than the budget. Mailboxes in the trash do not count. It is a limit on
  what is assigned, not on what is used.
- **A mailbox without a quota of its own** counts with the server's default. When the server
  has no default, such a mailbox is unlimited and does not count; the domain page says how
  many there are and links to them.
- **Whom it binds:** domain admins, when they create a mailbox and when they set a quota. In
  a domain with a budget every new mailbox needs a quota, and a domain admin cannot remove
  one. Lowering a quota is always allowed.
- **Whom it does not bind:** server admins. They get a warning when a change takes the
  domain over its budget.
- When more is assigned than the budget (after a server admin lowered the budget, for
  example), domain admins can only lower quotas until the sum fits again.
- The domain list and the overview call a domain "over budget" when more is assigned than
  the budget, or when more is used than the budget.

The worker checks the budget itself, while it holds the quota file, from the file and not
from what the portal sent. So two requests at the same moment cannot overrun it together.

The budget is stored in the portal's database, not on the mail server. It is lost with the
database; the quotas are not. See [Operations](operations.md#what-is-lost-with-the-database).

## Why the quota file can hold lines you did not set

docker-mailserver looks up the quota of a mailbox with a text search that is not anchored
([F16](dms-notes.md#f16-the-quota-line-of-a-mailbox-is-found-by-substring)). A mailbox whose
address is the end of another address, `ida@example.com` and `frida@example.com` for
example, would take the other mailbox's limit.

The worker prevents that. On every task that changes a quota or adds a mailbox it orders
the lines of `dovecot-quotas.cf`, and where ordering is not enough it writes a **protective
line** for the mailbox at risk. That line carries the server's default (or `0`, which means
unlimited, when there is none), so the mailbox keeps what it would have had. Then the worker
reads back from Dovecot which limits hold for every active mailbox. If one differs from the
plan, it undoes the change and reports an error.

What this means for you:

- `dovecot-quotas.cf` can contain lines for mailboxes that have no quota in the portal.
  Leave them.
- The portal does not show a protective line as a quota.
- If you edit the file by hand, keep in mind that the first matching line wins. The next
  quota task of the worker orders the file again.
- As long as nobody sets a quota and no mailbox needs protection, the worker does not touch
  the file.

## Audit

Every change is in the audit log with the old and the new value: budget set, quota set,
quota removed.
