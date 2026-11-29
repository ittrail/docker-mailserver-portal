# mailadmin tests

The cross-cutting tests: the real docker-mailserver image, the real worker and portal, and
stand-ins for the sign-in stack, DNS and the proxy, all in one Docker Compose project
(`mailadmin-test`). Nothing is published on the host and the networks are internal.

## Run

From the repository root, in Git Bash with Docker Desktop for Windows. On a Linux host the
run does not work yet: the stack gives the workers the group 0 for the Docker socket, and
there the socket belongs to the group `docker` (`docs/development.md` has the details).

```sh
tests/run.sh                         # everything: stack contract matrix browser security
tests/run.sh contract                # one suite
tests/run.sh contract 11-mailboxes   # one suite, only the files whose path contains the word
tests/run.sh browser fail2ban        # browser: Playwright's file filter
tests/run.sh --keep matrix           # leave the stack up afterwards
```

| Suite | What | Needs |
|---|---|---|
| `stack` | the stack itself and the image behaviour the worker relies on | mailserver, stand-ins |
| `contract` | every worker task against the real mailserver | + the three workers |
| `matrix` | rights: every portal route × seven kinds of visitor, protected addresses, catch-all, every worker task × every actor kind | + portal |
| `browser` | the flows in Chromium, German and English, fail2ban also at 360 px; screenshots | + portal |
| `security` | uniform answers, rate limits, links, CSRF, headers and cookies, sign-in stack down, read-only, delete breaker, the example stack of `deploy/` (rendered, not started), and last: no secret in any container log | + portal |

Every run starts from fresh volumes, prints one summary table (pass / fail / skipped / not
verified per suite, then every failure and every "not verified here" item with its reason) and
exits non-zero if anything failed. Without `--keep` it removes every container, network and
volume of the project at the end. `--no-build` reuses the images; `--no-build-pair` builds
the test images but reuses `mailadmin-worker:dev` and `mailadmin-portal:dev` (for runs while
`packages/` is being edited; the run prints which image ids it uses); `--no-pair` starts no worker
and no portal (the suites that need them must then fail, not pass); `--v03` also starts the five
portals of profile `v03` (see below).

The security suite runs after the browser suite on purpose: its last file searches the logs
of every container for every password, token and session id the whole run used.

## Look at a kept stack

```sh
tests/run.sh --keep browser
docker compose -p mailadmin-test -f tests/stack/compose.yaml ps
docker logs mailadmin-test-portal-1
docker exec mailadmin-test-mailserver-1 cat /tmp/docker-mailserver/postfix-accounts.cf
```

The portal is only reachable inside the compose network (`https://mailadmin.test` through
`edge`). To click through it yourself, publish nothing; instead run the browser container
with a shell, e.g. `docker compose -p mailadmin-test -f tests/stack/compose.yaml --profile
browser run --rm --no-deps browser bash`, or use the screenshots.

Remove a kept stack:

```sh
docker compose -p mailadmin-test -f tests/stack/compose.yaml --profile pair --profile minimal --profile run --profile browser --profile v03 down -v --remove-orphans
```

## The instances in the stack

| Service | URL (through `edge`) | What it is for |
|---|---|---|
| `portal` | `https://mailadmin.test` | most tests; an operator's settings: `OPERATOR_NAME=Example Hosting`, `SIGNIN_NAME=Example Login`, `TIME_ZONE=Europe/Vienna`, `CLIENT_POP3=995/tls`, `CLIENT_SIEVE=4190/starttls`, `WEBMAIL_URL=https://webmail.mailadmin.test` (invented), an SPF suggestion of its own (`DNS_SPF_SUGGESTION`); sends as "Example Hosting Mail-Verwaltung". Also answers `https://autoconfig.alpha.test` (a domain's autoconfig name) |
| `portal-alt` | `https://alt.mailadmin.test` | default rate limits, 12 s lifetimes, short mail retries, the delete breaker; no operator settings (texts without `OPERATOR_NAME`, times in UTC, no webmail link); sends as "Mail-Verwaltung" |
| `portal-ro` | `https://ro.mailadmin.test` | the read-only worker; `APPLE_PROFILE_SIGNING=off` |
| `portal-min` (profile `minimal`) | `https://min.mailadmin.test` | only the required variables, everything else at its default; sign-in and mail are not wired. `tests/run.sh` starts it with the pair (matrix, browser, security); `security/82-minimal` uses it |
| `portal-oidc` (profile `v03`) | `https://oidc.mailadmin.test` | `ADMIN_SIGNIN=oidc` against the sign-in stand-in with its fixed client `mailadmin-oidc-fixed` (never registered). It also carries the key of app `mailadmin-oidc` as bait: a registration would be counted, and `security/86-oidc` fails then. The stand-in's discovery names an end-session endpoint |
| `portal-oidc-ignore` (profile `v03`) | `https://oidc-ignore.mailadmin.test` | as `portal-oidc`, with a second fixed client `mailadmin-oidc-ignore` and `OIDC_EMAIL_VERIFIED=ignore`: an address without the `email_verified` claim gets in here and not on `portal-oidc`; no stack variables |
| `portal-dex` (profile `v03`) | `https://dex.mailadmin.test` | `ADMIN_SIGNIN=oidc` against Dex (issuer `https://dex.test/dex`, client `mailadmin-dex`), no stack variables at all. Dex's discovery names no end-session endpoint |
| `portal-pw` (profile `v03`) | `https://pw.mailadmin.test` | `ADMIN_SIGNIN=off`, `ADMIN_MAILBOX_SIGNIN=on`, `root@ops.test` (a mailbox) as bootstrap server admin; no OIDC variables; rate limits at their defaults |
| `portal-both` (profile `v03`) | `https://both.mailadmin.test` | `ADMIN_SIGNIN=stack` (app `mailadmin-both`) and `ADMIN_MAILBOX_SIGNIN=on`; password and link limits raised like `portal` |

