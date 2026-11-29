#!/usr/bin/env bash
# The steps of .github/workflows/release.yml, one per call. The workflow stays a list of
# steps, and each step can be tried on a development machine against a registry of your own.
#
#   release.sh check <tag>   the tag is v<x.y.z> or v<x.y.z>-rc.<n>, portal and worker carry
#                            the version <x.y.z>, and CHANGELOG.md has a section "## <x.y.z>"
#   release.sh build <tag>   both images for every platform, each one loaded into the local
#                            Docker as release-check/<portal|worker>:<architecture>
#   release.sh start         each of those started with no settings: it must end with exit
#                            code 1 and name WORKER_TOKEN in the one line it logs
#   release.sh push <tag>    both images for all platforms, pushed as $IMAGE:<tag> and
#                            $IMAGE-worker:<tag> and under no other tag; then asks the
#                            registry whether it holds exactly what `start` ran
#   release.sh notes <tag> <portal reference> <worker reference>
#                            the text of the release, on standard output: the section of
#                            the changelog, then both references as lines of a compose file
#
# Environment:
#   IMAGE           name of the portal's image without a tag, for example
#                   ghcr.io/<owner>/<repository>; the worker's is $IMAGE-worker (build, push)
#   SOURCE          address of the repository, for the label `source` (build, push)
#   WORK            folder for what one step hands to the next (default $RUNNER_TEMP/release)
#   PLATFORMS       default "linux/amd64 linux/arm64"
#   BUILDX_BUILDER  read by docker itself: the builder. It must build every platform and be
#                   able to push (driver docker-container). Starting the image of another
#                   platform needs QEMU on the machine.
#
# Needs bash, git, jq and docker with buildx. The label `revision` is the commit that is
# checked out, so run it from a clean checkout. A release of -rc.<n> carries the full tag
# (v0.3.1-rc.1) as tag and as label `version`, never the plain version's.
set -euo pipefail
cd "$(dirname "$0")/../.."

NAMES=(portal worker)
read -r -a PLATFORM_LIST <<< "${PLATFORMS:-linux/amd64 linux/arm64}"
WORK="${WORK:-${RUNNER_TEMP:-/tmp}/release}"

die() {
  if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::error::$*"; else echo "release: $*" >&2; fi
  exit 1
}

# <tag> -> <x.y.z>; fails when the tag has another shape
version_of() {
  local number='(0|[1-9][0-9]*)'
  [[ "$1" =~ ^v($number\.$number\.$number)(-rc\.$number)?$ ]] || return 1
  echo "${BASH_REMATCH[1]}"
}

# <x.y.z> -> the text under the heading "## <x.y.z>" of CHANGELOG.md, up to the next "## "
changelog_section() {
  awk -v heading="## $1" '
    on && /^## / { exit }
    on { print }
    $0 == heading || index($0, heading " ") == 1 { on = 1 }
  ' CHANGELOG.md | sed -e '/[^[:space:]]/,$!d'
}

image_of() {
  case "$1" in
    portal) echo "${IMAGE:?IMAGE is not set}" ;;
    worker) echo "${IMAGE:?IMAGE is not set}-worker" ;;
  esac
}

# linux/arm64 -> arm64
arch_of() {
  local arch="${1#*/}"
  echo "${arch//\//-}"
}

# <portal|worker> <tag> <further arguments of `docker buildx build`...>
# Everything that decides what is in the image is here and nowhere else, so that the build
# for one platform and the build that pushes produce the same image from the same cache.
build_image() {
  local name="$1" tag="$2" image
  shift 2
  image="$(image_of "$name")"
  docker buildx build \
    --file "packages/$name/Dockerfile" \
    --provenance=false --sbom=false \
    --label "org.opencontainers.image.title=${image##*/}" \
    --label "org.opencontainers.image.version=$tag" \
    --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" \
    --label "org.opencontainers.image.source=${SOURCE:?SOURCE is not set}" \
    --label "org.opencontainers.image.licenses=MIT" \
    "$@" .
}

