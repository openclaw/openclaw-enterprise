ARG OPENCLAW_COMMIT
ARG OPENCLAW_SOURCE_SHA256
ARG OPENCLAW_BUILD_TIMESTAMP
ARG NODE_BASE_IMAGE=docker.io/library/node:24.22.1-bookworm@sha256:6449e19d8184d84062525b6a7524def03146c2cb04a7f08b076680d0e8e4240a
ARG NODE_RUNTIME_BASE_IMAGE=docker.io/library/node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205
# The OpenClaw plugins the runtime builds and ships; scripts/build-runtime-assets.ts selects and
# records the same list (OPENCLAW_PLUGINS).
ARG OPENCLAW_PLUGINS=codex,slack,msteams,diagnostics-otel
# Each base is an earlier stage or an image that meets the requirements in
# docs/guides/deploy/image-bases.md. Only the Debian stages and curl-packages run Debian package tools.
# Build a new stage on node-build-base, node-runtime-base or ${RUNTIME_BASE}.
ARG BUILD_BASE=debian-build-base
ARG SLIM_BUILD_BASE=debian-slim-base
ARG RUNTIME_BASE=debian-runtime-base

# Refresh installed Debian packages; the pinned upstream images can predate
# security updates. Keep the full toolchain out of the final runtime.
FROM ${NODE_BASE_IMAGE} AS debian-build-base
RUN apt-get update --error-on=any && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*

FROM ${BUILD_BASE} AS node-build-base
RUN node -e 'const [major, minor, patch] = process.versions.node.split(".").map(Number); if (major !== 24 || minor < 22 || (minor === 22 && patch < 1)) throw new Error(`Select a Node.js 24.22.1+ base image in the 24 series; found ${process.version}.`);'

FROM debian-build-base AS curl-packages
COPY deploy/runtime/curl /tmp/curl
RUN --mount=type=secret,id=build-ca,required=false \
    set -eu; \
    if [ -f /run/secrets/build-ca ]; then export CURL_CA_BUNDLE=/run/secrets/build-ca; fi; \
    sh /tmp/curl/build.sh
RUN --network=none sh /tmp/curl/verify.sh

FROM node-build-base AS native-tool-archives
WORKDIR /build
COPY scripts/ci/download-pinned.sh scripts/ci/download-pinned.sh
COPY scripts/lib/runtime-download-clients.ts scripts/lib/runtime-download-clients.ts
COPY deploy/runtime/additional-download-clients.json deploy/runtime/additional-download-clients.json
COPY deploy/runtime/native-tools/fetch.ts deploy/runtime/native-tools/fetch.ts
RUN --mount=type=secret,id=build-ca,required=false \
    set -eu; \
    if [ -f /run/secrets/build-ca ]; then export CURL_CA_BUNDLE=/run/secrets/build-ca; fi; \
    node deploy/runtime/native-tools/fetch.ts

FROM node-build-base AS native-tools
RUN --network=none \
    --mount=type=bind,from=native-tool-archives,source=/archives,target=/archives \
    --mount=type=bind,source=deploy/runtime/native-tools/install.sh,target=/tmp/install-native-tools.sh \
    sh /tmp/install-native-tools.sh

FROM ${NODE_RUNTIME_BASE_IMAGE} AS debian-slim-base
RUN apt-get update --error-on=any && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*

