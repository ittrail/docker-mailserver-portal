#!/usr/bin/env bash
# Build the two images of this repository and push them to a registry.
#
#   REGISTRY=registry.example.com/team bash scripts/build-images.sh v0.3.1            build and push both
#   REGISTRY=registry.example.com/team bash scripts/build-images.sh v0.3.1 portal     only the portal (worker: `worker`)
#   bash scripts/build-images.sh v0.3.1 --no-push                                     build only
#
# REGISTRY is the registry and the owner the images are pushed under; there is no default.
# The images are $REGISTRY/docker-mailserver-portal and $REGISTRY/docker-mailserver-portal-worker.
# With --no-push REGISTRY may be left out: the images then carry these two names without a
# registry in front.
#
# Worker and portal carry their own versions; an image is built only when its package.json
# says the version given here. A release of one side alone names that side.
#
# Needs: Docker with BuildKit, a clean git tree (the images carry the commit as a label) and,
# to push, a `docker login` at the registry done by you with an account that may write
# packages. Builds for the platform of this machine. Prints the digest of each pushed image;
# put it behind the tag in your compose file (`image: …:v0.3.1@sha256:…`), so the stack runs
# exactly these bytes.
set -euo pipefail

VERSION="${1:?usage: [REGISTRY=<registry>/<owner>] build-images.sh <version, e.g. v0.3.1> [worker|portal] [--no-push]}"
shift
PUSH=1
NAMES="worker portal"
for arg in "$@"; do
  case "$arg" in
    --no-push) PUSH=0 ;;
    worker|portal) NAMES="$arg" ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

REGISTRY="${REGISTRY:-}"
REGISTRY="${REGISTRY%/}"
if [ "$PUSH" = 1 ] && [ -z "$REGISTRY" ]; then
  echo "REGISTRY is not set: name the registry and owner to push to (REGISTRY=registry.example.com/team), or build only with --no-push" >&2
  exit 2
fi

cd "$(dirname "$0")/.."

case "$VERSION" in
  v[0-9]*.[0-9]*.[0-9]*) ;;
  *) echo "version must look like v1.2.3" >&2; exit 2 ;;
esac

# The tag is what the program reports about itself.
for pkg in $NAMES; do
  have="v$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "packages/$pkg/package.json" | head -1)"
  if [ "$have" != "$VERSION" ]; then
    echo "packages/$pkg/package.json says $have, not $VERSION" >&2
    exit 2
  fi
done

if [ -n "$(git status --porcelain -- packages vendor tsconfig.base.json)" ]; then
  echo "uncommitted changes under packages/, vendor/ or tsconfig.base.json; commit first" >&2
  exit 2
fi
REVISION="$(git rev-parse HEAD)"

for name in $NAMES; do
  case "$name" in
    portal) title=docker-mailserver-portal ;;
    worker) title=docker-mailserver-portal-worker ;;
  esac
  image="${REGISTRY:+$REGISTRY/}$title:$VERSION"
  echo "== building $image"
  docker build \
    --provenance=false --sbom=false \
    -f "packages/$name/Dockerfile" \
    --label "org.opencontainers.image.title=$title" \
    --label "org.opencontainers.image.version=$VERSION" \
    --label "org.opencontainers.image.revision=$REVISION" \
    -t "$image" .
  if [ "$PUSH" = 1 ]; then
    docker push "$image"
    echo "== pushed: $(docker buildx imagetools inspect "$image" --format '{{.Name}}@{{.Manifest.Digest}}')"
  fi
done