cmd_check() {
  local tag="${1:?usage: release.sh check <tag>}" version name have text
  version="$(version_of "$tag")" || die "the tag $tag is neither v<x.y.z> nor v<x.y.z>-rc.<n>"
  for name in "${NAMES[@]}"; do
    have="$(jq -r .version "packages/$name/package.json")"
    [ "$have" = "$version" ] || die "packages/$name/package.json carries the version $have; the tag $tag needs $version"
  done
  text="$(changelog_section "$version")"
  [ -n "$text" ] || die "CHANGELOG.md has no section \"## $version\" with text in it"
  echo "release: $tag is version $version; portal and worker carry it; CHANGELOG.md has its section"
}

cmd_build() {
  local tag="${1:?usage: release.sh build <tag>}" name platform arch
  version_of "$tag" > /dev/null || die "the tag $tag is neither v<x.y.z> nor v<x.y.z>-rc.<n>"
  for name in "${NAMES[@]}"; do
    for platform in "${PLATFORM_LIST[@]}"; do
      arch="$(arch_of "$platform")"
      echo "== building $name for $platform"
      build_image "$name" "$tag" --platform "$platform" --load --tag "release-check/$name:$arch"
    done
  done
}

# <local image> -> the digest of its configuration, which names the image whatever registry
# or tag it is under. `docker image inspect` gives it only with one of Docker's two image
# stores; a saved image names its configuration by that digest with both.
config_of() {
  local digest
  digest="$(docker save "$1" | tar -xOf - manifest.json | jq -r '.[0].Config' | grep -oE '[0-9a-f]{64}')" || return 1
  echo "sha256:$digest"
}

# What a program logs when it is started with no settings at all. Both write one line of
# JSON and end with exit code 1; they differ in where the reason stands:
#   portal  "msg" begins with "configuration:" and names every missing setting
#   worker  "msg" is "worker not started", "reason" names every missing setting
refusal_of() {
  case "$1" in
    portal) echo 'select(.level == "error" and ((.msg // "") | startswith("configuration:") and contains("WORKER_TOKEN")))' ;;
    worker) echo 'select(.level == "error" and .msg == "worker not started" and ((.reason // "") | contains("WORKER_TOKEN")))' ;;
  esac
}

cmd_start() {
  local name platform arch container output code lines config failed=0
  mkdir -p "$WORK"
  for name in "${NAMES[@]}"; do
    for platform in "${PLATFORM_LIST[@]}"; do
      arch="$(arch_of "$platform")"
      : > "$WORK/started-$name-$arch"
      container="release-check-$name-$arch"
      code=0
      # No --rm: should the program keep running, `timeout` ends the client only, and the
      # container is removed by name below.
      output="$(timeout 120 docker run --name "$container" --platform "$platform" "release-check/$name:$arch" 2>&1)" || code=$?
      docker rm --force "$container" > /dev/null 2>&1 || true
      lines="$(jq -R -c "fromjson? | select(type == \"object\") | $(refusal_of "$name")" <<< "$output" | wc -l)"
      echo "== $name for $platform, started with no settings: exit code $code"
      echo "$output"
      if [ "$code" -ne 1 ] || [ "$lines" -ne 1 ]; then
        echo "   NOT as expected: exit code 1 and one line that refuses to start and names WORKER_TOKEN (found $lines)"
        failed=1
        continue
      fi
      # Which image that was, for `push` to compare with what the registry holds.
      config="$(config_of "release-check/$name:$arch")" || die "cannot read the configuration of release-check/$name:$arch"
      echo "$config" > "$WORK/started-$name-$arch"
      echo "   image configuration $config"
    done
  done
  [ "$failed" -eq 0 ] || die "an image did not refuse to start as expected"
  echo "release: every image refused to start without settings, naming WORKER_TOKEN, with exit code 1"
}

