# docker-mailserver-portal

Self-service web portal for [docker-mailserver](https://github.com/docker-mailserver/docker-mailserver) (DMS). Server admins, domain admins and mailbox owners manage their part of the mail server in the browser instead of on the command line.

This is an independent project. It is not affiliated with or endorsed by the docker-mailserver maintainers.

## Who it is for

docker-mailserver is configured through files and a setup script. That works well for a single operator, but not when you host mail for other people. This portal adds three roles on top of an existing DMS installation:

| Role | Can do |
|---|---|
| **Server admin** | Everything: all domains, admins, quotas, Fail2ban, audit log |
| **Domain admin** | Mailboxes, aliases, DKIM and DNS checks for assigned domains |
| **Mailbox owner** | Change or reset their own password, set a recovery address |

## Features

**Sign-in**
- Admins sign in through any OpenID Connect provider
- Alternatively, server and domain admins sign in with their mailbox (IMAP) user and password, so no separate identity provider is needed
- Mailbox owners sign in with their mailbox password

**Dashboard**
- Mail server status at a glance
- Counters with links for domains with DNS problems and for active bans

**Domains**
- List of all domains with search and filter, mailbox count, aliases and storage used
- DNS status per domain that names the record that is missing
- Storage quota per domain
- Optional mailbox limit per domain for domain admins

**Mailboxes and aliases**
- Create, deactivate, reactivate and delete mailboxes
- Storage quota per mailbox
- Set a first password or generate a one-time link so the person sets it themselves
- Aliases, forwards and catch-all, with a clear explanation of how a catch-all affects existing mailboxes

**DNS and DKIM**
- Checks MX, SPF, DKIM and DMARC against the authoritative name servers and shows expected and actual values side by side
- Recommended SPF record is configurable
- Recognises domains whose mail runs elsewhere instead of reporting them as broken
- DKIM key rotation: a new key only becomes active once its DNS record is verified
- The portal never changes DNS itself

**Fail2ban**
- List of banned addresses across all jails, filterable by attempted login, IP, domain or jail
- Unban and manage permanent exceptions
- Thresholds (failed attempts, time window, ban duration) editable by server admins

**Help for mailbox owners (public pages, no sign-in)**
- Forgotten password: reset link to the recovery address
- Mail client settings page: server, port, encryption and authentication method for every supported protocol
- Apple configuration profile (`.mobileconfig`) for iOS and macOS, generated for the address entered
- Autodiscovery for common mail clients

**Safety nets**
- Deleted mailboxes go to a trash and can be restored for a configurable period
- Rate limit on deletions
- Read-only mode
- The last server admin cannot be removed
- Audit log of every change, including rejected and failed ones

**Made for any DMS installation**
- All instance-specific texts (server name, operator, support contact) are set through environment variables
- Interface in German and English

## Installation

_To be added._

## License

[MIT](LICENSE)
