# syntax=docker/dockerfile:1
# mailadmin-portal. Build context: the repository root.
#   docker build -f packages/portal/Dockerfile -t mailadmin-portal:<tag> .
# Runs as `node` (uid 1000) with a read-only root file system; only /data (the SQLite
# database) and a tmpfs /tmp are writable. No runtime dependency outside package-lock.json.

# The build stage runs on the platform of the machine that builds, also when the image is
# made for another one (linux/arm64 on an amd64 machine): what it makes is JavaScript and
# text, the same for every platform. Only the last stage is made per target platform.
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /build
COPY tsconfig.base.json ./
COPY vendor/saas-stack-oidc/ vendor/saas-stack-oidc/
COPY packages/contract/ packages/contract/
COPY packages/portal/ packages/portal/
RUN cd vendor/saas-stack-oidc \
 && npm ci --no-audit --no-fund --loglevel=error \
 && npx tsc -p tsconfig.build.json
RUN cd packages/contract && npm ci --no-audit --no-fund --loglevel=error
RUN cd packages/portal \
 && npm ci --no-audit --no-fund --loglevel=error \
 && npm run build \
 && npm prune --omit=dev --no-audit --no-fund --loglevel=error
# What makes that safe is checked at every build: no package the image keeps has an install
# script, is limited to a platform, or brings a compiled part.
RUN cd packages/portal \
 && node -e "const all = require('./package-lock.json').packages; \
    const bound = Object.keys(all).filter((n) => !all[n].dev && (all[n].hasInstallScript || all[n].os || all[n].cpu || all[n].libc)); \
    if (bound.length) { console.error('bound to a platform: ' + bound.join(', ')); process.exit(1); }" \
 && ! find node_modules -name '*.node' | grep .
# The image must not depend on the machine that builds it: a Windows working tree hands
# every file over as 0755, a Linux checkout as git and its umask say. npm made node_modules.
RUN find vendor packages -name node_modules -prune -o -type f -exec chmod 0644 {} + \
 && find vendor packages -name node_modules -prune -o -type d -exec chmod 0755 {} +

FROM node:24-alpine
ENV NODE_ENV=production
# The two local packages keep their place next to the portal, so the relative links npm
# made for the file: dependencies still resolve. Both have no dependencies of their own.
COPY --from=build /build/vendor/saas-stack-oidc/package.json /app/vendor/saas-stack-oidc/package.json
COPY --from=build /build/vendor/saas-stack-oidc/dist /app/vendor/saas-stack-oidc/dist
COPY --from=build /build/packages/contract/package.json /app/packages/contract/package.json
COPY --from=build /build/packages/contract/dist /app/packages/contract/dist
COPY --from=build /build/packages/portal/package.json /build/packages/portal/package-lock.json /app/packages/portal/
COPY --from=build /build/packages/portal/node_modules /app/packages/portal/node_modules
COPY --from=build /build/packages/portal/dist/src /app/packages/portal/dist/src
COPY --from=build /build/packages/portal/public /app/packages/portal/public
COPY --from=build /build/packages/portal/assets /app/packages/portal/assets
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
WORKDIR /app/packages/portal
ENV DATA_DIR=/data PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/src/main.js"]