All of them set `MAIL_SERVER_NAME=mx1.example.test` and `MAIL_SERVER_IP=203.0.113.24` (the IP
is what the DNS stand-in answers for the name), and `ADMIN_SIGNIN`: `stack` on the first four,
on the five of profile `v03` the value of their mode.

`tests/run.sh` starts the five portals of profile `v03` only with `--v03` (together with the
pair); its teardown always removes them. They have their own databases (tmpfs) and use
`worker`. `security/89-switch-off` copies portal-both's database into one-off containers
(`mailadmin-test-switch-off`, `mailadmin-test-service-off`) that take its place with one
setting changed (`lib/in-place.ts`); it removes them and starts portal-both afresh at the
end.

Fixed addresses (network `default` 10.231.77.0/24; the portals also on `mailadmin-internal`
10.231.78.0/24 with the same last number):

| Service | Address | Service | Address |
|---|---|---|---|
| `edge` | .4 | `portal-min` | .28 |
| `mailserver` | .9 | `portal-oidc` | .29 |
| `runner` | .10 | `portal-dex` | .30 |
| `browser` | .11 | `portal-pw` | .31 |
| `portal` | .20 | `portal-both`, `portal-oidc-ignore` | .32, .33 |
| `worker`, `worker-ro`, `worker-breaker` | .21, .22, .23 (internal only) | `dns` | .53 |
| `portal-alt` | .26 | `signin` | .60 |
| `portal-ro` | .27 | `echo`, `dex`, `badclient` | .61, .62, .66 |

## Sign-in providers

- `signin` (`https://signin.test`, internally `http://signin:8080`): the stand-in for the
  sign-in stack of mode `stack`. Apps register with their key (`APP_ID`, `EXTRA_APPS`); since v0.3 it also
  has fixed clients that exist from the start (`FIXED_CLIENTS`, mode `oidc`), and it counts
  every registration call by app and by the caller's IP (`registrationCount` in
  `GET /_control/state`; a reset does not clear it). A person added with `emailVerified: null`
  gets an ID token without the `email_verified` claim.
- `dex` (`https://dex.test/dex` through `edge`): Dex v2.46.1, pinned by digest, memory
  storage. The seed writes its configuration into the `dex` volume: one static client
  `mailadmin-dex` (redirect `https://dex.mailadmin.test/admin/callback`) and the users of
  `fixtures.json` `dexUsers` (dummy passwords). It starts with the stand-ins;
  `contract/03-dex` checks discovery and a whole sign-in with the vendored client.

## Certificates

The seed makes a throw-away CA when the volumes are fresh: root `mailadmin-test CA (dummy,
tests only)` → intermediate → `mx1.example.test`. Clients in the stack trust the root only
(`/pki/ca.crt`, `NODE_EXTRA_CA_CERTS` in the runner and browser, Chromium's NSS database). The
mailserver runs `SSL_TYPE=letsencrypt`, with the files in certbot's layout
(`/etc/letsencrypt/live/mx1.example.test/*.pem` → `../../archive/…/*1.pem`), so Postfix
names them in `smtpd_tls_chain_files`, and `fullchain.pem` is leaf plus
intermediate like Let's Encrypt's. For the signing cases there are two test-only pairs in
the mailserver, outside `live/`: `/etc/letsencrypt/mailadmin-test/{self-signed,expired}/{privkey,fullchain}.pem`.
The paths are in `tests/lib/env.ts`.

## Where the findings are

- Summary table: the end of `tests/run.sh`'s output. Raw results: `/results/<suite>.json` in
  the `results` volume (gone after a run without `--keep`).
- Screenshots of the browser suite: `tests/.artifacts/screenshots/` (git-ignored), every
  picture in German and in English (`de`, `en`):
  - `<name>-<language>-1280.png`: the whole page at 1280 px width;
  - `<name>-<language>-1280-top.png`: the top of that page in the size of the window, 1280
    by 900 px. Every whole page has one;
  - `<name>-<language>-360.png`: the whole page at phone width, for some of the pages.

  `scripts/update-screenshots.sh` copies the pictures that `scripts/screenshots.txt` names
  from there to `docs/assets/screenshots/` and removes every picture there that the list
  does not name. When a listed picture is missing it names it, changes nothing and ends
  with exit 1. Pictures are copied only from a complete green run, before every release.
- Behaviour of the mailserver image the worker depends on: `docs/dms-notes.md`.
- What the tests cannot cover here: `NOT VERIFIED HERE` under the summary table.
- What the stack changes in the mailserver's settings: `TEST:` in `tests/stack/mailserver.env`.

## Layout

- `stack/` — compose file, seed (named volumes; LF; accounts file without final newline).
- `mocks/` — stand-ins: `signin`, `dns`, `edge`, `echo`, `badclient` (Dex is the real image).
- `lib/` — shared helpers (worker calls, mailserver access, IMAP/SMTP probes, portal sessions).
- `contract/`, `matrix/`, `security/` — node:test suites, run by `lib/run-suite.ts`.
- `browser/` — Playwright config, reporter and specs; image `tests/browser/Dockerfile`.
