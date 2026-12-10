---
tags: [human_verified]
# Backfilled from the verification tag recorded in 17ff921c5.
last_verified: "2026-11-04"
---

# OpenShell tests

## Overview

From the repository root, use official OpenShell `v0.1.11`. See [test setup](#test-setup-and-cleanup).

## Start a reusable development environment

The [local OpenShell profile](../guides/deploy/local-kubernetes-development.md#start-the-openshell-fail-closed-profile)
starts a private k3d cluster, PostgreSQL, the OCE control plane, and the
OpenShell Gateway. It does not create an Agent or require a model credential.

```sh
go build -trimpath -o bin/occ ./cmd/occ
export OCC_DEVELOPMENT_STATE_DIRECTORY="$(mktemp -d)/state"
export OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes
export OCC_DEVELOPMENT_CONTROL_PLANE=kubernetes
export OCC_DEVELOPMENT_SANDBOX_DRIVER=openshell
./scripts/dev-up
```

Retain one state directory per checkout and its environment. The launcher
prints the API URL, kubeconfig, context, and service-key file; default Kubernetes
configuration stays unchanged. Set `OCC_DEVELOPMENT_CONTAINER_ENGINE=docker` or `podman` if selection is ambiguous.

Stop, including after partial startup:

```sh
./scripts/dev-down
```

This deletes only the owned cluster and database. For Compose, set
`OCC_DEVELOPMENT_CONTROL_PLANE=compose` before startup; the default follows the
Compute Driver (Kubernetes here).

## Model and Git on the same Agent

The [Git Agent lane](manual-tests.md) checks a Dedicated Codex Agent's
revision, native policy, model turn and scoped GitHub access with stock Git.

1. Use a disposable Installation with OpenShell, OCC TokenService, native
   Credential Proxy, a managed Workspace route and the selected runtime and
   Gateway images. Prepare a ready Codex OAuth Source and a GitHub App Client.
2. Approve two private repositories. The test grants access to only one.
   Seed that disposable repository with a commit and authorize the test to
   create and remove a unique branch. Both the registry and installation must
   allow Contents write. Set the prefixed `DISPOSABLE_WRITE_REPOSITORY` to its
   exact `owner/name`.
3. For the TCP control, choose a free port on a private runner IPv4 address
   reachable from the Sandbox. Point a DNS name there. In the Installation
   ceiling allow `/usr/bin/curl` to that exact name and port. Supply the three
   prefixed `TCP_CONTROL_*` inputs. The test compares an admitted request
   and a direct workload socket against the same credential-free listener.
4. Supply loopback OCC and OpenShell management URLs, management mTLS files
   and a service key that can create, configure, deploy and delete the test
   Agents and resources. Use credentials only with their intended issuers
   and repositories. See the [manifest](../../scripts/ci/test-suites/openshell-token-service-git-agent.json)
   for exact input names.

The Contributor and Reader use separate Write and Read tokens. After the
Contributor pushes, the Reader attempts a fast-forward push. The test checks
the OpenShell denial and remote ref. It withdraws managed Git from the Reader
and checks a fresh model turn on that revision. Run the [manual test](manual-tests.md).

By default, a model-only Agent clones `octocat/Hello-World` and deepens
its history with and without `.git`. The test deletes it before assigning Git
access. Both Agents repeat the public reads alongside private Git. OpenShell
must deny the Contributor's dry-run push to the dependency. After withdrawal,
the Reader must lose private access and still fetch public commits. Use a
controlled origin to verify headers.

To choose another public repository, set
`OCC_TEST_OPENSHELL_TOKEN_SERVICE_GIT_AGENT_PUBLIC_REPOSITORY` to a small
`owner/name` outside the grants with at least two commits on its default
branch. To test strict access, remove any overlapping GitHub passthrough
and set `sandboxNetworkPolicyDefaults: []` at the Installation root
before deployment. Set the test variable to `off`. The test requires fresh
OpenShell denials for public discovery on the first Agent and for the
omitted private repository on the Reader.

## Codex plugin installation

The [native stdio test](../../tests/integration/codex-plugin-stdio-real.test.ts)
runs the production plugin helper in the pinned Codex image with networking
disabled. It checks installation of a local package, process replacement, and
cleanup after an installation error. For remote account access and a real tool
call, use [Linear tool-use qualification](#linear-tool-use-qualification).
The [archived OpenShell scenario](https://github.com/openclaw/openclaw-enterprise/blob/bfe2cc4cac1ba1de94a471a0c24e1f47ef0247db/tests/integration/openshell-plugin-install-real.test.ts)
used the retired Credential Gateway fixture.

## Create draft pull requests

Run the [pull request test](../../scripts/ci/test-suites/openshell-token-service-pull-request-agent.json)
once per Dedicated Harness on an approved disposable Installation. Reserve
the test repository for this run through cleanup. Another writer could change
a draft after the final check.

Use the selected Harness image. The following inputs have the
`OCC_TEST_OPENSHELL_TOKEN_SERVICE_GIT_AGENT_` prefix.

- Set `PR_HARNESS` to `codex` with a ready Codex OAuth Source or `openclaw`
  with a ready static OpenAI Source. For Codex, also set `MODEL_BINARY` and
  `MODEL_HOST` as for the native Git test.
- Enroll a shared Git Source for two approved private repositories with
  `contents: write` and `pull_requests: write`. Wait for the Source to be
  ready. Set `SHARED_GIT_SOURCE_ID` to its ID.
  Set `DISPOSABLE_WRITE_REPOSITORY` to the target `owner/name` and
  `ALLOWED_REPOSITORY_REF` to its reference. Set `DENIED_REPOSITORY_REF`
  to the sibling reference. The Agent gets Read access to that repository.
- Point `PR_OBSERVER_APP_INPUT_DIR` at the GitHub observer directory.
  Its private `registry.json` must identify only the disposable repository.
  Keep `private-key.pem` on the test host.

```sh
node scripts/ci/run-tests.ts run openshell-token-service-pull-request-agent --lifecycle complete \
  --attempt "${PRIVATE_FRESH_ATTEMPT:?}"
```

The observer prepares a branch and file change for each turn. The same Agent
opens the first draft with `curl`. The second turn specifies only the goal,
title, body, head and base. For each turn the test checks a fresh OpenShell
allow decision and the exact draft on GitHub. The second reply must link to
its draft.

A lost reply can leave the Agent running. Before cleanup, confirm the Agent
has stopped with no active revision, its original Sandbox has stopped and
the GitHub Provider has detached. If uncertain, keep both branches and drafts.

Check each branch separately. Require confirmed creation and the exact
prepared commit. If the Agent never tried to publish, require no pull requests.
Otherwise, even with a lost reply, require one matching draft. Keep the
branch if that draft is missing, ambiguous or changed. The test
checks the draft again before closing it and deletes the branch only if
the commit still matches.

## Linear tool-use qualification

The opt-in `openshell-linear-read` scenario boots the shipped Kubernetes and
OpenShell stack. Through OCE APIs it creates the credential source and a dedicated
Linear Agent with the shipped Codex configuration. A normal turn through the
configured OCE Gateway route must call a native Linear tool and return known
data successfully. Kubernetes access runs the API client in the existing
controller and reads evidence without replacing Drivers, reading Gateway
passwords from Secrets, or patching workloads.

Set `OCC_TEST_QA_CODEX_TOKEN_FILE` to an existing connected account's token file
and `OCC_TEST_QA_CODEX_MODEL` to an authorized model ID. Supply the harmless read
fixture through `OCC_TEST_CODEX_LINEAR_PROMPT`, `OCC_TEST_CODEX_LINEAR_TOOL_NAME`,
and `OCC_TEST_CODEX_LINEAR_RESULT_EXPECT`. Authorize the account's Linear
connection beforehand. The test does not automate OAuth consent.

Select `OCC_TEST_QA_SCENARIOS=openshell-linear-read` in the QA matrix, or set
`OCC_TEST_OPENSHELL_LINEAR_REAL=1` and run
`tests/integration/openshell-linear-read-real.test.ts`. The default matrix `all`
excludes this scenario. The manual `openshell-linear` lane explicitly selects
the standalone file. Missing inputs fail selected cases. Installation alone
cannot prove a Linear tool call.

## Test setup and cleanup

See [host relay diagnostics](docker.md#verify-host-routing-relay-diagnostics).

Stop reusable environments first. Tests own disposable clusters.
Install the [prerequisites](README.md#requirements-and-credentials), Docker or
Podman, k3d, kubectl and Helm, then run `pnpm cli:build`.

```sh
# Kubernetes: real first-Agent reply and browser access.
# Install certutil and sandboxed Chromium per the prerequisites.
# Select an authorized OpenAI API key and model.
OPENAI_API_KEY_FILE=/secure/oce/openai-api-key OCC_TEST_OPENAI_MODEL="$MODEL" \
OCC_TEST_DEV_UP_OPENSHELL_REAL=1 \
  node --test tests/integration/dev-up-openshell-k3d-real.test.mjs

# Compose control plane
OCC_TEST_DEV_UP_OPENSHELL_COMPOSE_REAL=1 \
  node --test tests/integration/dev-up-openshell-k3d-real.test.mjs
```

Each command skips the other case. Both check setup, Workspace reconciliation,
and cleanup. Kubernetes adds browser access and a real Agent reply using an OIDC
fixture and `OPENAI_API_KEY` or `OPENAI_API_KEY_FILE`; PATs are excluded. Compose
needs no model credential or call. Docker is default; set
`OCC_TEST_DEV_UP_CONTAINER_ENGINE=podman` for Podman.

For prepared Docker Compose images, set `OCC_TEST_DEV_UP_COMPOSE_CONTROLLER_IMAGE`
to an immutable development-controller reference under
`127.0.0.1:<port>/openclaw-ci-first-images-<id>/controller` and
`OCC_KUBERNETES_RUNTIME_IMAGE` to an immutable runtime reference. Use locally
inspectable images built from and labeled with this checkout's revision. Never
relabel images. Retain provenance. The override replaces all five builds and preserves assertions.
Unset both variables for source-build coverage.

For Kubernetes, `OCC_TEST_NATIVE_BROWSER_RECEIPT` selects a new file in an existing
directory for source, image identities, and assertions; otherwise a temporary
path is printed. Overwrites are refused. CI retains `native-browser-receipt-*`
JSON for seven days, including successes, without cookies, OAuth exchanges,
model text, or media. [Console visual review](../contributing/console-storybook.md#appearance-review)
separately requires screenshots and video.

## OpenShell

See [external OpenShell gateways](../guides/deploy/external-openshell-gateway.md).

Use the [OpenShell coverage guide](openshell-coverage.md) to select a case for
Gateway tool policy, model Source withdrawal, upstream outages, or Namespace
bootstrap. The upstream outage case uses TokenService and the OpenShell Credential Proxy.

<a id="external-chatgpt-authentication-boundary"></a>

For device login, see [TokenService Codex account verification](openshell-oauth.md#tokenservice-codex-account-verification).
Its controlled-issuer tests exercise the API and persistence. A real account grant,
model turn, and credential renewal require separate qualification.

General installers, including focused runs, and native OpenClaw use `OPENAI_API_KEY`.
Dedicated PAT cases require `CODEX_ACCESS_TOKEN` and retain managed permission checks.
Both must permit `OCC_TEST_OPENAI_MODEL`. Never put
either value in commands, logs, or shell history. Docker, k3d, kubectl, Helm,
`openssl`, and network access to pinned assets are required. Preparation creates
a disposable cluster, installs OpenShell and Agent Sandbox prerequisites, imports
immutable images, and prepares PostgreSQL; a standard k3d cluster is insufficient.
See the [CI lane guide](ci/full-integration.md#scenarios) for hosted runs.

Locally, export both credentials and the model through your approved credential
workflow. Preparation builds the controller unless `OCC_TEST_PRODUCTION_CONTROLLER_IMAGE`
selects an approved immutable prebuilt controller. Local builds require an
approved digest-pinned Node 24 `NODE_BASE_IMAGE`. Hosted CI uses
`CONTAINER_NODE_BASE_IMAGE`; local commands do not inherit it.

```sh
if [ -n "${OCC_TEST_PRODUCTION_CONTROLLER_IMAGE:-}" ]; then
  export OCC_TEST_PRODUCTION_CONTROLLER_IMAGE
else
  : "${NODE_BASE_IMAGE:?Set an approved digest-pinned Node 24 build image}"
  export NODE_BASE_IMAGE
fi
export OCC_OPENSHELL_TEST_ROOT="$(mktemp -d)"
node scripts/ci/prepare.ts --lane openshell \
  --state "$OCC_OPENSHELL_TEST_ROOT/state.json"
node scripts/ci/run-tests.ts run openshell \
  --state "$OCC_OPENSHELL_TEST_ROOT/state.json" \
  --results "$OCC_OPENSHELL_TEST_ROOT/results.json"
```

The Codex account must permit `:danger-full-access`; OpenShell supplies the outer
sandbox. The live probe checks the effective profile before starting inference
and fails immediately if managed policy selects a restricted sandbox.

Missing prerequisites fail the lane. Always clean up:

```sh
node scripts/ci/cleanup.ts --state "$OCC_OPENSHELL_TEST_ROOT/state.json"
```

For scratch, select `tests/integration/sandbox-driver-openshell-scratch-k3d-real.test.ts`
with preparation `--selected-file` and execution `--file`. Both require
`OCC_TEST_OPENSHELL_HARNESS=codex`,
`OCC_TEST_OPENSHELL_MODEL_BASE_URL=https://api.openai.com/v1`,
`OPENAI_API_KEY`, and `OCC_TEST_OPENAI_MODEL`.
The case checks that managed OpenShell rejects an operator scratch claim before
saving a revision. After removal of the binding, the same Agent deploys with its
OpenShell-owned workspace. This is not scratch access, NVMe, or node-loss proof.

The [prepared TokenService Git Agent lane](manual-tests.md) checks a model turn and scoped Git on the same Agent.

Codex Sandbox and staged native OpenClaw first-Agent tests use production
Drivers. Neither qualifies a production installation. Run the separate native
Sandbox test with the k3d helper below. See [Sandbox Driver qualification limits](../reference/drivers/openshell-sandbox.md#qualification-contract).

### Native OpenClaw with k3d

The [k3d helper](kubernetes.md#develop-with-local-containers-and-k3d) prepares
the native test with the [pinned runtime image](../../deploy/runtime/README.md),
the only image the dedicated Gateway accepts. It needs no OpenClaw checkout.

```sh
./scripts/k3d test --harness openclaw
./scripts/k3d demo --harness openclaw
```

The native lifecycle test uses TokenService and verifies the selected model Source
binding. Both commands first run the Gateway tool-policy test, which currently
requires the built-in OpenAI endpoint.

The launcher accepts the following flags for a custom OpenAI-compatible Responses
endpoint, but that preceding test still rejects the custom destination.

```sh
OCC_K3D_CONTAINER_ENGINE=podman ./scripts/k3d test --harness openclaw \
  --base-url https://models.example.com/v1 --model-id vendor/model
```

Set `OPENAI_API_KEY` privately to the endpoint's authorized key. Use HTTPS port 443,
a URL ending in `/v1`, and the provider's exact namespaced model ID. Without flags,
`OCC_TEST_OPENSHELL_MODEL_BASE_URL` and `OCC_TEST_OPENAI_MODEL` select the endpoint
and model. Explicit flags override inherited and prepared settings. Native helper
bootstrap and its selected native test use `OPENAI_API_KEY`, not `CODEX_ACCESS_TOKEN`.
Full OpenShell lane preparation still requires a token for its dedicated PAT cases.
The local helper retains its destination through resource preparation and reset.
The staged first-Agent, model Source withdrawal, and Gateway tool-policy tests use the
built-in TokenService OpenAI preset at `https://api.openai.com/v1`. The upstream
outage test also supports an approved custom HTTPS endpoint through a
Namespace-scoped Static Template. Use a DNS host and a base path ending in `/v1`.
Whole-lane CI preparation rejects endpoint overrides before setup.

Both commands disable ServiceAccount token projection for the OpenShell Harness.
`test` requires an authorized `OPENAI_API_KEY`. `demo` prompts for one if it is unset. `demo` leaves the
proven environment running and opens the Control UI and OCE console on loopback.
It leaves the dedicated worker slot free for the first browser session.
Run `./scripts/k3d down --harness openclaw` to remove it. Codex and native OpenClaw
use separate helper-owned state; without `--harness`, `copy` selects the active
demo and `down` removes both environments.

## First-Agent proof

For manual Compose-plus-k3d proof, start the environment above with
`OCC_DEVELOPMENT_CONTROL_PLANE=compose`. Supply an authorized `CODEX_ACCESS_TOKEN`
or point `CODEX_ACCESS_TOKEN_FILE` to an absolute private file. Set only one.

```sh
node scripts/first-agent.ts my-agent --harness codex --control-ui
```

`Model response verified:` proves a model turn; a selected version or ready
Sandbox does not. Failures include [bounded runtime evidence](../flows/secret-storage-and-delivery.md#4-grant-the-first-local-agent-access-to-its-model-credential).
Replace an invalid key with `--replace-key`. The starter disables tools.
With either OpenShell control plane, `--control-ui` prints OCE console and
OpenClaw Control UI URLs. Trust startup's browser CA first. Finish with
`./scripts/dev-down` using the same state directory.

### Guided native OpenClaw redeployment

`tests/integration/local-first-agent-real.test.mjs` provisions Compose-plus-k3d and
Kubernetes-only stacks through public Local Setup. Hosted jobs prepare
[current-source images](ci.md); local runs build by default. Only the Compose file
accepts `OCC_TEST_LOCAL_FIRST_AGENT_CONTROLLER_IMAGE` for a verified development
controller, paired with `OCC_KUBERNETES_RUNTIME_IMAGE`.
Installer tests use `OPENAI_API_KEY` and verify exact CredentialSource access.
The first run checks a nonce and custom prompt. Reuse checks a new nonce
without that prompt or helper-environment credentials, retaining the exact Agent,
revision, Namespace, and model. [CI results](ci/openshell-execution.md#interpret-timing-and-proof)
retain stage timings.

After checking Local Setup's ready default Namespace, the test runs distinct
Codex and native Agents concurrently with separate static TokenService Sources
using the `openai` preset and `OPENAI_API_KEY`. Native OpenClaw uses the pinned
runtime and production Drivers. A test-owned Installation authorizes the pinned
OpenClaw Node executable to reach `api.openai.com:443`. If the test uses an
existing Installation, configure that ceiling before running it. Both operations
drain before shared denial checks and teardown.

The test edits `USER.md` in the shared Agent workspace through the workspace
API. Before and after Pod replacement, a process running as the launcher
user reads that file. The test checks its SHA-256 hash against the saved
content. The confined worker must receive `EACCES` when it reads that same
path.

On the first model turn, the worker runs `exec` to create and hash a separate
file in its session workspace. The test waits for the enrolled node's setup
to expire, stops the first revision and redeploys. The wait can add up to ten
minutes. The successor must retain the owned setup Secret,
credential, expiry and device identity while recording its own enrolled revision.
Completion receipts must match while present. Empty status is allowed only after
the Gateway's 20-minute retention window. Durable Secret and execution assertions still
apply; emitted events are not counted. Checks also cover replacement Sandbox and
Pod UIDs, retained workspace PVC/subpath, and every owner file's bytes. After replacement,
the test resumes the same session ID and key. On the next model turn, the
worker uses `exec` to read the session file and verify its original SHA-256
hash. Run placement must identify the replacement Harness
and required worker profile. A fresh session would miss lost worktrees despite
surviving session metadata.

Before and after Pod replacement, the native worker runs an offline Yarn
script and writes to its workspace and model home. It must fail to read a
launcher-private test file or open the tools for writing. Each `exec` result
must include a fresh nonce omitted from the model prompt. The test runs Bun
if installed. To require Bun, build the runtime with
[`/opt/devtools/bin/bun`](../../deploy/runtime/README.md#select-optional-native-tools)
and set `OCC_TEST_LOCAL_FIRST_AGENT_REQUIRE_BUN=1`.

Previously captured guided live proof covers native OpenClaw only and predates
the current Sandbox-owned initialization. It does not establish fresh proof
for the merged images, guided Codex, or ChatGPT OAuth.

For interactive native testing, choose OpenAI, OpenClaw and Dedicated in
[Create Agent](../reference/console/create-and-deploy.md#create-an-agent) and select
a TokenService API-key Source for the native Agent.

<a id="managed-compute-prototype"></a>
<a id="provider-replacement"></a>

[Managed OpenShell tests](openshell-managed.md).

## Troubleshooting

- First-Agent and QA Compose fixtures avoid occupied Docker ranges without
  reserving subnets or checking host routes. On overlap, clean owned resources
  with `dev-down`, select an unused `OCC_DEVELOPMENT_TRUSTED_BRIDGE_CIDR`, and retry.
- If setup times out, inspect the Pods and events in `openshell-system` and
  `agent-sandbox-system`, then clean up the owned environment before retrying.
- If the model turn fails, check that the key can access the selected model and
  that provider egress is available. Do not print Secrets, provider files, Pod
  environments, or complete process arguments.
- An inactive direct Agent Service is expected for the provider-owned endpoint;
  inspect the OpenShell-advertised route instead.