# The runtime's operating system packages. The selected native tools decide whether
# a compiler is among them; the runtime stage copies the tools themselves.
FROM debian-slim-base AS debian-runtime-base
RUN --mount=type=bind,from=curl-packages,source=/out,target=/tmp/curl-packages \
    --mount=type=bind,from=native-tools,source=/out,target=/tmp/native-tools \
    if [ -x /tmp/native-tools/opt/devtools/bin/cargo ]; then set -- gcc libc6-dev; else set --; fi \
    && apt-get update --error-on=any \
    && candidate="$(apt-cache policy curl | sed -n 's/^  Candidate: //p')" \
    && expected="$(cat /tmp/curl-packages/debian-version)" \
    && { [ "$candidate" = "$expected" ] || { echo "Refresh the curl backport: Debian candidate is $candidate, source is $expected" >&2; exit 1; }; } \
    && apt-get install -y --no-install-recommends tini git ca-certificates openssh-client libstdc++6 libgomp1 python3 procps "$@" /tmp/curl-packages/*.deb \
    && mkdir -p /usr/share/doc/curl/oce \
    && cp /tmp/curl-packages/*.sha256 /usr/share/doc/curl/oce/ \
    && rm -rf /var/lib/apt/lists/*

FROM ${SLIM_BUILD_BASE} AS node-runtime-base
RUN node -e 'const [major, minor, patch] = process.versions.node.split(".").map(Number); if (major !== 24 || minor < 22 || (minor === 22 && patch < 1)) throw new Error(`Select a Node.js 24.22.1+ base image in the 24 series; found ${process.version}.`);'

# The credential builds need only Node and pnpm. The default slim base is
# already in the final image, so a CI build whose controller sources changed
# does not also fetch the full build base from the layer cache.
FROM node-runtime-base AS repository-credentials-deps
WORKDIR /build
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
    corepack pnpm install --frozen-lockfile --ignore-scripts --store-dir=/tmp/pnpm-store \
    && rm -rf /tmp/pnpm-store

# The runtime's credential client compiles from its own sources only: the
# client directory and client-contracts.ts, the only modules the client
# closure in scripts/build-repository-credentials.ts accepts. Other controller
# and package changes then keep this stage cached. tsconfig.client.json keeps
# the controller's compiler options and turns off only project build outputs
# (declarations, build info) and the type check; Static Checks and the service
# build below check types. The emitted files match the full build's
# (tests/integration/repository-credentials-package.test.ts).
FROM repository-credentials-deps AS repository-client-build
COPY tsconfig.base.json ./
COPY apps/controller/tsconfig.json apps/controller/tsconfig.json
COPY deploy/runtime/repository-credentials/tsconfig.client.json deploy/runtime/repository-credentials/tsconfig.client.json
COPY apps/controller/src/drivers/repo/access/client-contracts.ts apps/controller/src/drivers/repo/access/client-contracts.ts
COPY apps/controller/src/drivers/repo/github/access/client apps/controller/src/drivers/repo/github/access/client
COPY scripts/build-repository-credentials.ts scripts/build-repository-credentials.ts
COPY deploy/runtime/repository-credentials/.dockerignore deploy/runtime/repository-credentials/.dockerignore
COPY deploy/runtime/repository-credentials/hooks.json deploy/runtime/repository-credentials/hooks.json
RUN node_modules/.bin/tsc -p deploy/runtime/repository-credentials/tsconfig.client.json --pretty false \
    && node scripts/build-repository-credentials.ts --client-only
# Assemble the runtime's credential client as one tree with fixed modes and
# timestamps. The runtime copies it onto / as its last layer, so a client change
# rebuilds only that layer and every builder writes the same bytes. With a fixed
# SOURCE_DATE_EPOCH (CI image lanes) the runtime image ID then matches too.
COPY deploy/runtime/bin .build/runtime-client/opt/oce/repository-credentials/bin
RUN set -eu; \
    client=.build/runtime-client/opt/oce/repository-credentials; \
    cp .build/repository-credentials/client/package.json "$client/package.json"; \
    cp -R .build/repository-credentials/client/dist "$client/dist"; \
    chmod 0755 .build/runtime-client/opt .build/runtime-client/opt/oce; \
    chmod -R a+rX "$client"; \
    chmod 0555 "$client/bin/oce-github"; \
    test -f "$client/dist/drivers/repo/github/access/client/draft-pr.js"; \
    test -f "$client/dist/drivers/repo/github/access/client/native-git.js"; \
    test -x "$client/dist/drivers/repo/github/access/client/hooks/pre-push"; \
    find .build/runtime-client -exec touch -h -d @0 {} +

# Build the service from the full, type-checked workspace of the same checkout.
# Keep the service closure separate from the Agent runtime and its unprivileged
# client.
FROM repository-credentials-deps AS repository-credentials-build
COPY tsconfig.base.json tsconfig.json ./
COPY packages packages
COPY apps/controller apps/controller
COPY scripts/build-repository-credentials.ts scripts/build-repository-credentials.ts
COPY deploy/runtime/repository-credentials/.dockerignore deploy/runtime/repository-credentials/.dockerignore
COPY deploy/runtime/repository-credentials/hooks.json deploy/runtime/repository-credentials/hooks.json
RUN corepack pnpm credentials:build

FROM node-build-base AS repository-credentials-service
WORKDIR /app
COPY --from=repository-credentials-build /build/.build/repository-credentials/service/package.json ./package.json
COPY --from=repository-credentials-build /build/.build/repository-credentials/service/dist ./dist
RUN chmod -R a=rX /app
USER node
ENTRYPOINT ["node", "/app/dist/repository-credentials.js"]

# Dedicated Pi packages (deploy/runtime/pi-harness): Pi, pi-acp, the acpx plugin that only
# Dedicated Pi Gateways load, and the relay. Their own lockfile pins them; the install runs
# no lifecycle scripts and skips the native binaries listed in its pnpm-workspace.yaml.
FROM node-runtime-base AS pi-harness
WORKDIR /opt/oce/pi-harness
COPY deploy/runtime/pi-harness/package.json deploy/runtime/pi-harness/pnpm-lock.yaml deploy/runtime/pi-harness/pnpm-workspace.yaml ./
RUN --mount=type=secret,id=corepack-env,required=false \
    --mount=type=secret,id=npmrc,target=/root/.npmrc,required=false \
    --mount=type=secret,id=build-ca,required=false \
    set -eu; \
    if [ -f /run/secrets/build-ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build-ca; fi; \
    COREPACK_ENV_FILE=/run/secrets/corepack-env corepack pnpm install \
      --frozen-lockfile --prod --ignore-scripts --store-dir=/tmp/pnpm-store \
    && rm -rf /tmp/pnpm-store
COPY deploy/runtime/pi-harness/relay.mjs ./relay.mjs

FROM node-build-base AS openclaw-source
ARG OPENCLAW_PLUGINS

# Keep the source identity separate from its unreleased package version.
ARG OPENCLAW_COMMIT
ARG OPENCLAW_SOURCE_SHA256
ARG OPENCLAW_BUILD_TIMESTAMP
ENV GIT_COMMIT=${OPENCLAW_COMMIT}
ENV OPENCLAW_BUILD_TIMESTAMP=${OPENCLAW_BUILD_TIMESTAMP}
ENV OPENCLAW_PREFER_PNPM=1
WORKDIR /source
COPY deploy/runtime/openclaw-source.json /tmp/openclaw-source.json
COPY scripts/lib/openclaw-source.ts /tmp/lib/openclaw-source.ts
COPY scripts/ci/download-pinned.sh /tmp/download-pinned.sh
RUN --mount=type=secret,id=build-ca,required=false \
    set -eu; \
    node /tmp/lib/openclaw-source.ts verify /tmp/openclaw-source.json; \
    if [ -f /run/secrets/build-ca ]; then export CURL_CA_BUNDLE=/run/secrets/build-ca; fi; \
    bash /tmp/download-pinned.sh \
      "https://codeload.github.com/openclaw/openclaw/tar.gz/${GIT_COMMIT}" \
      /tmp/openclaw-source.tar.gz "$OPENCLAW_SOURCE_SHA256"; \
    tar -xzf /tmp/openclaw-source.tar.gz --strip-components=1; \
    rm /tmp/openclaw-source.tar.gz
# Record every patch applied here in appliedPatches in scripts/build-runtime-assets.ts,
# which writes provenance; runtime-assets.test.ts compares the two.
# TODO: Remove this bridge patch when OpenClaw supports networkProxy.readOnlyPaths.
COPY deploy/runtime/openclaw-codex-read-only-paths.patch /tmp/openclaw-codex-read-only-paths.patch
RUN echo 'c2e477ff0acacad2bacac966516d4b36d784caf4624df85a316465ff489bc30f  /tmp/openclaw-codex-read-only-paths.patch' | sha256sum --check --strict \
    && git apply /tmp/openclaw-codex-read-only-paths.patch
# TODO: Remove this bridge patch when OpenClaw selects the native full-access profile.
COPY deploy/runtime/openclaw-codex-full-access-profile.patch /tmp/openclaw-codex-full-access-profile.patch
RUN echo 'ef0f4c95a58df3ad3c028ca803b067a017f61f993f79a0e00837a471fdc26fe2  /tmp/openclaw-codex-full-access-profile.patch' | sha256sum --check --strict \
    && git apply /tmp/openclaw-codex-full-access-profile.patch
# Keep the reviewed Codex 0.164.0 (seccomp profile and artifact rules) until OCE moves to the
# Codex the pinned OpenClaw bundles. Remove this pin with that upgrade.
COPY deploy/runtime/stock-codex-0.164.0-dependency-pin.patch /tmp/stock-codex-0.164.0-dependency-pin.patch
RUN echo 'd841a2acb2501b17eaeb3241dc05f89c7dd74c518bb6370f9fa0ea14df0baa9a  /tmp/stock-codex-0.164.0-dependency-pin.patch' | sha256sum --check --strict \
    && git apply /tmp/stock-codex-0.164.0-dependency-pin.patch
COPY scripts/build-runtime-assets.ts /tmp/build-runtime-assets.ts
RUN node /tmp/build-runtime-assets.ts inputs /source /inputs \
    && rm /tmp/build-runtime-assets.ts /tmp/lib/openclaw-source.ts

# @matrix-org/matrix-sdk-crypto-nodejs downloads its native library from GitHub during
# install, with no retry or checksum. Fetch the pinned library with the retrying,
# checksum-verifying helper; both installs below get it from a loopback server.
FROM node-build-base AS matrix-sdk-crypto
COPY scripts/ci/download-pinned.sh /tmp/download-pinned.sh
RUN --mount=type=secret,id=build-ca,required=false \
    set -eu; \
    if [ -f /run/secrets/build-ca ]; then export CURL_CA_BUNDLE=/run/secrets/build-ca; fi; \
    case "$(node -p 'process.arch')" in \
      x64) library=matrix-sdk-crypto.linux-x64-gnu.node; sha256=aeb21029ac6bb29cd06493f67b19a5a75b3d0371a1ab452fe59f78249350f0f7 ;; \
      arm64) library=matrix-sdk-crypto.linux-arm64-gnu.node; sha256=c43c347f39786ee9f2d11b5ae3088d182c1a81636f2b68dc2297fe6716be2891 ;; \
      *) echo "Unsupported architecture for matrix-sdk-crypto: $(node -p 'process.arch')" >&2; exit 1 ;; \
    esac; \
    mkdir -p /out/v0.6.6; \
    bash /tmp/download-pinned.sh \
      "https://github.com/matrix-org/matrix-rust-sdk-crypto-nodejs/releases/download/v0.6.6/${library}" \
      "/out/v0.6.6/${library}" "$sha256"

FROM node-build-base AS openclaw-dependency-inputs
ARG OPENCLAW_COMMIT
ARG OPENCLAW_BUILD_TIMESTAMP
ENV GIT_COMMIT=${OPENCLAW_COMMIT}
ENV OPENCLAW_BUILD_TIMESTAMP=${OPENCLAW_BUILD_TIMESTAMP}
ENV OPENCLAW_PREFER_PNPM=1
WORKDIR /source
COPY --from=openclaw-source /inputs/ ./
RUN --mount=type=secret,id=corepack-env,required=false \
    --mount=type=secret,id=build-ca,required=false \
    --mount=type=bind,source=deploy/runtime/install-attempts.sh,target=/tmp/install-attempts.sh \
    set -eu; \
    if [ -f /run/secrets/build-ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build-ca; fi; \
    corepack enable; \
    COREPACK_ENV_FILE=/run/secrets/corepack-env sh /tmp/install-attempts.sh corepack pnpm --version

FROM openclaw-dependency-inputs AS openclaw-patched-source
# Keep package-store downloads out of retained layers; installed files remain.
# install-attempts.sh bounds each attempt, so one slow download cannot hold the
# build (pnpm's own timeout ignores a download that still trickles).
RUN --mount=type=secret,id=build-ca,required=false \
    --mount=type=secret,id=npmrc,target=/root/.npmrc,required=false \
    --mount=type=bind,from=matrix-sdk-crypto,source=/out,target=/tmp/matrix-sdk-crypto \
    --mount=type=bind,source=deploy/runtime/with-pinned-matrix-sdk-crypto.mts,target=/tmp/with-pinned-matrix-sdk-crypto.mts \
    --mount=type=bind,source=deploy/runtime/install-attempts.sh,target=/tmp/install-attempts.sh \
    set -eu; \
    if [ -f /run/secrets/build-ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build-ca; fi; \
    COREPACK_ENABLE_NETWORK=0 sh /tmp/install-attempts.sh node /tmp/with-pinned-matrix-sdk-crypto.mts /tmp/matrix-sdk-crypto \
    pnpm install --frozen-lockfile --store-dir=/tmp/pnpm-store \
      --config.supportedArchitectures.os=linux \
      --config.supportedArchitectures.cpu="$(node -p 'process.arch')" \
      --config.supportedArchitectures.libc=glibc; \
    rm -rf /tmp/pnpm-store
COPY --from=openclaw-source /source/ ./

# TODO: Remove this bridge after selecting native setup renewal with bounded saved-device fallback.
COPY deploy/runtime/openclaw-node-setup-renewal.patch /tmp/openclaw-node-setup-renewal.patch
RUN echo 'd333da824bf07ff32653d09f10c8ce41e3d66b5239740b16b359076040ac017f  /tmp/openclaw-node-setup-renewal.patch' | sha256sum --check --strict \
    && git apply /tmp/openclaw-node-setup-renewal.patch

# Remove after the pinned core includes upstream #196972 and its final-write handoff prerequisite.
COPY deploy/runtime/openclaw-planned-completion.patch /tmp/openclaw-planned-completion.patch
RUN echo 'ca51b94d2c259cb78492c6f379675a564a6efd7f9dd6a19b52c1d482a95247d2  /tmp/openclaw-planned-completion.patch' | sha256sum --check --strict \
    && git apply /tmp/openclaw-planned-completion.patch

# Link a single chat-completions input to its server-assigned completion ID.
COPY deploy/runtime/openclaw-http-chat-input.patch /tmp/openclaw-http-chat-input.patch
RUN echo 'd281f5796e06e19393b8f5b81ded203a23b2db7c504760f09c480b2ce02add29  /tmp/openclaw-http-chat-input.patch' | sha256sum --check --strict \
    && git apply /tmp/openclaw-http-chat-input.patch

# Broad source verification is an explicit target, separate from image assembly.
# Native container CI requires this target before exporting and smoking the image.
FROM openclaw-patched-source AS openclaw-bridge-tests
# Verify carried patches and independent browser/profile and node identity contracts.
# One main runner invocation for the Node test files: the runner compiles the whole
# source tree for its workers first (about a minute), and a second invocation on
# a fresh .artifacts directory would compile it again. Keep generated files on
# disk: tmpfs charges the compiled tree to RAM alongside the compiler and tests.
# Create and remove the directory in each RUN so cache renames stay in the writable
# layer and no generated files enter the image.
# The Gateway-only regression does not need worker deployment artifacts.
RUN --network=none rm -rf .artifacts && mkdir .artifacts && \
    OPENCLAW_VITEST_RUNTIME=node OPENCLAW_VITEST_MAX_WORKERS=1 pnpm_config_verify_deps_before_run=false \
    node --import ./scripts/tsx.mjs scripts/test-projects.mts src/gateway/server.required-placement-scopes.test.ts \
    packages/gateway-protocol/src/gateway-suspend.test.ts src/infra/gateway-suspend-coordinator.test.ts \
    src/gateway/server-methods/suspend.integration.test.ts src/cli/gateway-cli/host-lifecycle.test.ts \
    src/cli/update-cli/update-command-service-drain.native.test.ts \
    src/gateway/server-methods.suspension-admission.test.ts \
    src/gateway/server.auth.delegation.test.ts src/gateway/trusted-proxy-delegation.test.ts \
    src/state/user-profile-delegation.test.ts \
    src/infra/gateway-lock-recovery.test.ts \
    extensions/codex/src/app-server/thread-policy.test.ts extensions/codex/src/app-server/thread-lifecycle.adoption.test.ts \
    extensions/codex/src/app-server/config.test.ts extensions/codex/src/app-server/config-network-proxy.test.ts \
    src/node-host/runner.test.ts \
    src/node-host/openclaw-id-transport.test.ts \
    src/node-host/openclaw-id-enrollment.test.ts src/node-host/openclaw-id-target.test.ts \
    src/node-host/openclaw-id-connection.test.ts \
    src/node-host/gateway-candidate-connection.test.ts \
    src/node-host/runner-lifecycle-lock.test.ts \
    src/cli/node-cli/register.test.ts \
    src/cli/node-cli/gateway-options.test.ts \
    src/cli/connect-cli.test.ts \
    src/cli/connect-cli.reconnect.test.ts \
    packages/gateway-client/src/client.device-auth.test.ts \
    packages/gateway-client/src/client.node-invocation.test.ts \
    src/gateway/node-registry-pairing.test.ts \
    src/gateway/server.node-bootstrap-reconnect.test.ts \
    packages/gateway-client/src/reconnect-policy.test.ts \
    src/node-host/runtime.test.ts src/node-host/runtime.worker-hosting.test.ts \
    src/node-host/gateway-cloudflare-access.test.ts \
    packages/gateway-protocol/src/frame-guards.test.ts \
    src/node-host/runtime.commands.test.ts \
    src/node-host/config.test.ts \
    packages/gateway-client/src/protocol-client.handshake.test.ts \
    packages/gateway-client/src/protocol-client.handshake-queue.test.ts \
    src/node-host/runner.shutdown.test.ts \
    src/node-host/connection.test.ts \
    src/node-host/plugin-node-host.test.ts \
    src/node-host/worker-runtime.test.ts \
    src/node-host/runtime.worker-supervisor.test.ts \
    src/node-host/startup-state-readiness.test.ts \
    src/gateway/desktop/computer-authority.runtime.test.ts \
    src/node-host/runner.auto-update.test.ts \
    src/node-host/codex-node-plugin.integration.test.ts \
    test/node-host-launcher.test.ts \
    src/daemon/program-args.test.ts \
    packages/gateway-protocol/src/schema/worker-admission.test.ts \
    src/worker/native-inference-stream.test.ts src/worker/worker-connection.test.ts \
    src/gateway/worker-environments/worker-turn-rpc.test.ts \
    src/gateway/server/ws-connection/message-handler.worker.test.ts \
    src/infra/approval-decision-events.test.ts \
    src/gateway/server-methods/exec-approval.agent-runtime.test.ts \
    src/gateway/node-invoke-plugin-policy.test.ts src/gateway/agent-runtime-identity-token.test.ts \
    src/agents/tools/gateway.hosted-routing.test.ts \
    src/agents/agent-tools.before-tool-call.params.test.ts \
    src/gateway/worker-environments/live-events.test.ts \
    src/gateway/worker-environments/worker-exec-approval.test.ts \
    src/plugins/contracts/agent-event-payload.contract.test.ts \
    src/worker/worker-rpc-clients.test.ts src/worker/embedded-agent-live.runtime.test.ts \
    && OPENCLAW_VITEST_RUNTIME=node OPENCLAW_VITEST_MAX_WORKERS=1 pnpm_config_verify_deps_before_run=false \
    node --import ./scripts/tsx.mjs scripts/test-projects.mts src/cli/gateway-cli/run-loop.test.ts \
    -t "keeps the fenced process alive until the supervisor sends SIGTERM" \
    && OPENCLAW_BUILD_WORKER_DEPLOY_BUNDLE=0 OPENCLAW_RUN_NODE_SKIP_DTS_BUILD=1 \
    OPENCLAW_VITEST_RUNTIME=node OPENCLAW_VITEST_MAX_WORKERS=1 pnpm_config_verify_deps_before_run=false \
    node --import ./scripts/tsx.mjs scripts/test-projects.mts src/gateway/server.chat-recovered-output.test.ts \
    && rm -rf .artifacts
# Type-check production and the native/UI test graphs touched by the bridges.
# The upstream runner generates database types and compiler cache under .artifacts.
RUN --network=none rm -rf .artifacts && mkdir .artifacts && \
    node scripts/run-tsgo-core-test-shards.mjs --ci-graphs-json '["core","core-test-packages","core-test-config-cli","core-test-gateway-other","core-test-gateway-root","core-test-gateway-server","core-test-infra","core-test-services","core-test-commands-doctor","test-root-other","core-test-plugins-platform","core-test-ui-chat","core-test-ui-app","core-test-agents-root","core-test-agents-tools","core-test-gateway-methods","core-test-other"]' \
    && rm -rf .artifacts
# Check the changed Codex extension with upstream strict compiler settings.
RUN --network=none rm -rf .artifacts && mkdir .artifacts && \
    node -e 'const fs=require("node:fs");fs.writeFileSync(".artifacts/tsconfig.changed-extensions-production.json",JSON.stringify({"extends": "../tsconfig.extensions.json", "include": ["../src/**/*.d.ts", "../ui/src/**/*.d.ts", "../extensions/codex/**/*"], "compilerOptions": {"rootDir": ".."}}));fs.writeFileSync(".artifacts/tsconfig.changed-extensions-test.json",JSON.stringify({"extends": "../test/tsconfig/tsconfig.extensions.test.json", "include": ["../test/types/vitest-codex-attempt-runtime.d.ts", "../src/**/*.d.ts", "../ui/**/*.d.ts", "../extensions/**/*.d.ts", "../extensions/codex/**/*.test.ts", "../packages/**/*.d.ts"]}));' && \
    node scripts/run-tsgo.mjs -p .artifacts/tsconfig.changed-extensions-production.json --incremental --tsBuildInfoFile .artifacts/changed-extensions-production.tsbuildinfo && \
    node scripts/run-tsgo.mjs -p .artifacts/tsconfig.changed-extensions-test.json --incremental --tsBuildInfoFile .artifacts/changed-extensions-test.tsbuildinfo \
    && rm -rf .artifacts
