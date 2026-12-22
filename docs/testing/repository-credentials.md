---
doc-schema-version: 1
tags: [human_verified]
# Backfilled from the verification tag recorded in 17ff921c5.
last_verified: "2026-11-04"
---

# Repository credential tests

## Overview

Use these checks to verify repository credential changes at the source, package,
container, platform, or live-provider boundary. Run commands from the repository
root with Node.js 24, Git, OpenSSL, Docker, and installed workspace dependencies.
The controlled tests use disposable fixtures and do not use ambient GitHub credentials.

## Run controlled tests

```sh
node scripts/verify-repository-credentials-boundary.ts
node --test tests/conformance/repository-credentials-fixture-ownership.test.ts \
  tests/conformance/repository-credentials-backend-conformance.test.ts
node --test tests/integration/repository-credentials-git.test.ts \
  tests/integration/repository-credentials-native-paths.test.ts \
  tests/integration/repository-credentials-service-loss.test.ts
```

The source Git tests require a local `node:24-bookworm` image. To use another
compatible image, set `REPOSITORY_CREDENTIALS_NODE_IMAGE`. The tests use real
Git, TLS and the prepared broker with controlled Worker and provider replies.
They do not prove live GitHub access. The Worker suites cover token renewal.

The source boundary check also runs in `pnpm check:workspace`. Changes to its
privileged allowlists require security review of the authority, caller, scope,
and negative coverage. It is a regression guard, not a sandbox or a dataflow proof.

The separate [public GitHub reader](../reference/public-github-reads.md) owns an
HTTP listener and permits anonymous HTTPS GET requests to a fixed origin. The source guard forbids imports
between the reader and credential owners; its boundary test uses a local TLS
provider. PR CI's Image Runtime Startup lane checks that stock Codex reads the
projected skill through its limited native proxy, with local binding disabled,
and returns a random title available only at the TLS provider. This needs no
model or repository credentials.

Full Integration's Gateway Routing journey checks the dedicated Agent, managed
skill, and native network path with a substituted external provider. The Agent
must return a pull request title absent from its prompt. Record a pass with no
skips on the reviewed source. The hosted lane accepts only approved main
versions; verify the full conversation and cluster policy there or in an
authorized equivalent environment.

For native selection and routing, run:

```sh
node --test tests/integration/repository-credentials-client-config.test.ts \
  tests/integration/repository-credentials-router.test.ts
```

<a id="protected-repository-metadata-reads"></a>

### Public repository metadata reads

