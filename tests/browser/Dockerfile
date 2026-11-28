# mailadmin-test-browser: Playwright (Chromium) with the compiled tests and their libraries.
# Build context: repository root (ignore file: tests/browser/Dockerfile.dockerignore).
FROM node:24-alpine AS build
WORKDIR /repo
COPY tsconfig.base.json ./

COPY packages/contract/package.json packages/contract/package-lock.json packages/contract/tsconfig.json packages/contract/
RUN cd packages/contract && npm ci --no-audit --no-fund
COPY packages/contract/src packages/contract/src
RUN cd packages/contract && npm run build

COPY vendor/saas-stack-oidc/package.json vendor/saas-stack-oidc/package-lock.json vendor/saas-stack-oidc/tsconfig.build.json vendor/saas-stack-oidc/
RUN cd vendor/saas-stack-oidc && npm ci --no-audit --no-fund
COPY vendor/saas-stack-oidc/src vendor/saas-stack-oidc/src
RUN cd vendor/saas-stack-oidc && npx tsc -p tsconfig.build.json

COPY tests/package.json tests/package-lock.json tests/
RUN cd tests && npm ci --no-audit --no-fund
COPY tests/ tests/
RUN cd tests && npx tsc -p tsconfig.json && test -f dist/browser/playwright.config.js

# The same Playwright version as @playwright/test in tests/package.json (the browsers are in the image).
FROM mcr.microsoft.com/playwright:v1.65.1-noble
# certutil: Chromium trusts the test CA through its NSS database (global-setup.ts imports /pki/ca.crt).
RUN apt-get update && apt-get install -y --no-install-recommends libnss3-tools && rm -rf /var/lib/apt/lists/*
WORKDIR /repo/tests
COPY --from=build /repo/packages/contract/package.json /repo/packages/contract/package.json
COPY --from=build /repo/packages/contract/dist /repo/packages/contract/dist
COPY --from=build /repo/vendor/saas-stack-oidc/package.json /repo/vendor/saas-stack-oidc/package.json
COPY --from=build /repo/vendor/saas-stack-oidc/dist /repo/vendor/saas-stack-oidc/dist
COPY --from=build /repo/tests/package.json /repo/tests/package.json
COPY --from=build /repo/tests/node_modules /repo/tests/node_modules
COPY --from=build /repo/tests/dist /repo/tests/dist
ENV CI=1
CMD ["npx", "playwright", "test", "-c", "dist/browser/playwright.config.js"]
