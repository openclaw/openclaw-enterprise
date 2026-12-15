---
kind: reference/ci
tags: [human_verified]
# Backfilled from the verification tag recorded in 17ff921c5.
last_verified: "2026-11-04"
---

# QA Matrix Advisory

## Overview

QA checks Console credentials, OpenShell security and lifecycle, local installation,
OIDC Agent chat and native Agent browsing with real dependencies on disposable
Compose/Kubernetes installations. Results gate neither merge nor publication.

<a id="when-it-runs"></a>

## Trigger

| Trigger                                                                 | Jobs selected                                                   |
| ----------------------------------------------------------------------- | --------------------------------------------------------------- |
| Schedule on `main`, every 6 hours at minute 17 UTC                      | All jobs, including both native Podman jobs                     |
| Manual on `main` with blank inputs or `all`                             | All jobs, including both native Podman jobs                     |
| Manual on `main` with [`paths`](../ci.md#select-qa-advisory-by-feature) | Matching jobs, including applicable Podman jobs                 |
| Manual on `main` with an exact `test_file`                              | Matching non-Podman jobs                                        |
| Eligible PR with `full-qa`                                              | All jobs, including both native Podman jobs                     |
| Eligible PR with only `qa-openshell-compose`                            | Compose OpenShell first-Agent job only                          |
| Eligible PR with only `qa-openshell-k3d`                                | Kubernetes OpenShell first-Agent job only                       |
| Eligible PR with `qa-keycloak-installation`                             | Keycloak installation shard only                                |
| Eligible PR with `qa-openclaw-model-ui`                                 | Kubernetes / OpenClaw / `model-ui` only                         |
| Push to `main`, when `QA_ADVISORY_ON_PUSH=true`                         | All except local installation. Includes both native Podman jobs |

`dev-up-podman` checks
rollback, cancellation, cleanup and private Envoy TLS without model credentials.
Only Podman `qa-matrix` loads an OpenAI key for Compose/OpenShell `model-ui`.
Fork PRs are ineligible.

Maintainers label reviewed same-repository PRs. Dependabot authors and triggers
are ineligible. Narrow labels combine. `full-qa` selects `console-secrets` on Codex,
`agent-audit` on Compose, `gateway-startup-credentials` and
`vault-gateway-startup-credentials` on Kubernetes with Codex, and
`http-chat` in both Presets and placements. OIDC Agent chat has a separate job.
The OpenShell manifest runs scratch storage and optional Plugin withdrawal by file.

New commits replace opted-in merge-commit runs. Unrelated labels change nothing.
Remove QA labels before pushing unreviewed code. Active runs and eligible main
pushes finish independently. Authors triage regressions.
[Verify PR source before labeling](configuration.md#verify-pr-source-before-labeling).

Keycloak has 180 minutes without model credentials. OpenClaw has 120 minutes.
Both require sandboxed packaged Chrome. The combined 300 runner-minutes do not
predict wall time or cost.

Hosted OpenClaw needs `OPENAI_API_KEY` and nonblank `OCC_TEST_OPENAI_MODEL` in
`integration-qa-pr`. The workflow maps the latter to `OCC_TEST_QA_OPENAI_MODEL`.
Missing inputs fail before the lane. Cells clean up scenario credentials.

Schedules do not require `QA_ADVISORY_ON_PUSH`. Credentialed QA and OpenShell
use [`integration-qa-pr`](configuration.md#environments).

## Scenarios

The [QA matrix](../../../scripts/ci/test-suites/qa-matrix.json) preserves clusters
and kubeconfig. Setup checks OpenClaw's Google Workspace and Codex's Linear.

| Setup and action                                                                                               | Expected outcome                                                                                              | Test source                                                                                |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Run `model-ui` after sign-in and redeployment with a provider alias, the saved Source and `OCE_MODEL_API_KEY`. | The browser displays real model replies.                                                                      | [Matrix](../../../tests/integration/qa-matrix-real.test.mjs)                               |
| Try a tenant scratch claim, then managed storage in `scratch-volume`.                                          | Admission refuses the tenant claim. The Agent deploys with managed storage.                                   | [Scratch](../../../tests/helpers/qa-openshell-workflow.mjs)                                |
| Sign in new and returning Keycloak users and chat with an owned Agent in `oidc-agent-chat`.                    | Enrollment, signed admission, and chat succeed. Administrative and sibling requests fail.                     | [OIDC chat](../../../tests/integration/oidc-agent-chat-k3d-real.test.ts)                   |
| Manage a Source and try to delete it and its Namespace in `console-secrets`.                                   | The draft binding blocks Source deletion. The Namespace dialog identifies the Agent that blocks deletion.     | [Matrix](../../../tests/integration/qa-matrix-real.test.mjs)                               |
| Read `agent-audit` with an exact Agent grant.                                                                  | Queue, claim, result, and read records link to the Agent.                                                     | [Audit](../../../tests/helpers/qa-agent-audit.ts)                                          |
| Revoke Source `operate` after deployment in `gateway-startup-credentials`.                                     | Denial preserves the revision and Gateway Secret.                                                             | [Matrix](../../../tests/integration/qa-matrix-real.test.mjs)                               |
| Repeat with [`vault-gateway-startup-credentials`](../vault.md#real-agent-delivery). Change each Source value.  | Only redeployment updates the Gateway. The dedicated Harness gets no copy. Stop removes both Gateway Secrets. | [Matrix](../../../tests/integration/qa-matrix-real.test.mjs)                               |
| Push to the granted branch in `git-write`. Try one other branch in `git-push-denied`.                          | GitHub shows the granted commit and no denied ref. The broker disposes both sessions.                         | [Repository](../../../tests/helpers/qa-repository.ts)                                      |
| Send a threaded reply and root message in `slack`.                                                             | Both appear in Slack.                                                                                         | [Slack](../../../tests/helpers/qa-slack.mjs)                                               |
| Upgrade an installation with legacy Slack and a channel-free Agent.                                            | Legacy Slack stops. The channel-free Agent cannot use the Slack proxy but still chats.                        | [`channel-egress-upgrade`](../../../scripts/ci/test-suites/channel-egress-upgrade.json)    |
| Install Linear and run `openshell-linear-read`.                                                                | The native tool returns the expected Linear data.                                                             | [Linear](../../../tests/integration/openshell-linear-read-real.test.ts)                    |
| Omit search, set false and true, then redeploy in `codex-search-config`.                                       | True adds the TOML entry. It survives Pod replacement.                                                        | [Matrix](../../../tests/integration/qa-matrix-real.test.mjs)                               |
| Exercise each workspace mode in `openshell-template-resources`.                                                | Sizing, workspace access, and model turns succeed.                                                            | [Templates](../../../tests/helpers/openshell-template-resources.mjs)                       |
| Withdraw Slack in `openshell-optional-plugin-withdrawal`.                                                      | Slack routes disappear. Model and Google routes, independent policy and Source custody persist.               | [Withdrawal](../../../tests/integration/openshell-optional-plugin-withdrawal-real.test.ts) |
| Prompt the Agent, replace the key and withdraw access in `openshell-token-service-agent`.                      | The Provider version advances and withdrawal detaches it without replacing the Sandbox.                       | [TokenService](../../../tests/integration/openshell-token-service-agent-real.test.ts)      |

[HTTP chat verification](../agent-http-chat.md) and [`agent/chat` results](../ci.md#select-qa-advisory-by-feature).

### Scenario details

Use the [scratch fixture](../openshell.md#openshell). TokenService deletes the
[disposable Source](../manual-tests.md).

### Harness destination overrides

Set `OCC_TEST_QA_INSTALLATION=kubernetes`, `OCC_TEST_QA_PRESET=all` and
`OCC_TEST_QA_SCENARIOS=harness-overrides`. Supply distinct authorized HTTPS base
URLs (DNS, port 443, ending in `/v1`) in `OCC_TEST_QA_HARNESS_ENDPOINT_A` and
`_B`, protected key paths in `OCC_TEST_QA_HARNESS_KEY_FILE_A` and `_B`, and a
shared model in `OCC_TEST_QA_HARNESS_MODEL`.

On disposable OpenShell, QA grants each Agent use of a static Source restricted
to its Responses endpoint. Dedicated Codex inherits the Installation default.
Dedicated OpenClaw inherits its Configuration. QA checks overrides, real turns
across restarts and refusal of unapproved defaults.

QA verifies a streamed reply before withdrawal. After OCC confirms withdrawal,
the same revision must accept chat and return a turn error without an answer.
Both peers must still reply, including the Agent that uses the same Source.
Only OCC confirms the withdrawal. The chat error does not identify its cause,
and QA does not inspect the Sandbox or collect upstream access logs.

### OpenShell file coverage

OpenShell jobs use Ubuntu 24.04 VMs because Blacksmith lacks Landlock. Each
[job name](../ci.md#select-qa-advisory-by-feature) shows the selected paths and
the file variant. Each job checks Landlock and uses its own Docker daemon,
cluster and private state.

`run-ci-lane` selects each [OpenShell file](../../../scripts/ci/test-suites/openshell.json) separately.

| Setup and action                                                                 | Expected outcome                                                                                | Test source                                                                                        |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Deploy and reuse a Compose Agent. Attempt key replacement and redeploy natively. | Key replacement fails. Session and files persist. Required-worker execution succeeds.           | [Compose first Agent](../../../tests/integration/local-first-agent-openshell-real.test.mjs)        |
| Install OpenShell with Kubernetes and Compose.                                   | Both control planes return their Workspace.                                                     | [Installation](../../../tests/integration/dev-up-openshell-k3d-real.test.mjs)                      |
| Exercise Gateway tools and replace policy.                                       | Restricted and administrator controls match the replacement policy.                             | [Tool policy](../../../tests/integration/openshell-gateway-tool-policy-real.test.ts)               |
| Bootstrap Gateways, Workspaces, and Agents in two Namespaces.                    | Each Agent returns its model reply.                                                             | [Isolation](../../../tests/integration/namespace-driver-openshell-k3d-real.test.ts)                |
| Update and revoke credentials. Attempt embedded and native access.               | Live changes need no restart. Embedded access fails and native scopes apply.                    | [Withdrawal](../../../tests/integration/openshell-withdrawal-real.test.ts)                         |
| Withdraw optional Slack.                                                         | Slack routes disappear. Model and Google routes, independent policy and Source custody persist. | [Plugin withdrawal](../../../tests/integration/openshell-optional-plugin-withdrawal-real.test.ts)  |
| Interrupt and restore providers. Present untrusted TLS.                          | TLS fails and requests recover.                                                                 | [Outages](../../../tests/integration/openshell-upstream-real.test.ts)                              |
| Try an operator scratch claim, then deploy with managed storage.                 | Admission refuses the operator claim. The Agent deploys with managed storage.                   | [Scratch](../../../tests/integration/sandbox-driver-openshell-scratch-k3d-real.test.ts)            |
| Deploy and redeploy a Kubernetes Agent.                                          | The new Pod resumes the session and reads the existing file.                                    | [Kubernetes first Agent](../../../tests/integration/local-first-agent-openshell-k3d-real.test.mjs) |

Finite Git conversation checks run outside this advisory and send each authenticated
nonce prompt once. `persisted reply; read=…` means the model returned the nonce.
`answer_missing` means the bounded transcript has the prompt without its answer.
Both must share a Gateway run. Codex can finish on a new native turn after an internal retry.

Eight local installation cases run in independent [per-file jobs](../../../scripts/ci/test-suites/dev-up-k3d.json).
They check input and NetworkPolicy refusals, Kubernetes and Compose profiles,
Keycloak sign-in and recovery, and standalone [`occ dev` startup and rollback](../../../tests/integration/dev-up-k3d-standalone-real.test.ts).
Hosted first-Agent images build from checkout with read-only caches.
Local Setup owns cleanup.
[OpenShell CI preparation and timing](openshell-execution.md) covers runners and setup.

[Full Integration](full-integration.md) runs these files serially with
`lane=openshell` or `lane=all`. Use the effective lane result and cleanup outcome.
Advisory excludes separately prepared
[OAuth and Linear tests](../manual-tests.md).

<a id="run-it"></a>

## Execution

Configure [hosted credentials](configuration.md#environments). Choose
[topics or scenarios](../ci.md#select-qa-advisory-by-feature) or one exact `test_file`.
Invalid selections stop before setup.

```sh
gh workflow run qa-advisory.yml --repo openclaw/openclaw-enterprise --ref main \
  -f test_file=tests/integration/harness-topology-k3d-routing-real.test.mjs
```

For OpenShell only, use [Full Integration](full-integration.md#run-a-protected-integration-lane)
with `lane=openshell`.

For suites outside the **QA matrix**, use
[OpenShell setup](../openshell.md#openshell) or
[local installation tests](../kubernetes.md#local-kubernetes-installation).

### Select scenarios

See [supported Presets](../../../tests/helpers/qa-selection.mjs).
`model-ui`, OIDC Agent chat, optional Plugin withdrawal and TokenService Agent use OpenClaw.
Both Presets support `console-secrets`, `http-chat` and `harness-overrides`.
Other matrix scenarios use Codex.

See [channel upgrade](../slack.md#one-off-channel-upgrade-proof) and
[template resources](../openshell-managed.md#template-resource-delivery).

`OCC_TEST_QA_INSTALLATION` accepts `all` (default), `compose`, `kubernetes`;
`OCC_TEST_QA_PRESET` accepts `all` (default), `OpenClaw`, `Codex`.
`OCC_TEST_QA_SCENARIOS` accepts `all` (default) or comma-separated selectors.
`all` selects `http-chat`, `model-ui`, `console-secrets`,
`agent-audit`, `git-write`, `git-push-denied`, `slack` and
`gateway-startup-credentials` (Codex on Kubernetes). Cells skip unsupported scenarios. Select other cases, including `vault-gateway-startup-credentials`, explicitly.
Invalid selections fail before provisioning; missing inputs fail selected checks.
Without `OCC_TEST_QA_MATRIX=1`, the suite skips.

`native-restart`: [recovery qualification](../harness-restart-recovery.md).

Select `agent-audit` with `compose` and `Codex`. It uses the standard Codex
deployment fixture and development audit settings; startup requires the Codex
credential file.

Select `oidc-agent-chat` alone with `kubernetes` and `OpenClaw`. Its
`gateway-routing` lane prepares Keycloak, PostgreSQL, native routing and runtime
images without the ordinary matrix launcher. See [native browser proof](../native-agent-browser.md)
for inputs, execution and limits.

Select `scratch-volume` with `kubernetes` and `Codex`. Its fixture uses an OpenAI
API key for `https://api.openai.com/v1`. NVMe and node-loss recovery need separate proof.

Select optional Plugin withdrawal or TokenService Agent alone with `kubernetes` and
`OpenClaw`. Plugin withdrawal requires `OCC_TEST_OPENSHELL_HARNESS=openclaw`,
`OCC_TEST_OPENSHELL_K3D_REAL=1`, `OPENAI_API_KEY`, `OCC_TEST_OPENAI_MODEL`,
and the selector’s database, context, image, chart, and Gateway CA inputs.

Select `codex-search-config` alone with `OCC_TEST_QA_CODEX_MODEL_BASE_URL`,
`OCC_TEST_QA_CODEX_MODEL` and an API key through `OCC_TEST_QA_MODEL_API_KEY` or
`OCC_TEST_QA_OPENAI_KEY_FILE`. Environment keys are redacted and excluded from
launcher children. Key files must be private regular files, not symlinks. It checks
configuration persistence and native startup, not live web-search results.
Its API-key setup differs from the scheduled account-login tests.

Ordinary cells check startup and authenticated console login. Only Git
scenarios start the broker. `openshell-linear-read` starts its own OpenShell stack
and requires a connected identity and
[Linear read fixture](../openshell.md#linear-tool-use-qualification).
`OCC_TEST_QA_CONCURRENCY=1..4` selects workers (default `2`). Installations and
Slack run sequentially. Allow up to 4 GiB per gateway beyond shared services.

### Local inputs

Prepare [Kubernetes](../kubernetes.md) and
[Compose](../../guides/deploy/local-compose-kubernetes.md):
workspace dependencies, Docker, k3d, kubectl, Helm, Go, OpenSSL, Chromium/Playwright
and `certutil`. Use a private environment file and regular credential files without
group/other permissions. See hosted
[integration environments](configuration.md#environments).

| Scenario/preset | Inputs                                                                                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenClaw model  | `OCC_TEST_QA_OPENAI_KEY_FILE`                                                                                                                                                           |
| Codex login     | `OCC_TEST_QA_CODEX_TOKEN_FILE`: authorized service-account PAT                                                                                                                          |
| Scratch storage | `OCC_TEST_QA_OPENAI_KEY_FILE`, `OCC_TEST_QA_OPENAI_MODEL`, and `OCC_TEST_QA_SANDBOX_ENV`: protected prepared OpenShell environment file, including its migrator connection.             |
| Git             | `OCC_TEST_QA_REPOSITORY_AUTHORIZED=1`, `OCC_TEST_QA_REPOSITORY_INPUT_DIRECTORY`; `OCC_TEST_QA_GITHUB_OBSERVER_TOKEN_FILE`, absolute managed `OCC_TEST_QA_GITHUB_OBSERVER_BINARY` or App |
| Slack           | `OCC_TEST_QA_SLACK_APP_TOKEN_FILE`, `OCC_TEST_QA_SLACK_BOT_TOKEN_FILE`, `OCC_TEST_QA_SLACK_SENDER_TOKEN_FILE`, `OCC_TEST_QA_SLACK_CHANNEL_ID`                                           |

Both Presets require `OCC_TEST_QA_OPENAI_KEY_FILE` before `http-chat` setup.

Use distinct Slack sender and gateway bot channel members. Grant the sender
post/history/reply access and reserve the Socket Mode app for this run.

Git requires a private directory with `registry.json`, `private-key.pem` and
`upstream-cidrs.json`;
[fixture setup](../../guides/deploy/local-repository-credentials.md)
requires exactly one authorized repository, `${OCC_INITIAL_NAMESPACE_ID}`, approved
IPv4 `/32` endpoints and run-branch push permissions. The run generates the worker's
custody key, grants `git-write` over `git-only` only on `oce-qa-<run>` and opens no PR.
For observer authentication, `OCC_TEST_QA_GITHUB_OBSERVER_APP_INPUT_DIRECTORY`
supplies the observer App’s `registry.json` and `private-key.pem`; isolated mode requires
it. Observer credentials stay outside Agents and clean only verified
run-owned refs.

`OCC_TEST_QA_ARTIFACTS` selects private results; otherwise the runner prints its
temporary path. Reuse [prebuilt images](#prebuild-local-qa-images) by setting both
`OCC_TEST_QA_CONTROLLER_IMAGE` and `OCC_TEST_QA_RUNTIME_IMAGE`.
`OCC_TEST_QA_REPOSITORY_IMAGE` selects the broker;
[shared configuration](configuration.md#environments) defines model defaults; the
[manifest](../../../scripts/ci/test-suites/qa-matrix.json) lists overrides.

### Prebuild local QA images

Build Kubernetes QA images from a clean checkout with immutable references and
matching [source labels](../../reference/settings/development.md). Build and QA must
use the same local Unix-socket Docker context and containerd image store. Require
Buildx, Node.js 24+, CLI/daemon support for
[`docker image save --platform`](https://docs.docker.com/reference/cli/docker/image/save/) (API 1.48+),
and the daemon's Linux `amd64` or `arm64` platform.

At the repository root, use a fresh Bash shell and your existing builder. Replace
the example builder name with the name of an existing builder you own. QA
credentials are unnecessary.

```bash
set -euo pipefail
umask 077
qa_builder="your-existing-builder"
qa_platform="$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')"
[[ "$qa_platform" == linux/amd64 || "$qa_platform" == linux/arm64 ]]
unset OCC_TEST_QA_CONTROLLER_IMAGE OCC_TEST_QA_RUNTIME_IMAGE
qa_commit="$(git rev-parse HEAD)"
qa_status="$(git status --porcelain --untracked-files=all)"
[[ -z "$qa_status" ]]
qa_metadata="$(mktemp -d)"
qa_prefix="localhost/oce-qa-$(date +%s)-$$"
qa_node_base="$(node -p 'require("./scripts/ci/test-suites/images-packaging.json").prepare.defaultEnv.NODE_BASE_IMAGE')"
qa_source="$(node scripts/lib/openclaw-source.ts build-args)"
qa_runtime_args=()
while IFS= read -r argument; do
  qa_runtime_args+=(--build-arg "$argument")
done <<< "$qa_source"
docker buildx inspect "$qa_builder"

for role in controller runtime; do
  qa_recipe=(--target runtime)
  if [[ "$role" == runtime ]]; then
    qa_recipe=(-f deploy/runtime/Dockerfile "${qa_runtime_args[@]}")
  fi
  docker buildx build --builder "$qa_builder" --platform "$qa_platform" \
    --load --provenance=false --sbom=false "${qa_recipe[@]}" \
    --build-arg NODE_BASE_IMAGE="$qa_node_base" \
    --build-arg OCC_BUILD_REVISION="$qa_commit" \
    --label "org.opencontainers.image.revision=$qa_commit" \
    --metadata-file "$qa_metadata/$role.json" \
    --tag "$qa_prefix/$role:source" .
  qa_digest="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1]))["containerimage.digest"]' "$qa_metadata/$role.json")"
  [[ "$qa_digest" =~ ^sha256:[a-f0-9]{64}$ ]]
  qa_ref="$qa_prefix/$role@$qa_digest"
  [[ "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$qa_ref")" == "$qa_platform" ]]
  [[ "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$qa_ref")" == "$qa_commit" ]]
  if [[ "$role" == controller ]]; then
    CONTROLLER_IMAGE="$qa_ref"
  else
    RUNTIME_IMAGE="$qa_ref"
  fi
done
qa_status="$(git status --porcelain --untracked-files=all)"
qa_final_commit="$(git rev-parse HEAD)"
[[ "$qa_final_commit" == "$qa_commit" && -z "$qa_status" ]]
printf 'Build metadata: %s\n' "$qa_metadata"
```

Stop if digest resolution or inspection fails. Never substitute tags or invent
digests. Images lack publication attestations; source labels prove consistency,
not provenance. Retain metadata through qualification and keep `CONTROLLER_IMAGE`
and `RUNTIME_IMAGE` unchanged. In the [image checks](../docker.md#check-published-images),
skip both pulls and run the command starting with `OCC_TEST_PRODUCTION_IMAGE=`.
Select after all required cases pass without skips.

```bash
export OCC_TEST_QA_CONTROLLER_IMAGE="$CONTROLLER_IMAGE"
export OCC_TEST_QA_RUNTIME_IMAGE="$RUNTIME_IMAGE"
```

Reuse intermediate cache with consistent platform and build arguments; loading
final images cannot restore it. Docker's
[cache export/import options](https://docs.docker.com/build/cache/backends/)
provide portability. `mode=max` includes intermediate stages. Hosted CI cache is
separate. These commands do not export cache, change networking or select a global
builder.

### Run local QA

Set `TEST_ENV_FILE` to the private file’s path. At the repository root, run:

```sh
pnpm cli:build
OCC_TEST_QA_MATRIX=1 node --env-file="$TEST_ENV_FILE" \
  --test tests/integration/qa-matrix-real.test.mjs
```

## Results and limits

Check [job timing and cleanup](../ci.md#measure-qa-advisory-time).
Selected tests and cleanup must pass for the tested commit. Selection records run,
attempt and SHA. For focused PRs, match `sourceSha` to the merge SHA; its parents
must match the recorded base then head.

Parent mismatches stop selection. Check the reported checkout, event refs,
parent count and first two parent IDs. `invalid` means an ID was missing or
malformed. A rerun keeps its SHA and ref. If either ref changed, start a new PR event.

Focused Keycloak requires both manifest cases and cleanup to pass. Focused OpenClaw
requires one `kubernetes/OpenClaw` `matrix.json` cell with only `model-ui`, passing
real model/browser stages and Agent/installation cleanup. `partial:selected` is
intentional. Missing stages or artifacts leave verification incomplete. Preserve the job
link and attempt-specific results.

| Results                                             | Where to look                                                                                                                               |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| QA matrix stages (`passed`, `failed`, or `blocked`) | `matrix.json` in `qa-advisory-<installation>-<preset>-<selectors>-<run-id>-<attempt>`                                                       |
| Compose sign-in recovery                            | `compose-console-login-reload.json` counts scripts canceled by `ERR_NETWORK_CHANGED` before QA clicks **Reload page** once.                 |
| Podman QA matrix stages                             | `matrix.json` in `qa-advisory-podman-<run-id>-<attempt>`                                                                                    |
| OpenShell tests                                     | `qa-advisory-<test-file-basename>-openshell` (omit `.test.mjs` or `.test.ts`)                                                               |
| Native Agent browser                                | `qa-advisory-oidc-agent-chat-gateway-routing`; [browser media and review procedure](../native-agent-browser.md#collect-ci-browser-evidence) |
| Local installation tests                            | `qa-advisory-local-installation-<test-file-basename>-dev-up-k3d`                                                                            |

Startup failures report elapsed time, the 1,100,000 ms limit and exit code
or signal. `timed out` means the deadline expired. Teardown can cause `SIGPIPE`.
QA redacts details and withholds arguments and protected output.

Podman Compose timeouts can show a `reported startup marker` before any command
finishes. Tools share stdout and can imitate markers. Later markers can be lost.

`startup timings` names JSON with the last 64 recognized completions (stage,
milliseconds, failure) and the omission count. Durations can overlap. Other
stdout stays private.

Artifacts expire after seven days. OpenShell jobs report per-file `scope: focused`;
complete OpenShell coverage requires every manifest file to pass.

In `matrix.json`, `scope: full` requires both installations and Presets, the
[default scenarios](#select-scenarios) and no permission-profile exclusions.

[First-Agent timing results](openshell-execution.md#interpret-timing-and-proof)
can overlap; do not sum them as elapsed time. A Codex timeout permits no retry
unless the client reports model capacity exhaustion before any action started.

Cleanup stops run-created Agents and installations. If credential disposal is
uncertain, cleanup retains the installation and reports required recovery. Keep
its broker until sessions are `DISPOSED` with no active uses or pending, uncertain
or auxiliary cleanup. Preserve other runs' resources. For Git TLS errors, compare
broker DNS with approved endpoints/NetworkPolicy,
[refresh approved inputs](../../guides/deploy/local-repository-credentials.md#prepare-the-approved-inputs),
complete disposal, then recreate only this run's installation.

## Files

- [Advisory workflow](../../../.github/workflows/qa-advisory.yml): eligibility, parallel OpenShell runners, artifact names.
- [QA manifest](../../../scripts/ci/test-suites/qa-matrix.json) and [OpenShell manifest](../../../scripts/ci/test-suites/openshell.json): files and requirements.
- [QA matrix test](../../../tests/integration/qa-matrix-real.test.mjs): Agent scenarios.
- [Scenario selection](../../../tests/helpers/qa-selection.mjs): presets, selectors, required inputs.
- [Hosted credentials](../../../scripts/ci/qa-matrix-credentials.mjs): preparation.
