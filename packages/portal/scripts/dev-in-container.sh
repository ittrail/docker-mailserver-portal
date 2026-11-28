#!/bin/sh
# Inside node:24-alpine: copy the sources, install from the lockfiles, build, then run the
# dev server (test/dev-server.ts) with a throw-away self-signed certificate for localhost.
set -eu
mkdir -p /work
cd /src
tar -cf - --exclude=node_modules --exclude=dist --exclude='*.tsbuildinfo' --exclude=.dev-data \
  tsconfig.base.json packages/contract packages/portal vendor/saas-stack-oidc | tar -xf - -C /work
cd /work/vendor/saas-stack-oidc && npm ci --no-audit --no-fund --loglevel=error && npx tsc -p tsconfig.build.json
cd /work/packages/contract && npm ci --no-audit --no-fund --loglevel=error
cd /work/packages/portal && npm ci --no-audit --no-fund --loglevel=error && npm run build
node -e '
const { writeFileSync } = require("node:fs");
const { key, cert } = require("/work/packages/portal/dist/test/dev-cert.js").selfSigned("localhost");
writeFileSync("/tmp/dev.key", key, { mode: 0o600 });
writeFileSync("/tmp/dev.crt", cert);
'
exec node dist/test/dev-server.js