# Select only the Node projects that own these files: the browser project starts a
# Vite server on localhost, which Buildah's network-less RUN cannot resolve.
RUN --network=none cd ui && node ../scripts/run-node-package-bin.mts vitest run --config vitest.config.ts \
    --project unit --project unit-node \
    src/api/gateway-reachability.node.test.ts \
    src/app/gateway-page-activation.test.ts

FROM openclaw-patched-source AS openclaw-build
ARG OPENCLAW_PLUGINS
# Follow the pinned upstream Docker assembly; plugin-local dependencies remain
# separate when a plugin and core require different versions.
RUN export OPENCLAW_INTERNAL_DOCKER_BUILD_PLUGIN_IDS="$OPENCLAW_PLUGINS" pnpm_config_verify_deps_before_run=false; \
    OPENCLAW_RUN_NODE_SKIP_DTS_BUILD=1 pnpm build:docker \
    && pnpm ui:build

FROM openclaw-dependency-inputs AS openclaw-production-deps
# Build asset hooks need all plugin dependencies; the shipped runtime keeps only
# the selected plugins and the upstream required bundled dependencies.
RUN --mount=type=secret,id=build-ca,required=false \
    --mount=type=secret,id=npmrc,target=/root/.npmrc,required=false \
    --mount=type=bind,from=matrix-sdk-crypto,source=/out,target=/tmp/matrix-sdk-crypto \
    --mount=type=bind,source=deploy/runtime/with-pinned-matrix-sdk-crypto.mts,target=/tmp/with-pinned-matrix-sdk-crypto.mts \
    --mount=type=bind,source=deploy/runtime/install-attempts.sh,target=/tmp/install-attempts.sh \
    set -eu; \
    if [ -f /run/secrets/build-ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build-ca; fi; \
    set -- --filter . --filter ./ui --filter './packages/*'; \
    while IFS= read -r plugin; do \
      set -- "$@" --filter "./extensions/$plugin"; \
    done < openclaw-workspace-plugin-dirs; \
    COREPACK_ENABLE_NETWORK=0 sh /tmp/install-attempts.sh node /tmp/with-pinned-matrix-sdk-crypto.mts /tmp/matrix-sdk-crypto \
    pnpm install --frozen-lockfile --prod "$@" --store-dir=/tmp/pnpm-store \
      --config.supportedArchitectures.os=linux \
      --config.supportedArchitectures.cpu="$(node -p 'process.arch')" \
      --config.supportedArchitectures.libc=glibc; \
    node scripts/docker/verify-fs-safe-native.mjs --package-root /source --mode require; \
    rm -rf /tmp/pnpm-store

FROM openclaw-build AS openclaw-build-output
RUN rm -rf node_modules ui/node_modules \
    && find packages extensions -name node_modules -prune -exec rm -rf {} +

FROM openclaw-production-deps AS openclaw-runtime-assets
ARG OPENCLAW_PLUGINS
COPY --from=openclaw-build-output /source/ ./
# The materialized AI package sits one level deeper. Keep its pnpm targets
# relative to the final destination so Node resolves the same dependencies.
RUN node scripts/postinstall-bundled-plugins.mjs \
    && OPENCLAW_EXTENSIONS="$OPENCLAW_PLUGINS" node scripts/prune-docker-plugin-dist.mjs \
    && find dist -type f \( -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.map' \) -delete \
    && if [ -L node_modules/@openclaw/ai ]; then \
      target="$(realpath -e node_modules/@openclaw/ai)" || exit 1; \
      temporary="$(mktemp -d)" || exit 1; \
      cp -a "$target" "$temporary/ai" || exit 1; \
      if [ -e "$target/node_modules" ] || [ -L "$target/node_modules" ]; then \
        store="$(realpath -e node_modules/.pnpm)" || exit 1; \
        find "$target/node_modules" -type l -exec sh -ec ' \
          source=$1; copied=$2; destination=$3; store=$4; shift 4; \
          for link do \
            dependency="$(realpath -e "$link")"; \
            case "$dependency" in \
              "$store"/*) ;; \
              *) printf "AI dependency link leaves the runtime package store: %s\n" "$link" >&2; exit 1 ;; \
            esac; \
            entry="${link#"$source"/}"; \
            relative="$(realpath -ms --relative-to="$destination/$(dirname "$entry")" "$dependency")"; \
            ln -sfn "$relative" "$copied/$entry"; \
          done' sh "$target" "$temporary/ai" "$(pwd -P)/node_modules/@openclaw/ai" "$store" {} + || exit 1; \
      fi; \
      rm node_modules/@openclaw/ai \
        && mv "$temporary/ai" node_modules/@openclaw/ai \
        && rmdir "$temporary"; \
    fi \
    && rm -rf node_modules/openclaw node_modules/.bin/openclaw node_modules/.pnpm/openclaw@*/node_modules/openclaw \
    # The sealed recovery entries inline fs-safe's relative helper lookup.
    && cp node_modules/@openclaw/fs-safe/dist/windows-security-helper.exe dist/windows-security-helper.exe \
    && node scripts/check-package-dist-imports.mjs /source \
    && node scripts/docker/verify-fs-safe-native.mjs --package-root /source --mode require
# Bundled plugin chunks also live directly under dist and resolve dependencies
# from the package root. Link missing names there without replacing core versions.
RUN node --input-type=module -e '\
    import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs"; \
    import { dirname, relative, resolve } from "node:path"; \
    for (const plugin of process.env.OPENCLAW_PLUGINS.split(",")) { \
      const root = resolve("dist/extensions", plugin); \
      const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")); \
      for (const name of Object.keys(manifest.dependencies ?? {})) { \
        const destination = resolve("node_modules", name); \
        if (existsSync(destination)) continue; \
        const source = realpathSync(resolve(root, "node_modules", name)); \
        mkdirSync(dirname(destination), { recursive: true }); \
        symlinkSync(relative(dirname(destination), source), destination); \
      } \
    } \
    '
COPY scripts/build-runtime-assets.ts /tmp/build-runtime-assets.ts
COPY scripts/lib/openclaw-source.ts /tmp/lib/openclaw-source.ts
COPY --from=openclaw-source /tmp/openclaw-source.json /tmp/openclaw-source.json
RUN --mount=type=bind,from=openclaw-source,source=/source/scripts,target=/verification/scripts \
    --mount=type=bind,from=openclaw-build,source=/source/node_modules,target=/verification/node_modules \
    node scripts/docker/copy-bootstrap-scripts.mjs /tmp/openclaw-runtime-bootstrap \
    && rm -rf scripts \
    && mv /tmp/openclaw-runtime-bootstrap/scripts scripts \
    && node /tmp/build-runtime-assets.ts package /source /out /tmp/openclaw-source.json \
    && node /verification/scripts/check-package-dist-imports.mjs /source \
    && rm /tmp/build-runtime-assets.ts /tmp/lib/openclaw-source.ts /tmp/openclaw-source.json

FROM ${RUNTIME_BASE} AS runtime

ARG TARGETARCH
ARG OPENCLAW_PLUGINS
ENV OPENAI_CODEX_VERSION=0.164.0

ENV NODE_ENV=production
# Keep local npm commands from issuing unrelated background update requests.
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
ENV PATH=/app/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

WORKDIR /app

RUN node -e 'const [major, minor, patch] = process.versions.node.split(".").map(Number); if (major !== 24 || minor < 22 || (minor === 22 && patch < 1)) throw new Error(`Select a Node.js 24.22.1+ base image in the 24 series; found ${process.version}.`);'

COPY --from=native-tools /out/ /
# Cargo links with the C compiler of the runtime base.
RUN if [ -x /opt/devtools/bin/cargo ] && ! command -v cc > /dev/null; then echo 'Select a runtime base with a C compiler for Cargo' >&2; exit 1; fi
# Version checks use throwaway state directories: gh writes a random device ID
# and Codex a randomly named arg0 directory, which would otherwise ship.
# Retry partial transfers too. -O lets curl reset partial files before retrying;
# the pinned checksums below must pass before extraction or execution.
RUN --mount=type=secret,id=build-ca,required=false \
    set -eu; \
    if [ -f /run/secrets/build-ca ]; then export CURL_CA_BUNDLE=/run/secrets/build-ca; fi; \
    architecture="${TARGETARCH:-amd64}"; \
    case "$architecture" in amd64|arm64) ;; *) exit 1 ;; esac; \
    cd /tmp; \
    curl --fail --location --no-progress-meter --retry 6 --retry-all-errors -O "https://github.com/cli/cli/releases/download/v2.106.1/gh_2.106.1_linux_${architecture}.tar.gz"; \
    curl --fail --location --no-progress-meter --retry 6 --retry-all-errors -O "https://github.com/cli/cli/releases/download/v2.106.1/gh_2.106.1_checksums.txt"; \
    echo 'ab339c5bf27a31b17ea7f705aaaa649e96bdc5a490ae169ccf0fc66b13fe5484  gh_2.106.1_checksums.txt' | sha256sum --check --strict; \
    grep " gh_2.106.1_linux_${architecture}.tar.gz$" gh_2.106.1_checksums.txt | sha256sum --check --strict; \
    tar -xzf "gh_2.106.1_linux_${architecture}.tar.gz"; \
    install -m 0755 "gh_2.106.1_linux_${architecture}/bin/gh" /usr/local/bin/gh; \
    rm -rf /tmp/gh_2.106.1*; \
    /usr/bin/git --version; \
    gh_state="$(mktemp -d)"; \
    XDG_STATE_HOME="$gh_state" /usr/local/bin/gh --version | grep '^gh version 2.106.1 '; \
    rm -rf "$gh_state"

