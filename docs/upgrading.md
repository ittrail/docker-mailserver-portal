---
title: Upgrading
nav_order: 11
---

# Upgrading

## The rules

1. **Portal and worker move together.** Both images carry the same version, and only a pair
   of the same version is tested. The tasks the portal sends are a fixed list that both
   programs share; a pair of different versions can refuse each other's requests. Change
   both image tags in the same step.
2. **Copy the database before every update.** The portal changes its database at the first
   start of a new version when that version needs it. An older portal does not start on a
   database that a newer one has changed: it exits and says in its log that the database is
   newer than the portal.
3. **Going back means putting that copy back.** There is no other way back that is
   supported.

## Before the update

- Read the section of the new version in
  [`CHANGELOG.md`](https://github.com/ittrail/docker-mailserver-portal/blob/main/CHANGELOG.md).
  It names new required settings. A portal or worker without a required setting does not
  start, and its last log line names what is missing.
- Take the image references from the release notes of the version, with their digests, as
  described under [Pinning the images](install.md#pinning-the-images).

## The update

```sh
# 1. copy the database (see Operations)
P=$(docker compose ps -aq mailadmin-portal)
docker compose stop mailadmin-portal
docker cp "$P":/data ./mailadmin-data-before-update-$(date +%F)

# 2. set both image references to the new version in the compose file, then
docker compose pull mailadmin-portal mailadmin-worker
docker compose up -d mailadmin-portal mailadmin-worker
```

The mail server is not restarted by this, as long as its own service in the compose file is
unchanged.

## After the update

- `docker compose ps` shows both containers as `healthy`.
- The overview of a server admin names the versions of portal and worker. Both show the new
  version.
- The last lines of both logs hold no `error`:

  ```sh
  docker compose logs --tail 20 mailadmin-portal mailadmin-worker
  ```

## Going back

```sh
P=$(docker compose ps -aq mailadmin-portal)
docker compose stop mailadmin-portal mailadmin-worker
# set both image references back to the old version in the compose file, then
docker cp ./mailadmin-data-before-update-2026-12-01/. "$P":/data/
docker run --rm --user 0 --entrypoint chown --volumes-from "$P" \
  ghcr.io/ittrail/docker-mailserver-portal:v0.3.1 -R 1000:1000 /data
docker compose up -d mailadmin-portal mailadmin-worker
```

What was changed in the portal's database between the update and the way back is lost:
admins added, recovery addresses set, budgets, audit entries. What was changed on the mail
server stays: mailboxes, passwords, aliases, quotas, keys.

## Updating docker-mailserver

The worker depends on details of the docker-mailserver image; the
[notes on the image](dms-notes.md) list them. The tests run against one version of the
image, the one pinned in
[`tests/stack/compose.yaml`](https://github.com/ittrail/docker-mailserver-portal/blob/main/tests/stack/compose.yaml).
Other versions are not tested.

When you move the mail server to another version, do it as on the first day: set
`WORKER_READ_ONLY` to `"true"`, start, compare what the portal shows with the mail server's
files, and only then allow changes again. [Installation](install.md) describes the
comparison.
