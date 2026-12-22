# Operators must select an approved, immutable Node 24 base image explicitly.
ARG NODE_BASE_IMAGE
ARG NODE_RUNTIME_BASE_IMAGE=docker.io/library/node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205
# Each base is an earlier stage or an image that meets the requirements in
# docs/guides/deploy/image-bases.md. Only the Debian stages run Debian package tools.
ARG BUILD_BASE=debian-build-base
ARG RUNTIME_BASE=debian-runtime-base
FROM ${NODE_BASE_IMAGE} AS debian-build-base
RUN apt-get update --error-on=any && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*

FROM ${NODE_RUNTIME_BASE_IMAGE} AS debian-runtime-base
RUN apt-get update --error-on=any && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*

FROM ${BUILD_BASE} AS dependencies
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
# --no-optional: better-auth declares drizzle-kit as an optional peer, and pnpm
# resolves it from the root devDependencies, so a --prod install still ships
# drizzle-kit with three esbuild Go binaries. The controller never loads them,
# and image vulnerability scans block their Go standard library CVEs. A future
# dependency that needs an optional dependency at image runtime is not covered
# by the route-schema precompilation below: it must declare the package as a
# regular dependency or revisit this flag.
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=false \
    --mount=type=secret,id=build-ca,required=false \
    set -eu; \
    if [ -f /run/secrets/build-ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build-ca; fi; \
    COREPACK_ENABLE_NETWORK=0 \
    corepack pnpm install --frozen-lockfile --prod --no-optional --ignore-scripts

# Fail the build rather than ship the optional tree the flag above keeps out:
# drizzle-kit with its helpers, and esbuild with the @esbuild platform
# packages. Generic utilities that other packages can legitimately depend on
# stay out of this list on purpose.
RUN set -eu; \
    leaked="$(find node_modules/.pnpm -mindepth 1 -maxdepth 1 \
      \( -name 'drizzle-kit@*' -o -name 'tsx@*' -o -name '@drizzle-team+*' \
      -o -name 'esbuild@*' -o -name '@esbuild+*' -o -name '@esbuild-kit+*' \) -print)"; \
    if [ -n "$leaked" ]; then \
      echo "unexpected optional dependencies in the production image:" >&2; \
      printf '%s\n' "$leaked" >&2; \
      exit 1; \
    fi

# --no-optional also unlinks better-auth's and drizzle-orm's optional peers
# (drizzle-orm, pg), which the drizzle adapter and the node-postgres driver
# import. Those specifiers still resolve only through pnpm's hidden hoisted
# store, so prove the deep imports load in the installed production tree,
# where no other build step touches them.
RUN cd /app/apps/controller \
    && node --input-type=module -e 'await import("better-auth/adapters/drizzle")' \
    && cd /app/packages/occ \
    && node --input-type=module -e 'await import("drizzle-orm/node-postgres")'

# The stamp needs only Node, so it starts from the runtime base image the runtime stage already
# uses. On the dependencies stage, every build that changed runtime source had to unpack the
# full build base and its dependencies just to rewrite one HTML file.
FROM ${RUNTIME_BASE} AS console-build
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
COPY --chown=node:node deploy/runtime/openclaw-config-schema.json deploy/runtime/openclaw-config-schema.json
RUN mkdir -p /app/.development/configurations \
    && chown -R node:node /app/.development
# The route validators and serializers, precompiled with this image's Node and dependencies
# so the server loads them instead of compiling every schema at start
# (apps/controller/src/http/route-compilers.ts).
RUN node apps/controller/src/precompile-route-schemas.ts

USER node
ENTRYPOINT ["node"]
CMD ["apps/controller/src/server.mjs"]

FROM ${RUNTIME_BASE} AS runtime
RUN node -e 'const [major, minor, patch] = process.versions.node.split(".").map(Number); if (major !== 24 || minor < 22 || (minor === 22 && patch < 1)) throw new Error(`Select a Node.js 24.22.1+ base image in the 24 series; found ${process.version}.`);'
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
COPY --chown=node:node scripts/scim-source.mjs scripts/scim-source.mjs
COPY --chown=node:node deploy/presets deploy/presets
COPY --chown=node:node deploy/runtime/openclaw-config-schema.json deploy/runtime/openclaw-config-schema.json
COPY --chown=node:node scripts/production-healthcheck.ts scripts/production-healthcheck.ts
# As in the development stage: precompiled route validators and serializers for this image.
RUN node apps/controller/src/precompile-route-schemas.ts

USER node
ENTRYPOINT ["node"]
CMD ["apps/controller/src/server.mjs"]
