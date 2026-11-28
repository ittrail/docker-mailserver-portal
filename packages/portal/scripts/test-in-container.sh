#!/bin/sh
# Inside node:24-alpine: copy the sources, install from the lockfiles, build, test.
set -eu
mkdir -p /work
cd /src
tar -cf - --exclude=node_modules --exclude=dist --exclude='*.tsbuildinfo' --exclude=.dev-data \
  tsconfig.base.json packages/contract packages/portal vendor/saas-stack-oidc | tar -xf - -C /work
echo "node $(node --version), npm $(npm --version)"
cd /work/vendor/saas-stack-oidc && npm ci --no-audit --no-fund --loglevel=error && npx tsc -p tsconfig.build.json
cd /work/packages/contract && npm ci --no-audit --no-fund --loglevel=error
cd /work/packages/portal && npm ci --no-audit --no-fund --loglevel=error
npm test
