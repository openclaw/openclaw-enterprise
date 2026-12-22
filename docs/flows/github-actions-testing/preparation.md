---
created: 2026-09-09
updated: "2026-12-17 17:19"
last_updated_session: "authoring-run/b6701496-bccb-45d2-a423-39a328ae63ab"
---

# CI resource preparation

## Overview

CI prepares lane and file resources before the runner starts selected tests.

## Entry Points

- `scripts/ci/prepare-cli.ts:runPreparationCli`
- `scripts/ci/prepare.ts:prepareFile`

## Flow

```mermaid
graph TD
  A["Action or runner"] --> G{"Inputs valid?"}
  G -->|no| F["Refuse before state"]
  G -->|yes| P["Prepare owned resources"]
  P --> T["Hand outputs to runner"]
```

## Execution Trace

### 2. Prepare resources under the job owner

Static Checks restores the documentation pnpm store and saves misses after
Pagefind succeeds; Baseline and browser part 1 only restore it. Keys include OS,
architecture, Node.js, pnpm and lockfile hash; prefix matches can cross lockfiles.
Frozen installation fetches missing packages.

First Agent Smoke and `run-ci-lane` cache yq, k3d and kubectl outside `PATH`.
`images`, `k3d` and `full` use separate cache keys and share a restore prefix.
`scripts/ci/setup-tools.sh` selects checksums. `scripts/ci/download-pinned.sh`
verifies a private copy before installing each tool atomically with mode 0755.
Setup can reuse a verified local tool or download it if the cache fails.

For packaging and shared-runtime artifact consumers using `run-ci-lane`,
`scripts/ci/setup-registry-transport.sh:verify_skopeo` reuses working `PATH` tools;
packaging requires version 1.13.3. Missing, broken or mismatched tools trigger
APT update and installation from configured repositories with signature checks.
Version probes allow 10 seconds plus 5 seconds before forced termination;
each APT command allows 120 plus 10 seconds, three acquisition retries and
20-second HTTP/HTTPS timeouts. Sudo is non-interactive. Failed updates prevent
installation. APT output and failure status are preserved.
The final probe must pass.

`scripts/ci/image-pull.ts:pullImage` logs each failed attempt's time, timeout
status and up to eight layer states. After a
`docker.io/<path>[:tag]@sha256:<digest>` pull times out, it pulls that digest
once from `mirror.gcr.io`, then retries the original. A failed seed changes
neither the error nor the retries; a stalled one costs up to one attempt
timeout. `ensureK3dCluster` pulls the K3s node image this way before
`k3d cluster create`.

OpenShell jobs skip browser setup and `certutil` only if every selected file
declares `needsBrowser: false` in the suite manifest. New files keep both by
default. The dev-up owner sign-in test needs both.

OpenShell jobs use Ubuntu 24.04 for Landlock. When browser setup runs,
`OCC_TEST_BROWSER_EXECUTABLE` selects packaged Chrome with Ubuntu’s AppArmor
profile. Before image builds, `scripts/ci/setup-tools.sh` checks its sandboxed
renderer and logs the version. Failure stops setup. Chrome inherits only
`PATH` and uses a private temporary home. Without an override, Playwright
installs its headless shell.

`scripts/ci/prepare-inputs.ts` rejects malformed manifest preparation objects
and policy flags at load time. `runPreparationCli` dispatches lane and file
requests from `prepare.ts`. Lane and file preparation validate selected
OpenShell credentials and optional Gateway/Agent image pairs before locking or
creating state. The CLI validates environment names and rejects CR/LF values
before appending any assignment. It excludes `NODE_OPTIONS`.

`scripts/ci/image-build-cache.ts:imageBuildArgs` restores read-only caches, including
`k3d-otel`. With caching, `prepareLane` primes `sourceBuildFiles`; OpenShell lanes and
installers build source. Tests inherit builder and epoch, not cache credentials.
The `podman` profile in `.github/actions/run-ci-lane/action.yml` skips Buildx and cache credentials.

