#!/usr/bin/env bash
# The one command for the cross-cutting tests.
#
#   tests/run.sh [--keep] [--no-build] [--no-build-pair] [--no-pair] [--v03] [suite …] [file filter …]
#
#   --no-build       build no image at all (reuse every image as it is)
#   --no-build-pair  build the test images, but reuse mailadmin-worker:dev and
#                    mailadmin-portal:dev as they are (e.g. while packages/ is being edited)
#   --no-pair  do not build or start worker/portal even for suites that need them (shows that
#              those suites fail to connect instead of passing by accident)
#   --v03      also start profile v03 (the five portals of the v0.3 sign-in modes) with the
#              pair. Off by default.
#
#   suites:  stack     the stack itself and the image behaviour (no worker/portal needed)
#            contract  every worker task against the real mailserver (needs the workers, not the portal)
#            matrix    rights matrix: portal routes × people, protected addresses, worker tasks × actors
#            browser   Playwright flows in German and English, plus the screenshots (needs the pair)
#            security  uniform answers, rate limits, links, CSRF, headers, read-only, breaker,
#                      the example stack of deploy/ (rendered, not started), and last: no secret
#                      in any container log
#   default: stack contract matrix browser security (security last: its log check covers the
#            whole run, the browser suite included)
#   file filter: any other word not starting with '-' keeps only the test files whose path
#            contains it, e.g. `tests/run.sh contract 17-guards`; for browser it is
#            Playwright's file filter, e.g. `tests/run.sh browser fail2ban`
#
# Screenshots of the browser suite land in tests/.artifacts/screenshots/ (git-ignored), as
# <name>-<language>-<width>.png, the top of a page as <name>-<language>-1280-top.png;
# scripts/update-screenshots.sh takes the documentation's from there.
#
# Every run starts from FRESH volumes (seeded again), prints one summary table and exits
# non-zero if anything failed. --keep leaves the stack up for debugging; remove it later with
#   docker compose -p mailadmin-test -f tests/stack/compose.yaml --profile pair --profile minimal --profile run --profile browser --profile v03 down -v --remove-orphans
#
# Profile v03 (the five portals of the v0.3 sign-in modes) is started only with --v03; the
# teardown always removes it.
#
# Docker hygiene: only the compose project `mailadmin-test` is touched; nothing is published
# on the host; the networks are internal (no route to the outside).
set -euo pipefail
cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1

P=mailadmin-test
DC=(docker compose -p "$P" -f tests/stack/compose.yaml)
ALL_PROFILES=(--profile pair --profile minimal --profile run --profile browser --profile v03)

KEEP=0
BUILD=1
BUILD_PAIR=1
NO_PAIR=0
V03=0
suites=()
only=()
for a in "$@"; do
  case "$a" in
    --keep) KEEP=1 ;;
    --no-build) BUILD=0 ;;
    --no-build-pair) BUILD_PAIR=0 ;;
    --no-pair) NO_PAIR=1 ;;
    --v03) V03=1 ;;
    stack | contract | matrix | security | browser) suites+=("$a") ;;
    -*) echo "unknown argument: $a" >&2; exit 2 ;;
    *) only+=("$a") ;;
  esac
done
[ ${#suites[@]} -eq 0 ] && suites=(stack contract matrix browser security)

# contract needs the three workers only; matrix, security and browser need the portal as well
need_worker=0
need_pair=0
need_browser=0
for s in "${suites[@]}"; do
  [ "$s" != stack ] && need_worker=1
  case "$s" in matrix | security | browser) need_pair=1 ;; esac
  [ "$s" = browser ] && need_browser=1
done
[ "$NO_PAIR" -eq 1 ] && need_worker=0 && need_pair=0 && need_browser=0

teardown() {
  "${DC[@]}" "${ALL_PROFILES[@]}" down -v --remove-orphans --timeout 60 >/dev/null 2>&1 || true
}
finish() {
  local rc=$?
  if [ "$KEEP" -eq 1 ]; then
    echo "[run] --keep: stack left running (project $P)"
  else
    echo "[run] removing containers, networks and volumes of $P"
    teardown
  fi
  exit "$rc"
}
trap finish EXIT

echo "[run] fresh start: removing old $P containers and volumes"
teardown

if [ "$BUILD" -eq 1 ]; then
  echo "[run] building test images"
  "${DC[@]}" --profile run build seed runner
  if [ "$need_worker" -eq 1 ] && [ "$BUILD_PAIR" -eq 1 ]; then
    echo "[run] building mailadmin-worker:dev"
    docker build -q -f packages/worker/Dockerfile -t mailadmin-worker:dev .
  fi
  if [ "$need_pair" -eq 1 ] && [ "$BUILD_PAIR" -eq 1 ]; then
    echo "[run] building mailadmin-portal:dev"
    docker build -q -f packages/portal/Dockerfile -t mailadmin-portal:dev .
  fi
  [ "$need_browser" -eq 1 ] && "${DC[@]}" --profile browser build browser
fi

for img in mailadmin-worker:dev mailadmin-portal:dev; do
  case "$img" in mailadmin-portal:*) [ "$need_pair" -eq 1 ] || continue ;; *) [ "$need_worker" -eq 1 ] || continue ;; esac
  docker image inspect "$img" >/dev/null 2>&1 || { echo "[run] image $img is missing (build it, or drop --no-build/--no-build-pair)" >&2; exit 2; }
  echo "[run] using $img $(docker image inspect -f '{{.Id}} built {{.Created}}' "$img" | cut -c1-19,72-)"