COPY apps/controller/plugins/ /usr/local/lib/oce/plugin-catalog/
COPY deploy/runtime/managed-runtime-audit/ /app/oce-plugins/oce-runtime-audit/
COPY apps/controller/src/drivers/compute/openclaw-mcp-tools.ts /app/oce-plugins/oce-runtime-audit/
COPY packages/audit/src/runtime-reference.ts /app/oce-plugins/oce-runtime-audit/
COPY packages/audit/src/runtime-replay.ts /app/oce-plugins/oce-runtime-audit/
COPY packages/audit/src/runtime-tool-content.ts /app/oce-plugins/oce-runtime-audit/
COPY packages/audit/src/runtime-protected-content.ts /app/oce-plugins/oce-runtime-audit/protected-content.ts
COPY deploy/runtime/managed-mcp-policy/ /usr/local/lib/oce/platform-plugins/oce-managed-mcp-policy/

COPY --from=openclaw-runtime-assets /out/ /opt/oce/runtime/
COPY --chmod=0444 deploy/runtime/openshell-bootstrap.cjs /opt/oce/runtime/openshell-bootstrap.cjs
COPY --chmod=0444 deploy/runtime/openshell-public-git.gitconfig /usr/local/lib/oce/openshell-public-git.gitconfig
COPY --chmod=0444 deploy/runtime/openshell-worker.gitconfig /usr/local/lib/oce/openshell-worker.gitconfig
COPY --chmod=0555 deploy/runtime/openshell-git-credential.cjs /usr/local/lib/oce/openshell-git-credential.cjs
COPY --chmod=0555 deploy/runtime/openshell-direct-credentials.cjs /usr/local/lib/oce/openshell-direct-credentials.cjs
# OpenShell selects the workload UID. Its private child directory stays on the workload filesystem.
# The nonroot Gateway must be able to load the policy even after a restrictive checkout umask.
# The base image gives Yarn files to a numeric UID that OpenShell can select.
RUN install -d -m 1777 -o root -g root /opt/oce/managed \
    && chown -R 0:0 "/opt/yarn-v${YARN_VERSION:?}" \
    && chmod -R a=rX /usr/local/lib/oce/platform-plugins/oce-managed-mcp-policy
