---
title: Installation
nav_order: 2
---

# Installation

This guide follows the example stack in
[`deploy/`](https://github.com/ittrail/docker-mailserver-portal/tree/main/deploy): one
compose file with docker-mailserver, the portal and the worker, and one file with your
values. If you run docker-mailserver already, read
[Adding the portal to a mail server you already run](#adding-the-portal-to-a-mail-server-you-already-run)
first; the steps are the same from there on.

The order matters: the worker starts **read-only**. You look at what the portal shows,
compare it with your server, and only then allow it to change anything.

## What you need

- A host with Docker Engine and the Compose plugin. The full test run covers `linux/amd64`.
  The images are also built for `linux/arm64`; there they are only started, not tested.
- docker-mailserver with its accounts in files. The portal is tested with version 16.0.1.
  It does not work with LDAP.
- A host name for the mail server (`mail.example.com`) with a certificate. The portal sends
  its own mails through the mail server's port 587 with STARTTLS and checks the certificate.
- A host name for the portal (`mailadmin.example.com`) and a reverse proxy that serves it
  over https. The portal itself speaks plain HTTP on one local port.
- The group id of the Docker socket on the host:

  ```sh
  stat -c %g /var/run/docker.sock
  ```

Read [Security](security.md) before you go on: the worker gets the Docker socket of this
host.

## 1. Get the two files

```sh
mkdir mail && cd mail
curl -fsSLO https://github.com/ittrail/docker-mailserver-portal/raw/v0.3.1/deploy/compose.yaml
curl -fsSLO https://github.com/ittrail/docker-mailserver-portal/raw/v0.3.1/deploy/env.example
cp env.example .env
chmod 600 .env
```

`compose.yaml` holds no value of yours. They all come from `.env`, and while a required one
is missing, `docker compose` stops and names it.

## 2. Fill in `.env`

| Value | What to enter | Example |
|---|---|---|
| `MAIL_SERVER_NAME` | The host name of the mail server: what mail programs connect to, what its certificate names, where the MX records of your domains point | `mail.example.com` |
| `MAIL_SERVER_IP` | Its public address, IPv4 or IPv6. The DNS check tests that SPF allows it | `203.0.113.10` |
| `PUBLIC_URL` | The address people open the portal under. Always `https`, without a path | `https://mailadmin.example.com` |
| `BOOTSTRAP_SERVER_ADMINS` | The first server admin: the address of a mailbox on this server. Several are separated by commas | `admin@example.com` |
| `SMTP_USER` | The mailbox the portal sends its own mails from | `portal@example.com` |
| `SMTP_PASSWORD` | The password of that mailbox | |
| `SMTP_FROM` | How the sender reads | `Mail administration <portal@example.com>` |
| `WORKER_TOKEN` | The secret portal and worker share. Make one with `openssl rand -hex 32` | |
| `DOCKER_GID` | The group id from above. With Docker Desktop it is `0` | `999` |

A value that holds a `$`, a `#` or a quotation mark goes in single quotes. Otherwise
`docker compose` reads `$name` as a variable, and the password that reaches the portal is
not the one you typed.

The example stack signs admins in with the password of their own mailbox
(`ADMIN_SIGNIN: "off"`, `ADMIN_MAILBOX_SIGNIN: "on"`), because that needs no other service.
[Admin sign-in](sign-in.md) describes the limits of this way and how to use an OpenID
Connect provider instead. The lines for that are in `compose.yaml`, commented out.

## 3. Set up TLS for the mail server

This is docker-mailserver's own business. Set it up in one of the ways
[its documentation](https://docker-mailserver.github.io/docker-mailserver/v16.0/config/security/ssl/)
describes, and do it before the mail ports of this host are open to the internet. For
certificates from Let's Encrypt that are on the host, `compose.yaml` holds two lines to take
the `#` off: `SSL_TYPE: letsencrypt` and the volume `/etc/letsencrypt`.

The portal runs without it, and admins can sign in and work. But no mail of the portal goes
out until the mail server offers STARTTLS on port 587 with a certificate for
`MAIL_SERVER_NAME`: no reset link, no notice, no invitation. Every mail that failed is in
the audit log.

## 4. Start, and make the two mailboxes

```sh
docker compose up -d
```

A new docker-mailserver waits two minutes for its first mailbox and stops without one. So
make the two mailboxes right away. Given the address alone, the command asks for the
password, twice and without showing it. That keeps the password out of the history of your
shell:

```sh
docker exec -ti mailserver setup email add admin@example.com     # the first server admin
docker exec -ti mailserver setup email add portal@example.com    # the mailbox the portal sends from
```

- The first is the address in `BOOTSTRAP_SERVER_ADMINS`. Its password is the key to the
  administration. Choose it accordingly.
- The second is `SMTP_USER`, and its password is `SMTP_PASSWORD`.

Then check:

```sh
docker compose ps                              # all three are "healthy" after a while
curl -fsS http://127.0.0.1:8080/healthz        # {"ok":true}
```

If a container keeps restarting, a setting is missing or invalid. The last line of its log
names every one of them:

```sh
docker compose logs --tail 1 mailadmin-portal
docker compose logs --tail 1 mailadmin-worker
```

## Reverse proxy

The portal listens on `127.0.0.1:8080` of the host (`PORTAL_PORT` in `.env` moves the port).
Your reverse proxy serves the host name of `PUBLIC_URL` over https and passes the requests
on. Three things matter:

1. **Pass the `Host` header on unchanged.** The portal answers its pages only under the host
   name of `PUBLIC_URL`. Under any other name it answers `404`.
2. **Send `X-Forwarded-For`.** The portal takes the visitor's address from it, for its
   counters and the audit log.
3. **Name the proxy in `TRUSTED_PROXIES`.** The portal believes `X-Forwarded-For` only from
   addresses listed there. Without it every visitor counts as the proxy: all of them share
   one limit for wrong passwords, and a few failed sign-ins lock everybody out.

With nginx:

```nginx
server {
    listen 443 ssl;
    server_name mailadmin.example.com;

    ssl_certificate     /etc/letsencrypt/live/mailadmin.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/mailadmin.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
    }
}
```

With Caddy, which gets the certificate itself, keeps the `Host` header and sets
`X-Forwarded-For`:

```text
mailadmin.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

**Which address goes into `TRUSTED_PROXIES`?** The one the portal sees the proxy under. For
a proxy on the same host that is usually not `127.0.0.1`, but the gateway of the portal's
Docker network. The portal tells you: open the portal once through the proxy, then

```sh
docker compose logs mailadmin-portal | grep TRUSTED_PROXIES
```

The line names the address as `peer`. Put it into `.env` and create the portal again:

```sh
# in .env:  TRUSTED_PROXIES=172.18.0.1
docker compose up -d mailadmin-portal
```

For a proxy on another host, publish the portal's port on an address that only the proxy
reaches, never on a public one; the comment at `ports:` in `compose.yaml` says how.

Where you can, limit the addresses under `/admin` to known IP addresses at the proxy. With
the sign-in by mailbox password there is no second factor.

## 5. First sign-in, read-only

Open `https://mailadmin.example.com` and choose "Sign in as admin". With the example stack
the page asks for a mailbox address and its password. Sign in with the address from
`BOOTSTRAP_SERVER_ADMINS` and the password of its mailbox.

![The admin sign-in page as the example stack shows it: a form for the mailbox address and its password](assets/screenshots/v03-signin-mailbox-en-1280.png)

Under "Mailserver and portal" the overview shows "Read-only mode" with the badge "on". In
this mode the worker refuses every task that would change the mail server. The pages where
such changes are made say so in a banner and show no forms for them. The mailbox list, for
example, has no form for a new mailbox:

![The mailbox list of a domain in read-only mode: the banner, six mailboxes, and no form for a new one](assets/screenshots/21-mailboxes-readonly-en-1280.png)

Read-only is about the mail server, not about the portal's own database. What the portal
keeps only there can be saved in this mode too, although the banner says that changes are
not possible: a domain's storage budget and mailbox limit, and the list of admins. The
forms for budget and limit stay on the overview of a domain:

![The overview of a domain in read-only mode: the banner, and below it the forms for the storage budget and the mailbox limit](assets/screenshots/20-domain-readonly-en-1280.png)

[Operations](operations.md#read-only-mode) lists everything that can still be saved.

## 6. Compare

Look at what the portal shows, and compare it with the mail server. Read the files with
`cat`: docker-mailserver's `setup email list` can write to them
([F3](dms-notes.md#f3-setup-email-list-and-setup-alias-list-can-write)).

```sh
docker exec mailserver cat /tmp/docker-mailserver/postfix-accounts.cf | cut -d'|' -f1 | sort
docker exec mailserver cat /tmp/docker-mailserver/postfix-virtual.cf
```

- **Domains:** every domain of your mailboxes and aliases is in the list.
- **Mailboxes and aliases:** the numbers per domain match, and so do the targets of the
  aliases.
- **Catch-alls:** a domain with a catch-all shows a banner. Mailboxes marked "send-only" do
  not receive their own mail on your server today; the portal only makes that visible
  ([why](domains-and-mailboxes.md#catch-all-and-send-only-mailboxes)).
- **Red warnings on an alias page** point to a login that takes another mailbox's password
  ([F11](dms-notes.md#f11-alias-addresses-are-login-names)). That, too, is the state of
  your server, not something the portal did.
- **The overview** names the version of the mail server and says whether quotas are on.
- **Bans:** the list shows the addresses fail2ban holds at the moment, in all jails.

On a new, empty server there is little to compare: the two mailboxes and their domain.

## 7. Allow changes

When the picture is right, set this line of the worker in `compose.yaml`:

```yaml
      WORKER_READ_ONLY: "false"
```

and create the worker again:

```sh
docker compose up -d mailadmin-worker
```

The overview now shows "Read-only mode" with the badge "off". Only the literal `false`
switches the mode off; anything else keeps it on.

![The overview of a server admin: the counters, and the panel "Mailserver and portal" with read-only mode off](assets/screenshots/06-admin-home-en-1280.png)

The picture comes from this project's test stack. Its delete brake and the name of its
sign-in service are set for the tests; yours show the values of your installation.

Good first steps:

- Create a test mailbox, sign in to it with a mail program, delete it, and restore it from
  the trash.
- Add further admins on the page "Admins". A second server admin saves you a trip to the
  command line when the first forgets their password.
- Press "Check now" on the DNS page of a domain.
- A failed sign-in over IMAP counts twice at fail2ban. Before you try wrong passwords from
  your own address, add it as an exception under "Bans", "See exceptions".

## Pinning the images

The compose file names the images of the portal by tag, `v0.3.1`. A tag can be moved; a
digest cannot. The
[release notes](https://github.com/ittrail/docker-mailserver-portal/releases) of every
version list both images with their digests. Put the digest behind the tag:

```yaml
  mailadmin-portal:
    image: ghcr.io/ittrail/docker-mailserver-portal:v0.3.1@sha256:<digest of the portal from the release notes>

  mailadmin-worker:
    image: ghcr.io/ittrail/docker-mailserver-portal-worker:v0.3.1@sha256:<digest of the worker from the release notes>
```

```sh
docker compose pull mailadmin-portal mailadmin-worker
docker compose up -d
```

The mail server's image in the example is pinned this way already. There is no `latest` tag
for the portal's images, and you should not run the mail server on `latest` either: the
worker depends on details of the image ([notes](dms-notes.md)).

## Adding the portal to a mail server you already run

Keep your own `mailserver` service. From the example take:

- the services `mailadmin-portal` and `mailadmin-worker`,
- the volume `mailadmin-data`,
- the network `mailadmin-internal`,
- and the values of `env.example`.

Then adjust four things:

1. **`MAILSERVER_CONTAINER`** of the worker: the name of your mail server's container, as
   `docker ps` shows it in the column NAMES. Give the mail server a fixed `container_name`,
   so that the name does not change.
2. **`SMTP_HOST`** of the portal: the name of your mail server's service in the compose
   file, if it is not `mailserver`. The portal must be in a network with the mail server.
   In one compose file that is the `default` network, as in the example.
3. **The certificate.** The portal checks that the mail server's certificate names
   `MAIL_SERVER_NAME`. If it names something else, set `SMTP_TLS_SERVERNAME` to that name.
4. **Where the values live.** If your mail server's service reads `.env` as its `env_file`,
   do not put the portal's values into that file. Every process in the mail server
   container would see `WORKER_TOKEN` and the other secrets. Use a file of its own and pass
   it with `docker compose --env-file`, which can be given more than once.

Check your mail server before the first start:

```sh
docker exec mailserver printenv DMS_RELEASE      # the version; the tests ran with v16.0.1
docker exec mailserver printenv ENABLE_FAIL2BAN  # 1: fail2ban runs, the pages under "Bans" need it
docker exec mailserver printenv ENABLE_QUOTAS    # not 0: quotas and budgets are offered
```

- The pages under "Bans" need fail2ban, and fail2ban needs the capability `NET_ADMIN` for
  the container. All tests run with fail2ban on; what the portal shows without it is not
  tested.
- With `ENABLE_QUOTAS=0` the portal offers no quota fields and says so on the overview. The
  tests against a real mail server run with quotas on.
- With accounts in LDAP the portal does not work.

Then go on with [step 2](#2-fill-in-env). At step 4 you make only the mailbox the portal
sends from, and the one of the first server admin if it does not exist yet. Take step 6
seriously: on a server with a history, it shows you things you may not have known.

The portal changes nothing on your server while the worker is read-only. To be sure, compare
the checksums of the files before the first start and after you looked around:

```sh
docker exec mailserver sh -c 'cd /tmp/docker-mailserver && sha256sum postfix-accounts.cf postfix-virtual.cf'
```

To remove the portal again, see [Operations](operations.md#removing-the-portal).

## What comes next

- [Configuration](configuration.md): the name of your organisation in the pages, the time
  zone, the link to your webmail.
- [Mail program setup](mail-clients.md): the page `/setup`, and the DNS records with which
  mail programs find their settings.
- [Operations](operations.md): back up the portal's database.