done

up_profiles=()
what=""
if [ "$need_pair" -eq 1 ]; then
  # portal-min (profile minimal, the required variables only) for security/82-minimal
  up_profiles+=(--profile pair --profile minimal); what=", workers and portals"
  if [ "$V03" -eq 1 ]; then up_profiles+=(--profile v03); what="$what, profile v03"; fi
elif [ "$need_worker" -eq 1 ]; then
  up_profiles+=(--profile worker); what=", workers (no portal)"
fi
echo "[run] starting the stack (seed, mailserver, stand-ins$what)"
"${DC[@]}" "${up_profiles[@]}" up -d --wait --wait-timeout 300

# The example stack of deploy/ for security/80-compose, rendered on the host with
# `docker compose config`: nothing is started and no image is pulled. Once with an invented
# value for every name the file requires, once with an env file of no lines, once with
# deploy/env.example as it ships, and once per required name with that one line missing.
# A name set in the calling shell is taken out of the way, because Compose prefers the shell
# to the env file. A render that fails is a result, not an error of this script: the test
# reads the exit codes and the messages.
COMPOSE_CHECK=tests/.artifacts/compose-check
render_example_compose() {
  local dir=$COMPOSE_CHECK file=deploy/compose.yaml n used required
  rm -rf "$dir"
  mkdir -p "$dir/missing"
  cp "$file" deploy/env.example "$dir/" 2>/dev/null || true
  cp packages/portal/package.json "$dir/portal.package.json"
  cp packages/worker/package.json "$dir/worker.package.json"
  used=$(grep -v '^[[:space:]]*#' "$file" 2>/dev/null | grep -o '\${[A-Z][A-Z0-9_]*' | tr -d '${' | sort -u || true)
  required=$(grep -v '^[[:space:]]*#' "$file" 2>/dev/null | grep -o '\${[A-Z][A-Z0-9_]*:?' | tr -d '${:?' | sort -u || true)
  local clean=(env)
  for n in $used; do clean+=(-u "$n"); done
  : > "$dir/empty.env"
  : > "$dir/values.env"
  for n in $required; do echo "$n=compose-check-$n" >> "$dir/values.env"; done
  compose_config() { # <name of the result> <env file>
    local code=0
    "${clean[@]}" docker compose -p mailadmin-example --project-directory "$dir" --env-file "$2" -f "$file" \
      config --format json > "$dir/$1.json" 2> "$dir/$1.err" || code=$?
    echo "$code" > "$dir/$1.exit"
  }
  compose_config rendered "$dir/values.env"
  compose_config empty "$dir/empty.env"
  compose_config example "$dir/env.example"
  for n in $required; do
    grep -v "^$n=" "$dir/values.env" > "$dir/missing.env" || true
    compose_config "missing/$n" "$dir/missing.env"
  done
}

copy_screenshots() {
  local out=tests/.artifacts/screenshots
  mkdir -p "$out"
  rm -f "$out"/*.png
  "${DC[@]}" --profile run run --rm --no-deps -T runner     sh -c 'cd /results/screenshots 2>/dev/null && tar -cf - . || true' | tar -xf - -C "$out" || true
  echo "[run] screenshots: $(ls "$out"/*.png 2>/dev/null | wc -l) PNGs in $out"
}

rc=0
for s in "${suites[@]}"; do
  echo
  echo "================================================================ suite: $s"
  if [ "$s" = browser ]; then
    "${DC[@]}" --profile browser run --rm --no-deps browser       npx playwright test -c dist/browser/playwright.config.js ${only[@]+"${only[@]}"} || rc=1
    copy_screenshots
  else
    if [ "$s" = security ]; then
      echo "[run] rendering the example stack of deploy/ (docker compose config; nothing is started)"
      render_example_compose
      tar -cf - -C "$COMPOSE_CHECK" . | "${DC[@]}" --profile run run --rm --no-deps -T runner \
        sh -c 'rm -rf /results/compose-check && mkdir -p /results/compose-check && tar -xf - -C /results/compose-check' || rc=1
    fi
    "${DC[@]}" --profile run run --rm --no-deps runner node dist/lib/run-suite.js "$s" ${only[@]+"${only[@]}"} || rc=1
  fi
done

echo
echo "================================================================ summary"
"${DC[@]}" --profile run run --rm --no-deps runner node dist/lib/summary.js "${suites[@]}" || rc=1
exit "$rc"
