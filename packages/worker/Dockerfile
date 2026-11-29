# mailadmin-worker. Build from the repository root:
#   docker build -f packages/worker/Dockerfile -t mailadmin-worker:dev .
# Run with a read-only root file system, no capabilities, and the host's docker group as
# a supplementary group (for /var/run/docker.sock), e.g.
#   --read-only --cap-drop ALL --group-add <gid of docker.sock> -v /var/run/docker.sock:/var/run/docker.sock
#   -e WORKER_TOKEN=<secret> -e MAILSERVER_CONTAINER=<name of the mailserver container> (both required)

# The build stage runs on the platform of the machine that builds, also when the image is
# made for another one (linux/arm64 on an amd64 machine): what it makes is JavaScript and
# text, the same for every platform. Only the last stage is made per target platform.
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
COPY tsconfig.base.json ./
COPY packages/contract/package.json packages/contract/package-lock.json packages/contract/tsconfig.json packages/contract/
RUN npm --prefix packages/contract ci --no-audit --no-fund --loglevel=error
COPY packages/contract/src packages/contract/src
RUN npm --prefix packages/contract run build --silent
COPY packages/worker/package.json packages/worker/package-lock.json packages/worker/
RUN npm --prefix packages/worker ci --no-audit --no-fund --loglevel=error
COPY packages/worker/tsconfig.json packages/worker/tsconfig.build.json packages/worker/
COPY packages/worker/src packages/worker/src
RUN cd packages/worker && npx tsc -p tsconfig.build.json \
 && npm prune --omit=dev --no-audit --no-fund --loglevel=error
# What makes that safe is checked at every build: no package the image keeps has an install
# script, is limited to a platform, or brings a compiled part.
RUN cd packages/worker \
 && node -e "const all = require('./package-lock.json').packages; \
    const bound = Object.keys(all).filter((n) => !all[n].dev && (all[n].hasInstallScript || all[n].os || all[n].cpu || all[n].libc)); \
    if (bound.length) { console.error('bound to a platform: ' + bound.join(', ')); process.exit(1); }" \
 && ! find node_modules -name '*.node' | grep .
# The image must not depend on the machine that builds it: a Windows working tree hands
# every file over as 0755, a Linux checkout as git and its umask say. npm made node_modules.
RUN find packages -name node_modules -prune -o -type f -exec chmod 0644 {} + \
 && find packages -name node_modules -prune -o -type d -exec chmod 0755 {} +

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
# The contract is the only runtime dependency (node_modules/@mailadmin/contract links to it).
COPY --from=build /app/packages/contract/package.json packages/contract/package.json
COPY --from=build /app/packages/contract/dist packages/contract/dist
COPY --from=build /app/packages/worker/package.json packages/worker/package.json
COPY --from=build /app/packages/worker/node_modules packages/worker/node_modules
COPY --from=build /app/packages/worker/dist/src packages/worker/dist/src
USER node
EXPOSE 8081
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "require('http').get({host:'127.0.0.1',port:process.env.PORT||8081,path:'/healthz',timeout:4000},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]
CMD ["node", "packages/worker/dist/src/main.js"]
