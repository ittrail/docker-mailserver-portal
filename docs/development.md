---
title: Development
nav_order: 14
---

# Development

How the repository is laid out, how to run the tests, how to build the images and how a
release is made.

## Layout

| Path | What |
|---|---|
| `packages/contract/` | The interface between portal and worker: the names of the tasks, their parameters and results, the validators for every input and the check of who may do what. Both programs use it |
| `packages/worker/` | The worker: an internal HTTP service that runs the tasks inside the mail server container |
| `packages/portal/` | The portal: the web pages, the database, the DNS check, the mails |
| `vendor/saas-stack-oidc/` | The OpenID Connect client the portal signs admins in with. A copy with its own licence note and a list of local changes |
| `tests/` | The cross-cutting tests: a real docker-mailserver, the real worker and portal, and stand-ins for a sign-in service, DNS and a reverse proxy, in one compose project |
| `deploy/` | The example stack: `compose.yaml` and `env.example` |
| `docs/` | This documentation. GitHub Pages builds it from this folder |
| `scripts/` | `build-images.sh`, `check-docs.mjs`, and the list of screenshots the documentation uses |
| `.github/` | The workflows: tests and checks on every push to `main` and every pull request ([CI](#ci)), the full run started by hand, and the release build, whose steps are in `.github/scripts/release.sh` |

Portal and worker are TypeScript on Node 24. The worker has no runtime dependency besides
the contract. The portal has two: `express` and `nodemailer`. The database is Node's own
`node:sqlite`. There is no client-side framework; the pages are HTML with one small script.

The READMEs of the packages are the reference for each part:
[portal](https://github.com/ittrail/docker-mailserver-portal/blob/main/packages/portal/README.md),
[worker](https://github.com/ittrail/docker-mailserver-portal/blob/main/packages/worker/README.md),
[tests](https://github.com/ittrail/docker-mailserver-portal/blob/main/tests/README.md).

## What you need

- Node 24 or newer for the packages. `scripts/check-docs.mjs` also runs on Node 22.
- Docker with Compose, for the test runs that count and for the images.

## Unit tests

Each package has its own `package.json` and lockfile. Build the vendored client once, then
work in the package:

```sh
(cd vendor/saas-stack-oidc && npm ci && npx tsc -p tsconfig.build.json)   # once

(cd packages/contract && npm ci && npm test)    # the contract
(cd packages/worker && npm ci && npm test)      # unit tests of the worker
(cd packages/portal && npm ci && npm test)      # unit and HTTP tests of the portal

(cd vendor/saas-stack-oidc && npx --yes tsx@4.23.15 --test test/*.test.ts)   # the sign-in client
```

These tests use fakes only. They need no Docker and, once the packages are installed, no
network. The copy of the sign-in client does not list `tsx` as a dependency, so its command
names `tsx` with a version, and `npx` downloads it on the first call.

More commands per package:

| Command | What |
|---|---|
| `npm run test:docker` (worker, portal) | The same tests inside `node:24-alpine`, from a clean copy with `npm ci`. On your own machine this is the run that counts, because it does not depend on what is installed there |
| `npm run test:integration` (worker) | The worker against a real docker-mailserver image, in a compose project of its own that is removed afterwards |
| `npm run dev` (portal) | The portal with a fake worker, a fake DNS, a test sign-in and a mailer that prints every mail to the log, at `https://localhost:38080`. For working on pages |

## The full run

```sh
bash tests/run.sh --v03
```

This builds both images, starts the test stack from fresh volumes and runs five suites
against it:

| Suite | What it checks |
|---|---|
| `stack` | The test stack itself, and the behaviour of the docker-mailserver image the worker relies on ([notes on the image](dms-notes.md)) |
| `contract` | Every task of the worker against the real mail server: real logins over IMAP, real deliveries over SMTP |
| `matrix` | The rights: every route of the portal for every kind of visitor, protected addresses, every task for every kind of actor |
| `browser` | The flows in Chromium with Playwright, in German and English, and the screenshots |
| `security` | Uniform answers, counters, links, CSRF, headers, the sign-in modes, read-only mode, the delete brake, the example stack of `deploy/`, and at the end: no secret in any container log |

**The full run takes about 90 minutes.** It prints one table at the end and exits non-zero
if anything failed. It touches only the compose project `mailadmin-test`, publishes no port
on the host, and its networks have no way out.

Useful while working:

```sh
bash tests/run.sh contract 11-mailboxes   # one suite, only the files whose path contains the word
bash tests/run.sh --keep browser          # leave the stack up afterwards, to look at it
bash tests/run.sh --no-build matrix       # reuse the images as they are
```

Things to know:

- The full run needs a Docker that can do nftables in a container, because fail2ban sets
  real bans.
- One part is sensitive to steps of the clock inside the Docker virtual machine
  ([F15](dms-notes.md#f15-clock-steps-in-the-test-environment)). The probes allow for it.
- The run has been made on `linux/amd64` only, and only with Docker Desktop.
- On a Linux host the run does not work yet. The test stack gives the workers the group 0
  for the Docker socket (`group_add` in `tests/stack/compose.yaml`), which is right inside
  Docker Desktop. On a Linux host the socket belongs to the group `docker`, the workers
  cannot reach it, and most tests of the other four suites fail. On GitHub's Ubuntu runner
  the `stack` suite passed and the others failed for this reason. The example stack in
  `deploy/` does not have this limit: it asks for the group of the socket (`DOCKER_GID`).

## Checking the documentation

```sh
node scripts/check-docs.mjs
```

It needs no dependency. It checks that every setting the programs read stands in
[Configuration](configuration.md) and the other way round, that every link and picture
leads somewhere, that examples are safe for the site generator, that the screenshots match
their list, and that every page and finding the source code points to exists.

Every example with two opening curly braces must stand between
<code>&lt;!-- &#123;% raw %&#125; --&gt;</code> and
<code>&lt;!-- &#123;% endraw %&#125; --&gt;</code>, otherwise the site generator swallows it.

### Screenshots

The pictures in `docs/assets/screenshots/` come from the browser suite. It writes them to
`tests/.artifacts/screenshots/`, each in German and in English (`de`, `en`):

| Name | What it is |
|---|---|
| `<name>-<language>-1280.png` | The whole page at 1280 px width |
| `<name>-<language>-1280-top.png` | The top of that page in the size of the window, 1280 by 900 px. Every whole page has one |
| `<name>-<language>-360.png` | The whole page at phone width, for some of the pages |

The documentation uses the English ones. Where a whole page is longer than about two
screens, a page of the documentation shows the `-top` picture and links to the whole page;
both names are then in the list. `check-docs.mjs` refuses a `-top` picture without that
link.

`scripts/screenshots.txt` lists the names that are used, one per line without `.png`; blank
lines and lines that start with `#` are skipped. `scripts/update-screenshots.sh` copies
exactly the listed pictures from the test output to `docs/assets/screenshots/` and removes
every picture there that the list does not name. When a listed picture is not in the test
output, the script names each missing one, changes nothing and ends with exit 1.

The pictures show only data of the test stack. They are copied only from a complete green
run, before every release.

To add a picture to a page: reference it in the page, add its name to
`scripts/screenshots.txt`, run the script, and run `check-docs.mjs`.

## Building the images

```sh
bash scripts/build-images.sh v0.3.1 --no-push
```

This builds `docker-mailserver-portal:v0.3.1` and `docker-mailserver-portal-worker:v0.3.1`
for the platform of your machine. The script refuses to build when a `package.json` names
another version than the one you give, or when there are uncommitted changes under
`packages/` or `vendor/`, or in `tsconfig.base.json`, because the image carries the commit
as a label.

To push them to a registry of your own:

```sh
REGISTRY=registry.example.com/team bash scripts/build-images.sh v0.3.1
```

Both Dockerfiles build from the repository root:

```sh
docker build -f packages/portal/Dockerfile -t docker-mailserver-portal:dev .
docker build -f packages/worker/Dockerfile -t docker-mailserver-portal-worker:dev .
```

The first stage of both Dockerfiles runs on the platform of the machine that builds, also
when the image is made for another platform. So npm and the compiler never run under
emulation; only the last stage is made per platform. The last stage of the portal runs one
command, which creates `/data`; a build for another platform needs emulation for that
command alone. The first stage makes JavaScript and text only, and both builds fail when a
dependency the image keeps has an install script, is limited to a platform or brings a
compiled `.node` file. The first stage also sets every file outside `node_modules` to mode
0644 and every folder to 0755, so the modes in the image are the same whether it was built
from a Windows working tree or from a Linux checkout.

## CI

`.github/workflows/ci.yml` runs on every push to `main` and on every pull request. It has
three jobs:

- **Build and test**, with Node 24: the tests of the sign-in client, the contract, the
  worker and the portal, then the type check of `tests/`.
- **Documentation**: `node scripts/check-docs.mjs`.
- **No secret in any commit**: gitleaks 8.30.0 over every commit, with the repository's
  `.gitleaks.toml`.

The full run is not part of it. `.github/workflows/e2e.yml` ("Full run") is started by
hand. It runs `bash tests/run.sh --v03` with a limit of 180 minutes, writes the table of the
run into the job summary, and keeps the screenshots and the log as the artifacts
`screenshots` and `full-run-log` for 14 days. It does not pass on GitHub's runners yet, for
the reason given under [The full run](#the-full-run). Until it does, the full run before a
release is made on a development machine with Docker Desktop.

Every action is pinned to a commit, and every image a workflow file names (gitleaks, QEMU,
BuildKit) to a digest; the version stands next to it as a comment. The Dockerfiles name
their base image, `node:24-alpine`, by tag.

## Releases

A release is a tag `v<x.y.z>` on a commit of `main`. The release build starts on the tag
and does not check the branch. The images of a release are
`ghcr.io/ittrail/docker-mailserver-portal:v<x.y.z>` and
`ghcr.io/ittrail/docker-mailserver-portal-worker:v<x.y.z>`. There is no `latest` tag.

A tag `v<x.y.z>-rc.<n>` makes a pre-release. Its images carry the full tag (`v0.3.1-rc.1`),
never `v<x.y.z>`, and its release notes are the changelog section of `<x.y.z>`.

**Before every tag:**

1. Both `packages/portal/package.json` and `packages/worker/package.json` carry `<x.y.z>`,
   also for a tag with `-rc.<n>`.
2. `CHANGELOG.md` has a section `## <x.y.z>` that says what changed, and names every new
   required setting.
3. The full run is green: `bash tests/run.sh --v03`. After it, only the screenshots and
   the documentation change before the tag.
4. The screenshots are renewed from that run: `bash scripts/update-screenshots.sh`.
5. `node scripts/check-docs.mjs` passes.

The release build is `.github/workflows/release.yml`; its steps are in
`.github/scripts/release.sh`. It checks points 1 and 2 itself, before it builds anything:
both `package.json` files must carry `<x.y.z>`, and the section `## <x.y.z>` must have
text. It also stops when the tag already has a release. It does not check points 3 to 5;
CI runs point 5 on every push to `main` and every pull request.

Then it builds both images for `linux/amd64` and `linux/arm64`, four in all, and starts
each one once without settings, the `linux/arm64` ones under QEMU. Each must end with exit
code 1 and log one line that names `WORKER_TOKEN`. It publishes the images under the tag
and under no other, and asks the registry whether the published images are the ones it
started. Last it writes the release notes: the section of the changelog, then both image
references with their digests as lines for a compose file.

**What a release has been tested with:** the full run covers `linux/amd64`. The
`linux/arm64` images are built and started once; nothing else is tested on that platform.