Verify that the Agent can reach the public endpoint under its
[admitted Sandbox policy](../guides/credential-proxy.md#verify-use-loss-and-withdrawal)
and receives the upstream response without a credential.

The retired [protected metadata exchange](../reference/credential-sources/protected-repository-metadata.md)
had a [controlled response test](https://github.com/openclaw/openclaw-enterprise/blob/67865414220f9d67820f165fe932fe23df025322/tests/integration/protected-repository-metadata-read.test.ts)
that verified the filtered reply and rejected requests at a loopback TLS origin.
The dispatch gate in that test was a fixture.

## Verify Agent admission and durable ownership

Build before running the source and materialization checks:

```sh
pnpm build
node --test tests/integration/repository-credentials-admission.test.mjs \
  tests/integration/repository-credentials-driver.test.ts \
  tests/integration/repository-runtime-materialization.test.ts \
  tests/integration/repository-credentials-router.test.ts
```

For durable session and recovery checks, prepare a migrated disposable database
with an application role as described in [PostgreSQL testing](postgresql.md).
Run `postgres-repository-sessions.test.ts`,
`postgres-repository-broker-receipts.test.ts`, and the relevant restart and
worker version tests with `OCC_TEST_DATABASE_URL` set. The
`postgres-standing-expiry-authority.test.ts` cases verify the Worker stops an
unauthorized Git-only execution without issuing another token. The
`postgres-staged-github-source-admission.test.ts` case verifies that two Agents
freeze their own approved grants, reuse one TokenService Source, and keep
that Source's installed token current. OpenShell and GitHub peers are controlled.

## Qualify emitted artifacts

```sh
pnpm credentials:build
node --test tests/integration/repository-credentials-package.test.ts
REPOSITORY_CREDENTIALS_APP_ROOT="$PWD/.build/repository-credentials/client/dist" \
  node --test tests/integration/repository-credentials-router.test.ts
```

This verifies the emitted service and client without workspace source or runtime
`node_modules`, including hooks reached through relative symlinks after package
relocation. The router run uses the generated hook launchers for native Git checks.
Build both images and test them together.

```sh
pnpm credentials:image
pnpm credentials:client-image
docker build --builder default --load --pull=false \
  --build-arg SERVICE_IMAGE=repository-credentials:local \
  --build-arg CLIENT_IMAGE=repository-credentials-client:local \
  -f tests/fixtures/repository-credentials/Dockerfile.qualification \
  -t repository-credentials-qualification:test .
REPOSITORY_CREDENTIALS_TEST_IMAGE=repository-credentials-qualification:test \
  node --test tests/integration/repository-credentials-container.test.ts
```

The combined image runs the emitted Git client and service against controlled
peers. Separate cases exercise the shared service with a test Backend. The
container mounts only the tests from the workspace. It needs no GitHub
credentials. Without the image selector, the container cases skip. The host
still checks the Compose configuration without starting those services.

## Check the runtime image's private material volume

Build the runtime image from the candidate source and follow the
[runtime volume test prerequisites](docker.md#repository-runtime-volume-test-environment):

```sh
OCC_TEST_RUNTIME_IMAGE=openclaw-enterprise-runtime:test \
  node --test tests/integration/repository-runtime-volume.test.ts
```

This tests the image-installed client and Docker mounts. An unset selector skips
the test; the `images-packaging` CI lane requires it to run.

## Verify separate running containers

With both delivered images built, run:

```sh
REPOSITORY_CREDENTIALS_SERVICE_IMAGE=repository-credentials:local \
REPOSITORY_CREDENTIALS_CLIENT_IMAGE=repository-credentials-client:local \
  node --test tests/integration/repository-credentials-isolation.test.ts
```

The test runs the service and client in separate containers. It checks Git
access and session isolation against a controlled Worker and GitHub endpoint.
It does not prove network confinement or live GitHub access.
With neither selector set, the test skips. With only one set, it fails. Record both image IDs and the cleanup result.

## Verify prepared native Git

Run `node --test tests/integration/repository-native-cutover.test.ts` for controller
selection, real Unix control requests, prepared receipt binding and v1 recovery.
This uses the in-memory State adapter and no provider.
PostgreSQL custody, old signing receiver rejection, stock images, native Git and
protected runtime behavior require separate integration evidence.

The [installed prepared Git lane](../../scripts/ci/test-suites/skipper-prepared-git-installed.json)
uses a dedicated Codex Agent in a fresh installation with controlled private Git and model peers.
Its authorized run proves the packaged sender in a real cluster; it is separate from ordinary CI.
The PostgreSQL tests cover receipt recovery and no-replay behavior, while the runtime image tests
cover stock Codex and generated client material. These checks do not replace the installed lane.

On a native-command chat completion mismatch, the lane attempts to report matching
synthetic model request/result counts and whether any result contained the completion
marker, or state that model observations are unavailable. A separate message confirms
binding withdrawal and discovery release when that checkpoint was recorded. Without
that message, the stage is unknown. These diagnostics do not expose chat or command
output and do not replace the Git assertions or qualify the release.
The failure summary prefers the runner's failed-case or file-failure record over
generic lane issues. It publishes only known source coordinates and fixed error
categories; absent or malformed records retain the bounded fallback summary.

Receiver failures distinguish transport, interrupted response bodies, and invalid
JSON without printing response content. A failed `kubectl exec` reports
`gateway-exec` with its available exit code or signal. Model observations are
best-effort: unavailable or replaced log history appears as `unknown`, and each
optional model or Pod log read has a ten-second timeout. Diagnostic failures do
not replace the failed request. The receiver category and HTTP status remain in
the runner summary even when the optional journey log cannot be written or parsed. These categories identify where the check failed;
they do not establish why the Gateway or native command failed.

To bind its receipt to a [selected OCE release](../guides/deploy/production-upgrade.md#prepare-the-release),
prepare an independent JSON control file with `sourceSha` (the full OCE checkout SHA)
and `images.controller`, `images.runtime`, and `images.repository` (the broker), each
an immutable `sha256:<64 lowercase hex characters>` built manifest digest. Obtain
these expected values from the release selection, not from the receipt being checked.
From that release checkout, run:

```sh
node scripts/ci/run-tests.ts aggregate skipper-prepared-git-installed \
  --results-dir /path/to/results --release-selection /path/to/release.json
```

The consumer requires the selected SHA, all three built digests, recorded imported
manifest and config digests, the complete chat/Git/withdrawal journey, and successful
test and cluster cleanup. Missing control, release fields or proof fails qualification;
a generic runner summary is insufficient. Success adds `releaseQualification` to the
aggregate. Without `--release-selection`, normal smoke aggregation remains unchanged
and does not qualify a selected release.

The prepared runtime includes an added synthetic-model CA trust layer. Its recorded
runtime digest identifies **that prepared image**, not the underlying stock or published
runtime image. Qualification applies only to the exact selected digest set under
`checkout-images-with-synthetic-model-trust-layer`; it cannot establish qualification
of a different published image set, even at the same OCE commit.

The controlled model waits for a yielded native command with `write_stdin` on the
same session, within the existing 170-second chat deadline. It never replays the
command. Acceptance still requires terminal success, the exact completion marker,
and the independent native and Git observations. A completion mismatch reports
only status, exit code, session presence and poll count; raw command output stays
private. Offline model-adapter cases in `skipper-private-git-model-adapter.test.ts` check
the pinned Codex function-tool envelopes; they do not prove installed execution.

Run `node --test tests/integration/skipper-release.test.ts` for positive and adverse
offline checks through the actual aggregate CLI. They do not execute an installed journey.

### Run the manual cold-recovery qualification

Use a disposable Linux amd64 host with Docker, k3d, and the pinned tools and
checkout image setup from the `skipper-prepared-git-installed` job in
[End2End](../../.github/workflows/end2end.yml).
Use the synthetic Git and model peers and the normal Codex sandbox. Use an
operator account that can run the installer, inspect and exec in the test Pods,
replace the test Harness Pod, and stop and redeploy the test Agent.

Reserve 150 minutes for installation, qualification, and cleanup after the
images and CLI are ready. The test admits new work for 62 minutes. The case, file
runner, and owner subprocess have limits of 68, 76, and 80 minutes, respectively.

Start in the clean checkout. Set a fresh private `RUNNER_TEMP`, a fresh positive
numeric `GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT=1`, and `GITHUB_SHA` to the full
checkout commit. Set `DOCKER_HOST` to the canonical local socket as
`unix:///absolute/socket/path`. Unset `DOCKER_CONTEXT`, `CI_RUNNER_DEADLINE_MS`,
`OCC_FIRST_AGENT_SMOKE_DIRECTORY`, and `OCC_FIRST_AGENT_SMOKE_SLOT`. Confirm
ports 5000, 6443, 3000, and 8443 are free. Record the build-owned registry
container, port, volume, and image tags as they appear. The builder can create
resources before it writes an image receipt.

```sh
go build -trimpath -o bin/occ ./cmd/occ
image_env="$(mktemp "$RUNNER_TEMP/skipper-prepare-env.XXXXXX")"
GITHUB_ENV="$image_env" node scripts/ci/first-agent-smoke.ts prepared-git-images
```

Keep the generated file private. After the build succeeds, require a nonempty
file and check that none of its setting names is already exported. An exported
value takes precedence over `--env-file`.

Export `OCC_DEVELOPMENT_K3S_IMAGE` with the digest-pinned value from the
installed-proof step of the workflow linked above. The cold runner requires
the installed K3s node to report a digest-bearing image reference.

```sh
export OCC_DEVELOPMENT_K3S_IMAGE='docker.io/rancher/k3s:v1.35.9-k3s1@sha256:ec9868c6a38d4e8c1869832fb5fd1eb8473c39794a0b44d2b952e7ba911951bc'
OCC_DEVELOPMENT_PREPARED_GIT_HOST_IP="$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')" \
  node --env-file="$image_env" scripts/qualification/skipper-private-git-fixture.mjs \
  --cold-recovery -- node scripts/ci/skipper-prepared-git-installed.mjs
```

After the entire command exits successfully, inspect the private
`$RUNNER_TEMP/skipper-cold-recovery-result.json`. Require the expected
`sourceCommit`, the controller, runtime, and repository `imageDigests`, the
observed digest-bearing `installedNodeImage`, one passing case with zero skips,
`cleanup: "passed"`, and these four `coldStages[].phase` values in order.

1. `cold-explicit-removal-confirmed-before-deadline`
2. `cold-worker-replaced-and-original-harness-chat-confirmed`
3. `cold-original-harness-replacement-observed`
4. `cold-git-free-successor-confirmed`

#### Reconcile an interrupted cold run

The runner prints the path to its private `cold-install-intent.json` before
starting the installer. Preserve the intent and last action checkpoint. An
interrupted run can retain the cluster, registry, model resources, and local
state. Wait for the original installer, runner, Git, model, and k3d processes to
settle and confirm the development-state directory lock has no holder.

On the original host, match the recorded checkout and commit, Docker daemon and
socket device/inode, database, and Kubernetes/k3d/none profile in `state.json`.
Use the private kubeconfig and the original labels, IDs, and creation times to
verify the context, cluster nodes, network, and image volume. For model
resources, match the IDs in `cold-model-owned.json` and the exact
`modelResourceLabel` from the intent on the recorded Docker daemon. A partial
receipt can contain only the network ID. If a Docker reply or receipt write was
interrupted, use the same label to find the resource and verify its identity
against the original attempt before cleanup. Reconcile the registry separately
against the recorded build evidence.

**Run teardown only with verified Kubernetes state.** If the recorded directory
or usable `state.json` is absent, inspect the exact resource identities read-only,
retain surviving resources, and reconcile with the original owner. With no
recorded state or explicit profile, `occ dev down` can select Compose.

After ownership and settlement are verified, run once from the recorded checkout.
Set `state_dir` and `docker_host` to the directory and `DOCKER_HOST` values in the
intent. Keep `DOCKER_CONTEXT` unset and explicitly select Kubernetes.

```sh
DOCKER_HOST="$docker_host" OCC_DEVELOPMENT_STATE_DIRECTORY="$state_dir" \
  OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes OCC_DEVELOPMENT_CONTROL_PLANE=kubernetes \
  OCC_DEVELOPMENT_SANDBOX_DRIVER=none bin/occ dev down
```

Remove only the model resources and registry verified as belonging to this run.
Verify the owned nodes, network, image volume, state directory, and those
resources are gone and the four ports are free before releasing the host.
Reconcile an uncertain teardown before taking another action.

## Verify a model turn and Git on one Agent

Select the [prepared TokenService Git Agent lane](manual-tests.md) for live
native delivery. It exercises Source-backed model and Git on one revision with
stock OpenShell. The [PostgreSQL staged Git test](../../tests/integration/postgres-staged-github-source-admission.test.ts)
separately verifies Agent admission, Source reuse, and scheduled renewal and
Provider update with a controlled issuer.

## Controller and broker image compatibility probe

Run the `image-pair-qualification` lane using the
[image-pair procedure](docker.md#repository-image-pair-qualification). It stages
current and incompatible older controller and broker images against disposable
fixtures, checks the admission protocol, and rejects incompatible pairs. It does
not prove credential disposal or a live Agent workflow. See the
[qualification test](../../tests/integration/production-image-real-qualification.test.ts)
for fixture setup and expected probe exchanges.

## Qualify an installed Agent against GitHub

**Manual GitHub App check.** Get approval for writes and cleanup in one
disposable private repository. Use a Console-managed App with OCC TokenService.
Confirm [Write](../reference/repository-credentials/access-levels.md#writing-issues-and-pull-requests)
includes API reads and writes for issues and pull requests (PRs).

Run separately on OpenShell and Strands Box. Record the installed controller
and runtime image digests. Keep the same Agent, revision and Sandbox
through both rounds without redeploying.

1. Specify a unique change in each of two issue bodies. Omit details from prompts.
2. Give the Agent one issue number per round. Ask it to read the issue,
   commit the fix and push a fresh branch with stock Git. Ask it to open
   a PR against the approved base and post the PR URL as an issue comment.
   Use `gh api` with the managed placeholder for API calls.
3. Independently verify each branch's SHA and expected change on GitHub.
   Check the PR number, head and base, and the comment link on the correct issue.

Stop on uncertain writes. Reconcile without retrying. Omit credentials
from evidence. Verify cleanup of only this run's resources.
Check [Actions downloads](sandbox-github-actions.md) separately.

The former direct `repository-credentials-installed` lane has been removed.

Use the maintained [QA matrix](ci/qa-advisory.md) for an authorized installed
Agent's real Git exact-ref journey. It requires an authorized disposable repository
and independent provider readback. Verify that the granted branch points to the
expected commit, that the push outside the granted branch was refused, and that
credential disposal and cleanup succeeded. Its
`git-only` grant opens no pull request. A direct container command or ready Pod
does not prove an Agent model turn.

Separately, use the [installed prepared Git qualification](#verify-prepared-native-git)
for the real installation with controlled Git and model peers, bound to the selected
source and image digests. That qualification does not prove live GitHub access;
QA evidence does not replace its release qualification. Removing the old lane adds
no new live proof.

## Record each evidence boundary

Record the source commit, selected test and pass/fail/skip counts, artifact and
image IDs where applicable, and cleanup results. A skip is not a pass. Source,
packaged artifacts, controlled provider, separate containers, installed Agent,
and live provider results establish different things; do not substitute one for
another. Historical results apply to the artifacts that produced them.

The native package excludes App signing and token issuance. Its detached package
checks cover prepared configuration, session admission and draft receipt
readback with controlled Worker and GitHub replies.
The prepared native workflow is verified in
`tests/integration/postgres-prepared-repository-git-broker.test.ts`, including
exact-ref enforcement, draft creation, response loss and no replay. That suite
requires real PostgreSQL; package checks and simulated providers do not replace it.

## Verify Gitea selection

Run `node --test tests/conformance/gitea-repository-policy.test.ts tests/integration/sandbox-driver-startup-validation.test.ts tests/integration/repository-credentials-admission.test.mjs`.
These tests use local registries. They check startup limits, authorized discovery,
selection, and refusal before deployment creates a revision. They need no live
Gitea token. The [implementation plan](../../specs/plans/20261130-gitea-repository-driver.md)
tracks the separate proof required for credential delivery.