COPY --from=openclaw-runtime-assets /source/ /app/node_modules/openclaw/
# Keep the public launcher inside the package so workspace setup can find its templates.
COPY --chmod=0755 deploy/runtime/workspace-gateway.mts /app/node_modules/openclaw/.oce/openclaw.mjs
# Both gateway plugins and the Dedicated Harness resolve the same pinned Codex.
RUN mkdir -p node_modules/.bin \
    && ln -s openclaw/node_modules/ws node_modules/ws \
    && ln -s ../openclaw/openclaw.mjs node_modules/.bin/openclaw \
    && ln -s ../openclaw/node_modules/@openai/codex/bin/codex.js node_modules/.bin/codex

COPY scripts/build-runtime-assets.ts /tmp/build-runtime-assets.ts
COPY scripts/lib/openclaw-source.ts /tmp/lib/openclaw-source.ts

RUN --mount=type=bind,source=scripts/lib/runtime-download-clients.ts,target=/tmp/lib/runtime-download-clients.ts \
    --mount=type=bind,source=deploy/runtime/additional-download-clients.json,target=/tmp/additional-download-clients.json \
    mkdir -p node_modules/openclaw/dist/extensions ./plugin-skills /etc/openclaw /home/node/.codex/generated_images \
  && chown node:node /home/node/.codex /home/node/.codex/generated_images \
  && chmod 700 /home/node/.codex /home/node/.codex/generated_images \
  && cp -R node_modules/openclaw/dist/extensions/slack/skills/. ./plugin-skills/ \
  && ln -s node_modules/openclaw/.oce/openclaw.mjs ./openclaw.mjs \
  && ln -s node_modules/openclaw/dist ./dist \
  && cp -R node_modules/openclaw/skills ./skills \
  && find /app -type d ! -perm -0555 -exec chmod a+rx {} + \
  && find /app -type f ! -perm -0444 -exec chmod a+r {} + \
  && find /app -type f -perm /0111 ! -perm -0111 -exec chmod a+x {} + \
  && chmod -R a=rX /app/oce-plugins/oce-runtime-audit \
  && test -L /app/dist \
  && test -d /app/skills \
  && test ! -L /app/skills \
  && test -d /app/plugin-skills/slack \
  && test -f /app/plugin-skills/block-kit/references/official-block-kit.md \
  && test "$(stat -c '%U:%G:%a' /home/node/.codex)" = "node:node:700" \
  && test "$(stat -c '%U:%G:%a' /home/node/.codex/generated_images)" = "node:node:700" \
  && node /app/openclaw.mjs --version \
  && node -e 'if (typeof require("ws") !== "function") throw new Error("Runtime WebSocket dependency unavailable")' \
  && (cd /app/node_modules/openclaw && node --input-type=module -e \
    'import { isSupported } from "@openclaw/proc-safe/reaper"; if (!isSupported()) throw new Error("Runtime native child reaping unavailable; install the locked proc-safe platform package");') \
  && codex_home="$(mktemp -d)" \
  && test "$(CODEX_HOME="$codex_home" codex --version)" = "codex-cli ${OPENAI_CODEX_VERSION}" \
  && rm -rf "$codex_home" \
  && for plugin in $(echo "$OPENCLAW_PLUGINS" | tr , ' '); do \
    test -f "/app/dist/extensions/$plugin/openclaw.plugin.json" || exit 1; \
  done \
  && node /tmp/build-runtime-assets.ts inventory /app/node_modules/openclaw /opt/oce/runtime /tmp/additional-download-clients.json \
  && rm /tmp/build-runtime-assets.ts /tmp/lib/openclaw-source.ts

