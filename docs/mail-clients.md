---
title: Mail program setup
nav_order: 9
---

# Mail program setup

The portal answers the question every mailbox owner asks: "what do I enter in my mail
program?" It does so in four ways:

| Way | For | What it needs from you |
|---|---|---|
| The page `/setup` | Everybody. It lists the settings to type in | Nothing |
| An Apple profile | iPhone, iPad, Mac | Nothing |
| Autoconfig | Thunderbird and other programs that use Mozilla's format | Per domain: a DNS record, and a host with a certificate at the reverse proxy |
| Autodiscover | Classic Outlook | Per domain: a DNS record |

None of this changes the mail server. The portal only tells mail programs what your server
offers, and you say what that is with the settings `CLIENT_IMAP`, `CLIENT_POP3`,
`CLIENT_SMTP` and `CLIENT_SIEVE`
([Configuration](configuration.md#mail-programs)). The defaults are IMAP on 993 with TLS and
143 with STARTTLS, and outgoing mail on 465 with TLS and 587 with STARTTLS. POP3 and
ManageSieve are offered only when you set them. The first entry of each list is the
recommended one.

## The page `/setup`

[![The top of the page /setup: the rule for user name and password, and the form that makes the profile for iPhone, iPad and Mac](assets/screenshots/18-setup-en-1280-top.png)](assets/screenshots/18-setup-en-1280.png)

The picture shows the top of the page.
[The whole page](assets/screenshots/18-setup-en-1280.png) goes on with the settings to type
in: IMAP, POP3, outgoing mail and ManageSieve, as the test stack offers them.

The page is public and needs no sign-in. The start page links to it. It shows:

- the rule for the user name (always the whole mail address) and which password to use;
- one block per offered service with server, port, encryption and sign-in method, the
  recommended entry first;
- the form for the Apple profile;
- a link to the webmail, when `WEBMAIL_URL` is set, and a link to "forgot password".

The server name on the page is `MAIL_SERVER_NAME`.

## Apple profile

The owner enters the mail address on `/setup`, optionally their name, and downloads a
profile (`.mobileconfig`). On the device they install it and are asked for the password
only. Loading the profile again replaces the installed one; no second account appears.

- **The profile holds no password.** It holds the address as user name, the first entry of
  `CLIENT_IMAP` and the first of `CLIENT_SMTP`.
- **It is made for domains of this server only.** For any other entry the page gives one
  neutral answer. Whether a mailbox exists is neither checked nor said.
- **Signing.** With `APPLE_PROFILE_SIGNING=auto` (the default) the worker signs the profile
  inside the mail server container, with the certificate Postfix uses. The private key never
  leaves that container. The page names the signer. The profile goes out unsigned when the
  certificate is self-signed, expired or missing, when signing is `off`, and above 60
  signed profiles a minute. An unsigned profile works all the same; the device marks it as
  "unsigned".
- **Not verified on a device:** whether an Apple device shows a signed profile as
  "Verified". That depends on the certificate chain, and no test covers it.

## Autoconfig (Thunderbird and others)

Thunderbird asks for `https://autoconfig.<domain>/mail/config-v1.1.xml?emailaddress=…` when
somebody adds an account. The portal answers that request for every domain of the mail
server, with every IMAP, POP3 and SMTP entry you offer. It also answers
`/.well-known/autoconfig/mail/config-v1.1.xml`.

Per domain you need two things:

1. **A DNS record** that points `autoconfig.<domain>` to the portal:

   ```text
   autoconfig.example.org.   CNAME   mailadmin.example.com.
   ```

2. **A host at the reverse proxy** for `autoconfig.example.org`, with a certificate for
   exactly that name, that forwards to the portal and passes the `Host` header on unchanged.

Under such a host name the portal answers only the setup addresses and `/healthz`. Every
other address is a plain `404` without a cookie, so the portal's pages are not reachable
under your customers' names.

## Autodiscover (classic Outlook)

Classic Outlook finds the portal through an SRV record. No host and no certificate per
domain are needed, because the record points to the portal's own name:

```text
_autodiscover._tcp.example.org.   SRV   0 0 443 mailadmin.example.com.
```

Outlook then sends a `POST` to `https://mailadmin.example.com/autodiscover/autodiscover.xml`,
and the portal answers with IMAP, SMTP and, when offered, POP3.

The new Outlook does not ask other servers for settings. For people who use it there is the
page `/setup`.

## SRV records for other programs

Some programs look up the servers by SRV records (RFC 6186, RFC 8314). They point to the
mail server, not to the portal:

```text
_imaps._tcp.example.org.         SRV   0 1 993 mail.example.com.
_submissions._tcp.example.org.   SRV   0 1 465 mail.example.com.
_pop3s._tcp.example.org.         SRV   0 1 995 mail.example.com.
```

The portal suggests a record only for a service you offer with TLS: the first `tls` entry of
`CLIENT_IMAP` and of `CLIENT_SMTP`, and of `CLIENT_POP3` when there is one.

## The DNS page shows all of these

You do not have to work the records out. The DNS page of every domain has a group
"Automatic setup (optional)" with the exact records for your installation, each with a copy
button and a state: present, missing or differs. A missing record is never an error and
never changes the DNS level of the domain. See [DNS check and DKIM](dns-and-dkim.md).

![The group "Automatic setup (optional)" on the DNS page of metal-workshop.test: the CNAME for autoconfig, the SRV record for autodiscover, and the SRV records for IMAP, POP3 and outgoing mail, each with a copy button and the state "missing"](assets/screenshots/12-dns-auto-setup-en-1280.png)

In the picture the portal of the test stack is `mailadmin.test` and its mail server is
`mx1.example.test`. The records for autoconfig and autodiscover point to the portal, the
three others to the mail server.

## Checking by hand

You can ask the portal directly, without any DNS record. Use a domain of your mail server
for `example.org`:

```sh
# 200 and an XML document that names your mail server
curl -s 'https://mailadmin.example.com/mail/config-v1.1.xml?emailaddress=someone@example.org' | head -20

# 404 for a domain that is not on your server
curl -s -o /dev/null -w '%{http_code}\n' 'https://mailadmin.example.com/mail/config-v1.1.xml?emailaddress=someone@elsewhere.example'

# 200 and an XML document with IMAP and SMTP
curl -s -X POST -H 'Content-Type: text/xml' \
  --data '<Autodiscover><Request><EMailAddress>someone@example.org</EMailAddress></Request></Autodiscover>' \
  https://mailadmin.example.com/autodiscover/autodiscover.xml | head -30
```

## Limits

- The Apple profile, autoconfig and autodiscover are each limited per client
  (`RL_SETUP_PER_IP` requests in `RL_SETUP_WINDOW_SECONDS`, 30 in 15 minutes by default).
  Above that the answer is `429`.
- The answers say which domains the server hosts: an address in a hosted domain gets
  settings, any other gets `404`. They never say whether a mailbox exists.
- The portal keeps the list of domains for five minutes. A domain you just created can take
  that long to get an answer.
- If the worker cannot be reached and the portal has no list yet, the answer is `503`.
