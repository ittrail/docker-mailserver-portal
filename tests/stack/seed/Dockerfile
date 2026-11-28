# Seed image for the mailadmin-test stack: the pinned docker-mailserver image plus the
# seed files. It only ever runs seed.py against named volumes; the mailserver service
# itself uses the pinned image unchanged.
FROM ghcr.io/docker-mailserver/docker-mailserver@sha256:d0fe7668defe157aad57ea31b1707ad1e2fb57d7a91bdf17cbdf876549946c86
COPY tests/stack/seed/fixtures.json tests/stack/seed/postfix-virtual.cf tests/stack/seed/seed.py /seed/
ENTRYPOINT ["python3", "/seed/seed.py"]