COPY --from=pi-harness /opt/oce/pi-harness /opt/oce/pi-harness
RUN chmod -R a=rX /opt/oce/pi-harness \
  && node -e 'const root = "/opt/oce/pi-harness"; const { dependencies } = require(root + "/package.json"); for (const [name, version] of Object.entries(dependencies)) { const installed = require(root + "/node_modules/" + name + "/package.json").version; if (installed !== version) throw new Error(name + " " + installed + " is not the locked " + version); }' \
  && pi_home="$(mktemp -d)" \
  && test "$(HOME="$pi_home" PI_OFFLINE=1 /opt/oce/pi-harness/node_modules/.bin/pi --version)" = "1.10.0" \
  && rm -rf "$pi_home" \
  && test -x /opt/oce/pi-harness/node_modules/.bin/pi-acp \
  && test -f /opt/oce/pi-harness/node_modules/@openclaw/acpx/openclaw.plugin.json

RUN /usr/bin/git config --system --add include.path /run/oce/repository-credentials/gitconfig \
    && install -d -m 0755 /usr/local/lib/oce/skills/github-repository-rest /usr/local/lib/oce/skills/direct-credentials
# Podman can reuse a cached bind-mounted RUN after a skill changes.
COPY --chmod=0444 deploy/runtime/repository-credentials/github-repository-rest/SKILL.md /usr/local/lib/oce/skills/github-repository-rest/SKILL.md
COPY --chmod=0444 deploy/runtime/direct-credentials/SKILL.md /usr/local/lib/oce/skills/direct-credentials/SKILL.md
RUN cd /usr/local/lib/oce/skills \
    && touch -d @0 github-repository-rest/SKILL.md github-repository-rest direct-credentials/SKILL.md direct-credentials

