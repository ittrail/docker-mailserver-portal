# Contributing

Bug reports and pull requests are welcome. For a larger change, open an issue first and say
what you have in mind, so that nobody builds something that does not fit.

A vulnerability does not belong in an issue. See [`SECURITY.md`](SECURITY.md).

## Building and testing

You need Node 24 or newer, and Docker for the runs that count.
[`docs/development.md`](docs/development.md) has the details. In short:

```sh
(cd vendor/saas-stack-oidc && npm ci && npx tsc -p tsconfig.build.json)   # once

(cd packages/contract && npm ci && npm test)
(cd packages/worker && npm ci && npm test)
(cd packages/portal && npm ci && npm test)
(cd vendor/saas-stack-oidc && npx --yes tsx@4.23.15 --test test/*.test.ts)   # after a change to the sign-in client

node scripts/check-docs.mjs
```

CI runs all of this on every pull request, together with the type check of `tests/`
(`cd tests && npm ci && npm run typecheck`) and a search for secrets in every commit. It
does not make the full run.

The cross-cutting tests start a real docker-mailserver with the worker and the portal:

```sh
bash tests/run.sh --v03                 # everything; about an hour and a half
bash tests/run.sh contract 11-mailboxes # one suite, the files whose path contains the word
```

These runs have been made with Docker Desktop only. On a Linux host they do not work yet;
[`docs/development.md`](docs/development.md#the-full-run) says why.

Nobody expects you to wait for the full run after every change. Run the suite your change
belongs to, and say in the pull request what you ran. The full run is made before a
release.

## What a contribution brings along

- **Tests of its area.** A change to a task of the worker comes with a unit test in
  `packages/worker/test/` and, when it changes what happens on the mail server, a test in
  `tests/contract/`. A change to a page comes with a test in `packages/portal/test/`. A
  change to who may do what comes with a line in the rights tests under `tests/matrix/`.
- **Both languages.** Every text of the pages exists in German and English
  (`packages/portal/src/i18n/`).
- **Documentation.** A new setting goes into `docs/configuration.md`; `check-docs.mjs` fails
  until it does. A behaviour of the docker-mailserver image that the code works around gets
  a note in `docs/dms-notes.md`, with how it was measured.
- **No values of a real installation.** Examples use `example.com`, `example.org`, names
  ending in `.test`, and addresses from `192.0.2.0/24`, `198.51.100.0/24` and
  `203.0.113.0/24`.

## Rules of the code

- The portal changes nothing on the mail server itself. Every change is a task of the
  contract (`packages/contract`), sent to the worker and checked on both sides.
- The worker takes no command from a request. A new ability is a new task with a validator
  for every parameter.
- A file of the mail server is replaced only after a copy was stored, and only if it is
  still the file that was read.
- No password, hash, token or link in a log line, an audit entry or an error message.

## Licence

By contributing you agree that your contribution is published under the
[MIT licence](LICENSE) of this project.
