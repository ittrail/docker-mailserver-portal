# Changelog

Every release has a section here. A section names what changed and every new required
setting. The images of a release are published under its tag only; the release notes list
them with their digests.

## 0.3.1

The first public version.

The portal gives a docker-mailserver with file-based accounts a web interface for three
kinds of people. Mailbox owners reset a forgotten password by a link to a recovery address,
change their password, and get the settings for their mail program, including a profile for
Apple devices and the answers for autoconfig and autodiscover. Domain admins create,
deactivate and delete mailboxes in their domains, set passwords and quotas, and manage
aliases, forwardings and send-only mailboxes under a catch-all. Server admins do the same
for all domains and also add domains, set mailbox limits and storage budgets, check MX, SPF,
DKIM and DMARC of every domain, change DKIM keys in steps, restore deleted mailboxes from a
trash, unban addresses at fail2ban, set its exceptions and thresholds, appoint admins and
read an audit log. Admins sign in through any OpenID Connect provider, or with their
mailbox password once a server admin released that for their address. The pages are in
German and English.

It consists of two images, a portal with the web pages and a worker that is the only part
with access to the mail server. Both carry the version 0.3.1 and are used together. It was
tested with docker-mailserver 16.0.1 on `linux/amd64`; the `linux/arm64` images are built
and started, not tested.
