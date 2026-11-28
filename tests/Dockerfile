# mailadmin-test-tools: the compiled tests, libraries and mocks. Used by the runner and by
# every stand-in service (dns, signin, edge, echo, badclient). Build context: repository root.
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
RUN cd tests && npx tsc -p tsconfig.json

FROM node:24-alpine
WORKDIR /repo/tests
COPY --from=build /repo/packages/contract/package.json /repo/packages/contract/package.json
COPY --from=build /repo/packages/contract/dist /repo/packages/contract/dist
COPY --from=build /repo/vendor/saas-stack-oidc/package.json /repo/vendor/saas-stack-oidc/package.json
COPY --from=build /repo/vendor/saas-stack-oidc/dist /repo/vendor/saas-stack-oidc/dist
COPY --from=build /repo/tests/package.json /repo/tests/package.json
COPY --from=build /repo/tests/node_modules /repo/tests/node_modules
COPY --from=build /repo/tests/dist /repo/tests/dist
USER node
CMD ["node", "dist/lib/run-suite.js", "stack"]
