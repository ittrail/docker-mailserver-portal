#!/bin/sh
# Runs inside the `runner` service (node:24-alpine) of the mailadmin-wdev stack. The
# repository is mounted read-only at /src; sources are copied, installed and built here.
set -eu
node --version
mkdir -p /work
tar -C /src --exclude=node_modules --exclude=dist -cf - tsconfig.base.json packages/contract packages/worker | tar -C /work -xf -
cd /work/packages/contract && npm ci --no-audit --no-fund --loglevel=error && npm run build --silent
cd /work/packages/worker && npm ci --no-audit --no-fund --loglevel=error && npx tsc -p tsconfig.json
files=$(ls dist/test/integration/*.test.js | grep -- "${INTEGRATION_FILTER:-}" || true)
[ -n "$files" ] || { echo "no integration test matches '${INTEGRATION_FILTER:-}'"; exit 1; }
# shellcheck disable=SC2086
exec node --test --test-concurrency=1 --test-timeout=1200000 $files
