# Operators must select an approved, immutable Node 24 base image explicitly.
ARG NODE_BASE_IMAGE
ARG NODE_RUNTIME_BASE_IMAGE=docker.io/library/node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205
FROM ${NODE_BASE_IMAGE} AS dependencies
RUN apt-get update --error-on=any && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*

WORKDIR /app
RUN node -e 'const [major, minor, patch] = process.versions.node.split(".").map(Number); if (major !== 24 || minor < 22 || (minor === 22 && patch < 1)) throw new Error(`Select a Node.js 24.22.1+ base image in the 24 series; found ${process.version}.`);'
COPY LICENSE package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/controller/package.json apps/controller/package.json
COPY packages/audit/package.json packages/audit/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/iam/package.json packages/iam/package.json
COPY packages/occ/package.json packages/occ/package.json
COPY packages/utils/package.json packages/utils/package.json
RUN --mount=type=secret,id=corepack-env,required=false \
    --mount=type=secret,id=build-ca,required=false \
    set -eu; \
    if [ -f /run/secrets/build-ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build-ca; fi; \
    COREPACK_ENV_FILE=/run/secrets/corepack-env corepack pnpm --version
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=false \
    --mount=type=secret,id=build-ca,required=false \
    set -eu; \
    if [ -f /run/secrets/build-ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build-ca; fi; \
    COREPACK_ENABLE_NETWORK=0 \
    corepack pnpm install --frozen-lockfile --prod --ignore-scripts

# The stamp needs only Node, so it starts from the runtime base image the runtime stage already
# uses. On the dependencies stage, every build that changed runtime source had to unpack the
# full build base and its dependencies just to rewrite one HTML file.
FROM ${NODE_RUNTIME_BASE_IMAGE} AS console-build
WORKDIR /app
ARG OCC_BUILD_REVISION=""
COPY apps/controller/src/console/index.html apps/controller/src/console/index.html
COPY scripts/build-console-metadata.mjs scripts/build-console-metadata.mjs
RUN node scripts/build-console-metadata.mjs "$OCC_BUILD_REVISION"

FROM dependencies AS development
ENV NODE_ENV=development
WORKDIR /app

COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --chown=node:node packages packages
COPY --chown=node:node apps/controller apps/controller
COPY --from=console-build --chown=node:node /app/apps/controller/src/console/index.html apps/controller/src/console/index.html
COPY --chown=node:node migrations migrations
COPY --chown=node:node scripts scripts
COPY --chown=node:node deploy/presets deploy/presets
RUN mkdir -p /app/.development/configurations \
    && chown -R node:node /app/.development
ARG OCC_INSPECTED_WORKSPACE_GATEWAY_DIGEST
ARG OCC_INSPECTED_WORKSPACE_AGENT_DIGEST
ARG OCC_INSPECTED_OPENCLAW_GATEWAY_DIGEST
RUN --mount=type=bind,source=scripts/write-inspected-workspace-image-pin.ts,target=/tmp/write-inspected-workspace-image-pin.ts \
    node /tmp/write-inspected-workspace-image-pin.ts "$OCC_INSPECTED_WORKSPACE_GATEWAY_DIGEST" "$OCC_INSPECTED_WORKSPACE_AGENT_DIGEST" "$OCC_INSPECTED_OPENCLAW_GATEWAY_DIGEST"
# The route validators and serializers, precompiled with this image's Node and dependencies
# so the server loads them instead of compiling every schema at start
# (apps/controller/src/http/route-compilers.ts).
RUN node apps/controller/src/precompile-route-schemas.ts
# Warm a portable, read-only V8 compile cache as uid 1000 (node) for the API,
# worker, and precompiled route compilers so container cold-starts skip
# re-parsing/re-compiling JS/TS while writing zero bytes to ephemeral storage.
RUN set -eu; \
    install -d -m 0755 -o node -g node /opt/occ-compile-cache; \
    su -s /bin/sh node -c ' \
      NODE_COMPILE_CACHE=/opt/occ-compile-cache NODE_COMPILE_CACHE_PORTABLE=1 \
      node --input-type=module -e " \
        await import(\"./apps/controller/src/api-startup.ts\"); \
        await import(\"./apps/controller/src/worker.ts\"); \
        await import(\"./apps/controller/src/backends/repository-credentials/receipt-server.ts\"); \
        await import(\"./apps/controller/src/backends/repository-credentials/prepared-git-owner.ts\"); \
        await import(\"./apps/controller/src/metrics/listener.ts\"); \
        await import(\"./apps/controller/dist/route-compilers.cjs\"); \
      " \
    '; \
    chown -R root:root /opt/occ-compile-cache; \
    chmod -R a=rX /opt/occ-compile-cache; \
    find /opt/occ-compile-cache -exec touch -h -d @0 {} +; \
    test "$(find /opt/occ-compile-cache -type f | wc -l)" -gt 0
ENV NODE_COMPILE_CACHE=/opt/occ-compile-cache \
    NODE_COMPILE_CACHE_PORTABLE=1

USER node
RUN test -r /opt/occ-compile-cache && test ! -w /opt/occ-compile-cache \
    && node -e 'const dir = require("node:module").getCompileCacheDir(); if (!dir || !dir.startsWith("/opt/occ-compile-cache/")) throw new Error(`Expected baked read-only compile cache; got ${dir}`);'
ENTRYPOINT ["node"]
CMD ["apps/controller/src/server.mjs"]

FROM ${NODE_RUNTIME_BASE_IMAGE} AS runtime
RUN node -e 'const [major, minor, patch] = process.versions.node.split(".").map(Number); if (major !== 24 || minor < 22 || (minor === 22 && patch < 1)) throw new Error(`Select a Node.js 24.22.1+ base image in the 24 series; found ${process.version}.`);'
RUN apt-get update --error-on=any && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /app

COPY --from=dependencies --chown=node:node /app/ ./
COPY --chown=node:node package.json pnpm-workspace.yaml ./
COPY --chown=node:node packages/audit/package.json packages/audit/package.json
COPY --chown=node:node packages/audit/src packages/audit/src
COPY --chown=node:node packages/contracts/package.json packages/contracts/package.json
COPY --chown=node:node packages/contracts/src packages/contracts/src
COPY --chown=node:node packages/iam/package.json packages/iam/package.json
COPY --chown=node:node packages/iam/src packages/iam/src
COPY --chown=node:node packages/occ/package.json packages/occ/package.json
COPY --chown=node:node packages/occ/src packages/occ/src
COPY --chown=node:node packages/utils/package.json packages/utils/package.json
COPY --chown=node:node packages/utils/src packages/utils/src
COPY --chown=node:node apps/controller/src apps/controller/src
COPY --chown=node:node apps/controller/plugins apps/controller/plugins
COPY --from=console-build --chown=node:node /app/apps/controller/src/console/index.html apps/controller/src/console/index.html
COPY --chown=node:node migrations/[0-9]*.sql migrations/
COPY --chown=node:node migrations/meta/_journal.json migrations/meta/_journal.json
COPY --chown=node:node migrations/meta/_canonical-history.json migrations/meta/_canonical-history.json
COPY --chown=node:node scripts/migrate-production.ts scripts/migrate-production.ts
COPY --chown=node:node scripts/migration-history.mjs scripts/migration-history.mjs
COPY --chown=node:node scripts/migration-catalog.ts scripts/migration-catalog.ts
COPY --chown=node:node scripts/migration-history-preflight.ts scripts/migration-history-preflight.ts
COPY --chown=node:node scripts/bootstrap-installation.mjs scripts/bootstrap-installation.mjs
COPY --chown=node:node scripts/lib/bootstrap-configuration.ts scripts/lib/bootstrap-configuration.ts
COPY --chown=node:node scripts/lib/bootstrap-credentials.ts scripts/lib/bootstrap-credentials.ts
COPY --chown=node:node scripts/auth-maintain.ts scripts/auth-maintain.ts
COPY --chown=node:node scripts/lib/auth-maintain-arguments.ts scripts/lib/auth-maintain-arguments.ts
COPY --chown=node:node deploy/presets deploy/presets
COPY --chown=node:node scripts/production-healthcheck.ts scripts/production-healthcheck.ts
ARG OCC_INSPECTED_WORKSPACE_GATEWAY_DIGEST
ARG OCC_INSPECTED_WORKSPACE_AGENT_DIGEST
ARG OCC_INSPECTED_OPENCLAW_GATEWAY_DIGEST
RUN --mount=type=bind,source=scripts/write-inspected-workspace-image-pin.ts,target=/tmp/write-inspected-workspace-image-pin.ts \
    node /tmp/write-inspected-workspace-image-pin.ts "$OCC_INSPECTED_WORKSPACE_GATEWAY_DIGEST" "$OCC_INSPECTED_WORKSPACE_AGENT_DIGEST" "$OCC_INSPECTED_OPENCLAW_GATEWAY_DIGEST"
# As in the development stage: precompiled route validators and serializers for this image.
RUN node apps/controller/src/precompile-route-schemas.ts
# As in the development stage: warm a portable, read-only V8 compile cache as uid 1000 (node).
RUN set -eu; \
    install -d -m 0755 -o node -g node /opt/occ-compile-cache; \
    su -s /bin/sh node -c ' \
      NODE_COMPILE_CACHE=/opt/occ-compile-cache NODE_COMPILE_CACHE_PORTABLE=1 \
      node --input-type=module -e " \
        await import(\"./apps/controller/src/api-startup.ts\"); \
        await import(\"./apps/controller/src/worker.ts\"); \
        await import(\"./apps/controller/src/backends/repository-credentials/receipt-server.ts\"); \
        await import(\"./apps/controller/src/backends/repository-credentials/prepared-git-owner.ts\"); \
        await import(\"./apps/controller/src/metrics/listener.ts\"); \
        await import(\"./apps/controller/dist/route-compilers.cjs\"); \
      " \
    '; \
    chown -R root:root /opt/occ-compile-cache; \
    chmod -R a=rX /opt/occ-compile-cache; \
    find /opt/occ-compile-cache -exec touch -h -d @0 {} +; \
    test "$(find /opt/occ-compile-cache -type f | wc -l)" -gt 0
ENV NODE_COMPILE_CACHE=/opt/occ-compile-cache \
    NODE_COMPILE_CACHE_PORTABLE=1

USER node
RUN test -r /opt/occ-compile-cache && test ! -w /opt/occ-compile-cache \
    && node -e 'const dir = require("node:module").getCompileCacheDir(); if (!dir || !dir.startsWith("/opt/occ-compile-cache/")) throw new Error(`Expected baked read-only compile cache; got ${dir}`);'
ENTRYPOINT ["node"]
CMD ["apps/controller/src/server.mjs"]