cmd_push() {
  local tag="${1:?usage: release.sh push <tag>}" name image ref digest index platform arch manifest config started
  version_of "$tag" > /dev/null || die "the tag $tag is neither v<x.y.z> nor v<x.y.z>-rc.<n>"
  for name in "${NAMES[@]}"; do
    for platform in "${PLATFORM_LIST[@]}"; do
      [ -s "$WORK/started-$name-$(arch_of "$platform")" ] || die "$name for $platform has not passed \`release.sh start\`; nothing is pushed"
    done
  done
  for name in "${NAMES[@]}"; do
    image="$(image_of "$name")"
    ref="$image:$tag"
    echo "== pushing $ref for ${PLATFORM_LIST[*]}"
    build_image "$name" "$tag" --platform "$(IFS=,; echo "${PLATFORM_LIST[*]}")" --push \
      --tag "$ref" --metadata-file "$WORK/$name-push.json"
    digest="$(jq -r '."containerimage.digest" // ""' "$WORK/$name-push.json")"
    [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "the build of $ref reported no digest"

    # Ask the registry, not the build: the tag leads to that digest, and behind it stands,
    # for every platform, the very image that `start` ran (same configuration, and with it
    # the same layers).
    # (`{{json .Manifest}}`, because buildx prints its own table for a format that begins
    # with `{{.Manifest`.)
    [ "$(docker buildx imagetools inspect "$ref" --format '{{json .Manifest}}' | jq -r '.digest')" = "$digest" ] \
      || die "$ref does not lead to $digest in the registry"
    index="$(docker buildx imagetools inspect --raw "$image@$digest")"
    for platform in "${PLATFORM_LIST[@]}"; do
      arch="$(arch_of "$platform")"
      manifest="$(jq -r --arg os "${platform%%/*}" --arg arch "${platform#*/}" \
        '.manifests[] | select(.platform.os == $os and .platform.architecture == $arch) | .digest' <<< "$index")"
      [[ "$manifest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "$ref has no image for $platform"
      config="$(docker buildx imagetools inspect --raw "$image@$manifest" | jq -r '.config.digest // ""')"
      started="$(cat "$WORK/started-$name-$arch")"
      [ -n "$config" ] && [ "$config" = "$started" ] \
        || die "$ref for $platform is not the image that was started (pushed $config, started $started)"
      echo "   $platform: $manifest, the image that was started"
    done
    echo "release: pushed $ref@$digest"
    if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "$name=$ref@$digest" >> "$GITHUB_OUTPUT"; fi
  done
}

cmd_notes() {
  local usage='usage: release.sh notes <tag> <portal reference> <worker reference>'
  local tag="${1:?$usage}" portal="${2:?$usage}" worker="${3:?$usage}" version ref platforms
  version="$(version_of "$tag")" || die "the tag $tag is neither v<x.y.z> nor v<x.y.z>-rc.<n>"
  for ref in "$portal" "$worker"; do
    [[ "$ref" =~ ^[^[:space:]@]+:"$tag"@sha256:[0-9a-f]{64}$ ]] || die "not a reference of $tag with a digest: $ref"
  done
  changelog_section "$version"
  platforms="${PLATFORM_LIST[*]}"
  cat <<EOF

## Images

Platforms: ${platforms// /, }. The images are published under the tag \`$tag\` and under no other. A tag can be moved, a digest cannot: with the digest behind the tag, a compose file runs exactly these images.

\`\`\`yaml
  mailadmin-portal:
    image: $portal

  mailadmin-worker:
    image: $worker
\`\`\`
EOF
}

command="${1:-}"
[ $# -eq 0 ] || shift
case "$command" in
  check | build | start | push | notes) "cmd_$command" "$@" ;;
  *) sed -n '2,16p' "$0" >&2; exit 2 ;;
esac