In hosted Podman jobs, `scripts/ci/prepare.ts:prepareLane` builds the runtime
before `dev-up-podman` and `qa-matrix` start the installer unless the job supplies
a runtime image. The installer builds from source and can reuse those layers.
If Podman reports only `Error: creating build container: <id>: image not known`
with a 64-digit lowercase hexadecimal ID, `buildRuntimeImages` logs the error
and repeats the same build once. Both attempts share the original lane deadline
and one cleanup record for the temporary tag. A missing named image, a timeout
or a second failure stops preparation. Cleanup removes the tag after success
or failure.

`scripts/ci/warm-image-cache.ts` validates the `openshell-build-inputs` base
before Buildx. Both parallel builds finish before error reporting.
Standalone exports are optional. OpenShell requires both exports and cleanup
at the same SHA. Only `main` retains a runtime tag. PRs write only to their
merge ref and remove both tags. Queued writes can finish out of order.
`imageCacheObservation` counts distinct steps and imports. Imports cannot
prove hits. Loads may reuse probes.

Images, First Agent Smoke, Docker Model Runtime, Gateway Routing, [selected
Advisory jobs](../../testing/ci.md#measure-qa-advisory-time) and Production TUI
fetch artifacts by repository/run/artifact ID with `actions: read`. Docker Model
Runtime requires an ID on producer success. Otherwise it builds locally.
Local import, Gateway Routing and default Production TUI reserve three minutes.
Runs await the producer before controller preparation and runtime import.
`integration-main` or `integration-qa-pr` supplies the Gateway/Agent pair.
Consumers reject incomplete modes, pairs or artifact IDs before setup.
Focused explicit pairs skip the producer. Artifacts conflict with Gateway inputs
and TUI upgrade candidates before allocation.

`loadRuntimeArtifact` verifies archive, source/run/attempt, platform, OCI
index/manifest/config digests and loaded image. Docker image IDs can equal config digests. `buildRuntimeImages` records ownership before import, rejects
alternate sources and import fallback, and sets aliases. Startup skips Buildx;
Docker packaging and source builds retain it. Envoy and seccomp stay separate.

`prepareRuntimeArtifactLayout` verifies compressed/uncompressed layer digests.
Buildx builds [First Agent Smoke's](../../testing/ci/first-agent-smoke.md#execution)
trust layer from the verified platform manifest digest.

`scripts/ci/prepare-command.ts:execFile` drains both output streams. Cluster
creation uses the cleanup supervisor to hold the process group for signal forwarding.

The CLI records image ownership in private `RUNNER_TEMP` state before tagging
or import. `scripts/ci/cleanup.ts:advisoryJournal` checks the run, attempt, job
and matrix index before execution and cleanup. Database tests use the limited application role and freshly migrated
databases. Agent revision tests copy migrated templates (`prepareFile({ template })`).
Failure and Kubernetes database names satisfy admission guards.

Ordinary k3d lanes require loopback and digest-pinned K3s 1.35. OpenShell has a
separate pin. `scripts/ci/k3d-image-admission.ts:registerImageInK3d` checks external
digests and platform. Imported images get run-owned, manifest-digest references
pinned against garbage collection. Every node must report the containerd digest
and matching CRI digest-list entry with boolean `pinned: true`. Manual imports are excluded.

TUI upgrades require both candidate and baseline controller/runtime digests
before allocation. Preparation imports all four, rejects candidates resolving to
their baselines, and records source and imported identities. File preparation
checks that selection and passes imported references to tests. Otherwise,
preparation builds the controller and imports the selected runtime artifact or
builds source. Failures enter cleanup, which checks k3d inventory before and after
deletion, then matching Docker containers, networks and volumes. Invalid inventory
or possible survivors retain state.

`assertLane` rejects the retired CLI-only repository lane before allocation.

`scripts/ci/prepare.ts:retainRuntimeProvenance` compares platform-selected host
and CRI config digests. `scripts/ci/runtime-provenance.ts:readImageCodexProvenance`
reads bounded metadata; results and diagnostics retain only their preparation's evidence.
Missing metadata records `unavailable`; image policy is unchanged.
Extraction journals IDs before removal. Cleanup removes containers and anonymous volumes. Journal and cleanup errors fail preparation; unresolved resources retain receipts.

`ensurePostgresServer` journals bootstrap ownership, rejects existing paths,
and retires failed records. `OPENCLAW_CI_POSTGRES_INIT_SQL` selects staged SQL.

`compose.postgres.ci.yaml` ignores developer ports. `OPENCLAW_CI_POSTGRES_PORT`
requests `0` (Docker) or empty (Podman). Missing, non-loopback or `55432` mappings
leave port `0` and block setup. Mixed lanes start PostgreSQL first. Model lanes
attach it before discovery because k3d can reassign ports. PostgreSQL cleanup runs first.

`cleanupComposePostgres` uses the journaled port (automatic if pending), including
for retained journals. It removes owned empty directories or, after Compose teardown,
owned SQL. Unconfirmed ownership, unexpected contents or teardown failure retain state.
See [subnet exhaustion and owned cleanup](../../testing/postgresql.md#subnet-pool-exhaustion).

Keycloak OIDC gets the browser executable; QA Matrix gets the Keycloak host port.

`scripts/ci/prepare.ts:readState` validates metadata; owners validate resources.
`prepareLane` publishes without replacement; `prepareFile` registers children.
Cleanup checks files, identity, lane and path. Worker death remains recoverable;
mismatches, symlinks and failures retain journals and parent references.

For hosted QA, `scripts/ci/qa-matrix-credentials.mjs` reads the selected
reviewed registry file only when a repository scenario is selected. It copies
that metadata, the selected private App key and approved endpoint CIDRs into one
private input directory under `RUNNER_TEMP`. Both fixtures pass that directory to
the repository consumer and independent App-backed observer. The observer mints
short-lived tokens for the selected repository; its credentials stay outside
Agents. It checks run ownership before closing a pull request or deleting a branch
with an exact-SHA lease. Invalid file input or an isolated target mismatch fails
before the runner receives credential paths.

Only hosted `qa-matrix` jobs save tagged and digest-pinned references and IDs
in private `lane-images` state via `scripts/ci/lane-images.ts:imageInventory`.
Inventory failure before tests leaves no baseline. At cleanup, a failed initial
inventory prevents changes. Otherwise `restoreLaneImages` restores changed or
missing tags and removes new tags only for QA launcher patterns. Failed final
inventory sets `added`, `changed` and `missing` to `null`. Inventory and tag
errors warn. Cleanup drops returned records but fails on invalid state or
ownership. Results cannot confirm shared-store commits.

Each Kubernetes fixture lane uses a server and worker with a shared local-path
mount. Preparation validates the server's route source to the worker Pod CIDR and
exports its `/32` as `OCC_TEST_KUBERNETES_PLUGIN_STATUS_PROXY_CIDRS`. It verifies
the imported digest alias on both nodes. A DaemonSet keeps the image active on both
nodes until cluster cleanup and exposes no Service. The status suite schedules the
runtime on the worker to test proxy ingress across nodes.

`scripts/ci/k3d-fixture-storage.ts:buildFixtureImage` limits the engine probe
to 30 seconds by default and the fixture build to 30 minutes. Each stage checks the remaining
lane budget minus the test reserve. Caps apply without a deadline. Invalid timers
fail validation. Exhaustion identifies the blocked stage. On POSIX,
`scripts/ci/cleanup-command.ts` holds the owned process group through the last
timeout or cancellation signal, including SIGINT. Signaling stops when the
supervisor exits. Windows terminates only the direct child.

On failure, the last 32,768 characters per stream supply up to eight numbered
FROM, RUN or COPY steps and completion states. The summary excludes arguments,
container output and error text. It cannot establish the stalled step or cause.
Timeouts retain the stage error and cause. Cleanup owns the tag from before
the build. Only success marks it ready.

Preparation checks the storage controller before fixture setup, then restarts it
after image registration and requires the replacement to become ready before
publishing test inputs. Per-file cleanup repeats the health check while preserving
database cleanup. Failures report the last 30 lines of storage-controller logs, Pod scheduling
conditions, and node pressure/taints outside the sanitized test reporter; they do
not include tenant workloads or complete Pod specifications.

The runtime pins compatible OpenClaw, Codex and Slack plugins and the required Codex app-server.
Before credentialed tests, startup checks plugin loading in a fresh home, app-server
initialization and nested Codex ownership of generated images and credentials.
Routing requires Gateway identity scope. Embedded continuity requires history
and artifact APIs to return outgoing media after Pod replacement.

`scripts/ci/image-build-cache.ts:reuseEngineImage` uses BuildKit's scalar
SHA-256 config digest to inspect the engine. A failed reuse probe falls back to
the build. In CI, both share the remaining `CI_RUNNER_DEADLINE_MS` budget,
reserving three minutes for preparation and tests. Exhaustion reports `Image
build out of lane time`, starts no further build, and leaves owned-tag removal to
job cleanup. Local runs and cache warmers have no lane deadline. The warmer
gives each image one shared 20-minute build budget, including any first stage.
Each cache export has a separate 20-minute limit within the 45-minute job.
These are cancellation limits, not expected durations.

For dedicated Codex preparation (and installed repository-credential preparation, once that lane is available again), each owned node supplies its actual `RuntimeDefault` syscall profile from a restricted probe Pod. In the same command path, preparation first verifies that `RuntimeDefault` denies the pinned Codex Bubblewrap sandbox, then preserves that baseline, adds the version-pinned Bubblewrap calls, installs the resulting Localhost profile, verifies its hash and effective OCI policy, and requires actual sandbox execution through the profile. A missing profile must prevent container creation. The selected relative profile path is passed to the live fixture as `runtime.codexSeccompProfile`; only the dedicated Codex container uses it. Node profile files belong to the disposable cluster, and temporary probe resources are cleaned before model tests. The live fixture checks the effective configured model before paid model turns. OpenShell continues to own containment for its provider-created Harness.

`scripts/ci/repository-credentials.ts:prepareRepositoryCredentials` journals each
tag before building it. A valid immutable Docker image ID moves the tag to ready.
The Repository Credentials lane writes the service, client, and qualification IDs
and source commit to a mode-0600 receipt. Production Observability builds the
service for k3d import and verification on each node.

`scripts/ci/prepare.ts:prepareFileWithState` extracts the delivered `gh`
only for manifest consumers, using a networkless, read-only container. It checks
the pinned version before returning the path and cleanup callback. Nonconsumers
return no callback. The standalone CLI refuses consumers before extraction;
the runner owns their callback. Lane cleanup removes journaled image tags.
Invalid images, source commits, or binary versions produce fixed errors.

The suite map owns fixed selection flags, required input names, and the resources each lane needs. Preparation consumes those descriptors instead of maintaining parallel lane lists. External model, ChatGPT and Slack credentials come only from the selected protected environment. Missing selected inputs fail rather than turning the lane into a skipped success.

Routing preparation installs pinned Gateway API, cert-manager v1.18.4, and Envoy
Gateway v1.6.7 controllers and creates a private test CA. It imports immutable
controller and runtime references so OCC can reach Envoy through its ClusterIP
Service.

OpenShell preparation uses digest-pinned K3s v1.36.4, installs matching kubectl
and Agent Sandbox resources, obtains the OpenShell CLI and chart, and imports
gateway, sandbox, and supervisor images. `prepareOpenShellClusterBootstrap` returns
only the pinned node image and kubectl selection; `createK3dPreparation` creates
the cluster without an OCE admission file or API server admission override.
`prepareOpenShell` requires PSA to reject privileged and forbidden-capability Pods
in a restricted probe namespace, then runs a default-runtime smoke Pod. The
privileged probe omits `allowPrivilegeEscalation: false` so core validation does
not reject it before PSA. OCE creates no RuntimeClass or
PSA exemption. The full lane checks filesystem, privilege, and binary-scoped Layer 7
network policy enforcement by the supervisor. The Harness and supervisor receive
neither `SYS_PTRACE` nor `DAC_READ_SEARCH`.

On terminal failure, Logging Collector’s `scripts/ci/prepare.ts:prepareLane`
stops queued pulls, drains active acquisitions and fails without exporting test inputs.
`prepareLaneLogging` starts an owned Collector for JSONL evidence in other lanes.

[Docker setup](../../../.github/actions/setup-test-docker/action.yml) connects the
CLI, Compose and Driver to Docker 29.9.2 at `/var/run/docker.sock` for
`fluentd-write-timeout` in Collector and Docker Model Runtime jobs.
Others keep runner defaults. See [hosted coverage](../../../specs/plans/19-github-actions-test-coverage/delivery-status.md#delivery-status).

The OpenShell test owns management port-forwards throughout the test. Teardown stops the worker, drains forwards, then attempts app, database, namespace and directory cleanup even after an earlier failure. Forward shutdown allows two seconds after `SIGTERM`, then sends `SIGKILL` if necessary and waits two more seconds. Cleanup errors fail the test.

## Debugging and Verification

Preparation errors go to stderr; successful CLI output lists exported names.
See [lane verification](../../testing/ci/run-lanes.md).

## Related docs

- [Parent flow](../github-actions-testing.md).

## Manual Notes

## Changelog

- 2026-12-17 17:19: Isolate PR exports. (authoring-run/b6701496-bccb-45d2-a423-39a328ae63ab - f58e00fbe26d6541a3de35e1b15d242c9c243fc5)

- 2026-12-10 10:45: Identify Advisory image consumers and journal owners. (authoring-run/51acafe2-9b55-4507-887c-98bc9363716a - 820656fa18a7298bec00a72a115567d50ee2995e)

- 2026-12-09 00:41: Document when hosted Podman jobs repeat a runtime build. (authoring-run/ed028a0c-5707-4482-846b-991791f540c3 - b16c3a51c1e6f5e292d109018d57b2a2040bc03d)

- 2026-12-08 19:52: Explain when OpenShell jobs need browser setup. (authoring-run/89831644-7182-46c5-8682-7f0d14de955d - ece8df53ddfe56f41ec4264e5a021ca4e36be9b5)

- 2026-12-08 15:51: Reconcile CI PostgreSQL and Keycloak inputs. (authoring-run/e5aafdeb-cd05-4aca-8f75-8fc082d58cd1 - 00cd0208a70f)

- 2026-12-04 00:50: Document Podman cache exclusion and engine-neutral PostgreSQL port checks.

- 2026-12-03 18:27: Link selection. (authoring-run/10bb176f-6233-426b-b957-bf2ac24232fd - d15276cbe49c96cec687f9f02068a5ec947c3ebb)

- 2026-11-24 23:36: Document CI ports and Keycloak inputs. (authoring-run/2e4d0492-b360-4c65-9f72-ebb69a66d7c6 - 479aefcd311f5f2e7c53691e6f1a19c6d370e424)

- 2026-11-19 23:19: Stop queued logging pulls after failure. (authoring-run/b428bcb4-c4a3-4e68-b09d-cb10d3b8fc60 - d271eef41c4169a072750dca326fd4a00d19da00)

- 2026-11-19 18:56: Restore stock-Node image build budgets after removing Node compilation. (01a1f528-3827-7cb0-9d72-19b91cbb6f69 - 32662b9d2)

- 2026-11-18 03:52: Validate journals. (authoring-run/96d31457-49fb-4427-a877-88398bb619ab - a56c941614457b172727092dcc1c25e43496fd16)

- 2026-11-18 03:26: Point preparation callers to the TypeScript command. (authoring-run/ac86eb9c-8f66-4c1a-b92a-ec70193e5fd5 - f5ac2329754d41a36a6cc47950cd3a95eae1ebfc)

- 2026-11-18 02:08: Reject malformed preparation policy and preserve cleanup ownership. (authoring-run/3d960c94-5e42-4c7d-9cff-d0eb63beceb4 - 886eacfe0fce0e18c03a0f01d5f8dc9476efdfc2)
- 2026-11-18 01:27: Trace input admission and dispatch. (authoring-run/e8f2d1a8-8c76-495f-a77d-cfae21e183ef - 86c25391636e35f3d4bbdc88e2acd52e03aaa7a7)
