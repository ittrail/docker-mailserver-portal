---
title: DNS check and DKIM
nav_order: 7
---

# DNS check and DKIM

**The portal never changes DNS.** It has no access to any DNS provider. It shows which
records belong in a domain's zone, with a button to copy each, and it checks what the zone
really holds. Entering the records stays with you or your customer.

## The DNS check

[![The top of the DNS page of metal-workshop.test: when the check last ran, the result as a red label, the button to check now, and the MX check with the record to enter, its level, what DNS holds and which server answered](assets/screenshots/12-dns-mixed-en-1280-top.png)](assets/screenshots/12-dns-mixed-en-1280.png)

The picture shows the top of the page.
[The whole page](assets/screenshots/12-dns-mixed-en-1280.png) goes on with SPF, DKIM and
DMARC and with the records for automatic setup. The domain in it has mixed results: MX is
fine, SPF and DMARC stand at "check", and DKIM at "missing or wrong". The label at the top
sums that up as "DKIM is missing · check SPF and DMARC".

Every domain has a tab "DNS". Per check it shows the record to enter, what DNS holds at the
moment, which server answered, a level and a reason in words.

| Check | Fine (green) | Check (yellow) | Missing or wrong (red) |
|---|---|---|---|
| **MX** | Points to `MAIL_SERVER_NAME` only | Points to this server and to others | No MX record |
| **SPF** | Allows `MAIL_SERVER_IP` and ends in `-all` or `~all` | Allows it, but ends in `?all` or has no `all` | No record, more than one record, a broken record or one that needs more than 10 lookups, `+all`, or a record that does not allow this server |
| **DKIM** | The record holds exactly the key the mail server signs with | | No record, a different key, or no key is active for the domain |
| **DMARC** | A valid record with a report address (`rua`). `p=none` counts as valid | A valid record without `rua` | No record, more than one, no `p=`, or an invalid one |

More about how it works:

- **The domain's own name servers are asked first.** So a record entered a minute ago shows
  at once, without waiting for caches. When none of them answers, the check asks the
  resolvers of `DNS_PUBLIC_RESOLVERS`.
- **SPF is evaluated, not compared.** The check follows `include`, `a`, `mx` and `redirect`
  as a receiving server would, with the limit of 10 lookups, and tests whether the result
  allows `MAIL_SERVER_IP`. Your record does not have to look like the suggestion. Macros are
  not expanded, and `exists` and `ptr` never match.
- **The suggestions are settings.** `DNS_SPF_SUGGESTION` and `DNS_DMARC_SUGGESTION` say what
  the page proposes; see [Configuration](configuration.md#dns-check-and-dkim).
- **When it runs:** once a day for all domains, from the hour `DNS_CHECK_HOUR_UTC` on, and
  whenever an admin presses "Check now". Server admins and domain admins can both do that.
- **Where the result shows:** as a label in the domain list ("DNS fine", "check DNS", "DNS
  faulty", with the names of the failed checks), as a filter there, and in two counters on
  the overview.

Two states are no errors:

- **Mail runs elsewhere.** When the MX of a domain points to another mail server, the single
  checks are not rated.
- **Not in public DNS.** A domain that no name server knows (a new domain, or an internal
  name) has a label of its own and does not count as faulty.

### Records for automatic setup

Below the four checks, the page lists optional records with which mail programs find their
settings themselves: a CNAME `autoconfig.<domain>`, and SRV records for autodiscover, IMAP,
POP3 and outgoing mail. Each one shows as present, missing or different. They never change
the level of the domain. [Mail program setup](mail-clients.md) explains them.

## DKIM

![The DKIM page of metal-workshop.test: no key is active, and a new key with the selector mail202611 waits for its DNS record, which the check reports as missing](assets/screenshots/13-dkim-pending-en-1280.png)

The tab "DKIM" shows the key the mail server signs the domain's mail with, a new key that is
waiting, and retired keys. Server admins and domain admins see it. Only server admins can
change keys.

A domain you add in the portal gets a new key at once, which waits for its DNS record like
any new key. For a domain that already signs, the portal shows the key it finds in the mail
server's OpenDKIM tables.

### Changing the key

Changing a key without losing signatures takes four steps. The portal keeps them in order:

1. **Make a new key.** The worker creates it next to the active one. Nothing changes for
   outgoing mail: it is still signed with the active key. The selector is `mail` plus year
   and month, for example `mail202611`. The key has 2048 bits unless `DKIM_KEY_BITS` of the
   worker says otherwise.
2. **Enter its DNS record.** The page shows name and value, the value on one line and split
   into strings of at most 255 characters, as some DNS providers need it.
3. **Switch.** The button works only when the DNS check finds exactly the new key under the
   new selector. Otherwise the portal refuses and says why. On a switch the worker changes
   the mail server's tables, restarts OpenDKIM alone, and checks with a test message that
   the mail server now signs with the new key. Nothing is sent for that. If the check fails,
   the worker puts the previous tables back, and the old key stays active.
4. **Remove the old DNS record later.** The old key moves to "Retired keys". Mail signed
   with it may still be on its way, so its DNS record should stay for a while. The page
   names the day from which the record may go: 7 days after the switch.

A new key that is not wanted after all can be discarded before the switch.

### What you should know about docker-mailserver here

On docker-mailserver a key made with `setup config dkim` does not sign until the container
is created again, because OpenDKIM reads copies of the key tables
([F7](dms-notes.md#f7-a-new-dkim-key-does-not-sign-until-it-is-copied)). The worker writes
both places, so a key switched in the portal signs at once and still does after the
container is created again.

The private keys stay on the mail server. The portal never sees one, and the worker returns
only the public part.