ARG OPENCLAW_COMMIT
ARG OCC_BUILD_REVISION=""
LABEL org.openclaw.image.revision=${OPENCLAW_COMMIT}
RUN node -e 'const fs = require("node:fs"); const provenance = JSON.parse(fs.readFileSync("/opt/oce/runtime/provenance.json", "utf8")); if (!/^[a-f0-9]{40}$/.test(process.argv[1]) || provenance.commit !== process.argv[1]) throw new Error("OpenClaw label must match packaged provenance");' "$OPENCLAW_COMMIT"
LABEL org.opencontainers.image.revision=${OCC_BUILD_REVISION}
RUN node -e 'const fs = require("node:fs"); const revision = process.argv[1]; if (revision && !/^[a-f0-9]{40}$/.test(revision)) throw new Error("Invalid OCE build revision"); fs.writeFileSync("/opt/oce/runtime/build.json", JSON.stringify({commit: revision || null}));' "$OCC_BUILD_REVISION"

USER node
RUN cd /usr/local/lib/oce && test ! -w . \
    && test -r openshell-public-git.gitconfig && test ! -w openshell-public-git.gitconfig \
    && test -r openshell-worker.gitconfig && test ! -w openshell-worker.gitconfig \
    && test -x openshell-git-credential.cjs && test ! -w openshell-git-credential.cjs \
    && test -x openshell-direct-credentials.cjs && test ! -w openshell-direct-credentials.cjs \
    && test -r skills/direct-credentials/SKILL.md && test ! -w skills/direct-credentials/SKILL.md \
    && cd platform-plugins/oce-managed-mcp-policy && test ! -w . \
    && for file in openclaw.plugin.json package.json index.mjs; do test -r "$file" && test ! -w "$file" || exit 1; done \
    && cd /opt/oce/pi-harness && test ! -w . && test -r relay.mjs && test ! -w relay.mjs \
    && cd /app/oce-plugins/oce-runtime-audit && test ! -w . \
    && for file in openclaw.plugin.json package.json index.mjs sink.mjs transport.ts capture-delivery.ts tools.ts tool-content.ts managed-mcp.ts tool-audit-types.ts codex.mjs dedicated.mjs openclaw.mjs util.mjs runtime-reference.ts runtime-replay.ts runtime-tool-content.ts protected-content.ts *; do test -f "$file" && test -r "$file" && test ! -w "$file" || exit 1; done

# Keep this last: a client change then rebuilds only this layer (see repository-client-build).
COPY --from=repository-client-build /build/.build/runtime-client/ /
