---
created: 2026-09-09
updated: "2026-12-02 16:13"
last_updated_session: "authoring-run/f41ca9d0-f2be-41a1-bb41-499507f6bdd9"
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
  G -->|yes| K{"Scheduled k3d Model Runtime without overrides?"}
  K -->|no| P["Prepare owned resources"]
  K -->|yes| R{"Producer result"}
  R -->|valid upload metadata| V["Provision, verify and load"]
  R -->|confirmed absence| B["Build locally"]
  R -->|ambiguous| X["Fail lane"]
  V -->|failure| C["Run cleanup"]
  V -->|success| T
  B -->|success| T
  B -->|failure| C
  P --> T["Hand outputs to runner"]
```

## Execution Trace

### 2. Prepare resources under the job owner

Static Checks restores the documentation pnpm store and saves misses after
Pagefind succeeds; Baseline and browser part 1 only restore it. Keys include OS,
architecture, Node.js, pnpm and lockfile hash; prefix matches can cross lockfiles.
Frozen installation fetches missing packages.

First Agent Smoke and `run-ci-lane` restore yq, k3d and kubectl outside `PATH`.
`scripts/ci/setup-tools.sh` selects platform checksums;
`scripts/ci/download-pinned.sh` verifies bytes in private staging before atomic
0755 publication. Missing or corrupt entries trigger pinned downloads; cache
outages do not fail setup. PostgreSQL, image and Kubernetes profiles share
platform- and installer-keyed caches. Direct callers can reuse verified bytes.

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

The PR advisory OpenShell job uses Ubuntu 24.04 for Landlock and selects packaged Google Chrome through `OCC_TEST_BROWSER_EXECUTABLE`. The OpenShell manifest lists this optional input so test children receive it. Before image builds, `scripts/ci/setup-tools.sh:install_browser_dependencies` checks a headless sandboxed renderer and logs its version; errors fail setup. The browser inherits only `PATH`, with private `HOME` and `TMPDIR`. Ubuntu’s existing AppArmor profile permits its user namespaces. Without an override, Playwright uses its default headless shell.

`scripts/ci/prepare-inputs.ts` rejects malformed manifest preparation objects
and policy flags at load time. `runPreparationCli` dispatches lane and file
requests from `prepare.ts`. Lane and file preparation validate selected
OpenShell credentials and optional Gateway/Agent image pairs before locking or
creating state. The CLI validates environment names and rejects CR/LF values
before appending any assignment. It excludes `NODE_OPTIONS`.

`scripts/ci/image-build-cache.ts:imageBuildArgs` restores read-only caches, including
`k3d-otel`. `prepareLane` primes selected `sourceBuildFiles`;
each OpenShell lane builds its stack. Tests inherit builder and epoch,
not cache credentials; installers still build source.
`openshell-build-inputs` resolves the `integration-main` controller base.
`scripts/ci/warm-image-cache.ts` validates the base before Buildx setup, then
builds the controller and runtime concurrently. Required export errors propagate
after both builds settle. Standalone exports are best effort.
The workflow requires a retained runtime tag and successful cleanup before
OpenShell admission for the same source SHA. Queued writers can run out of
commit order. `imageCacheObservation` counts distinct steps and cache imports;
import lines alone cannot establish cache hits. Loads may reuse probes.

Images, First Agent Smoke, Docker Model Runtime, scheduled k3d Model Runtime,
Gateway Routing and Production TUI fetch artifacts by repository/run/ID
with `actions: read`. `loadRuntimeArtifact` verifies archive, source/run/attempt,
platform, OCI digests and loaded image. Docker IDs can equal config digests.

In `.github/workflows/full-integration-execution.yml`, k3d Model Runtime
can reuse the producer on attempt one of scheduled full runs on official main.
Either image override selects an independent job. Manual and release runs
also stay independent. The aggregate expects exactly the selected route
and treats competing routes as missing evidence.

`scripts/ci/runtime-artifact.ts:verifyScheduledK3dSelection` checks the image
snapshot. Without overrides the scheduled job waits for the producer. Local
fallback requires empty ID, digest, SHA, run and attempt plus either a skipped
producer without upload status or a failed producer with upload skipped.
Ambiguous uploads fail.

After metadata checks, preparation starts k3d and PostgreSQL.
`scripts/ci/prepare.ts:buildRuntimeImages` queues the controller build,
verifies and converts the runtime archive, then journals the tag before
Docker load. A failed final tag or deadline check withdraws the claim.
After dispatch, cleanup covers partial loads. Import errors fail the lane.
Controller preparation follows a successful load. Both runtime roles must
share the loaded image and imported reference. Each node must match the
verified config.

Docker Model Runtime requires an ID on producer success and builds locally
on failure or skip. Local import cancellation starts three minutes before the lane deadline.
Gateway Routing and default TUI share that deadline. Full and focused consumers
wait before controller preparation and import. Consumers reject incomplete
`integration-main` pair snapshots, mode or ID before setup. Explicit focused pairs skip the producer.
Gateway inputs or upgrade candidates with artifacts fail before allocation.

Preparation rejects alternate artifact sources and import fallback, sets aliases
and journals ownership privately under `RUNNER_TEMP` before tagging or import.
Startup skips Buildx. Packaging and source builds retain it. Envoy and seccomp
stay separate. Smoke verifies compressed and uncompressed layer digests in
`prepareRuntimeArtifactLayout`. Buildx builds its trust layer from the verified platform manifest digest.

`scripts/ci/prepare-command.ts:execFile` drains both streams. Cluster creation
uses supervised process groups for signals. Database tests use the limited
application role on migrated databases. Agent revisions copy migrated templates
(`prepareFile({ template })`). Failure and Kubernetes names satisfy admission guards.

Ordinary k3d requires loopback and digest-pinned K3s 1.35. OpenShell pins separately.
`scripts/ci/k3d-image-admission.ts:registerImageInK3d` checks external digests
and platform. Each node must report the owned containerd manifest digest
and matching CRI digest entry with `pinned: true` against garbage collection.
Manual imports are excluded.

TUI upgrades require four controller/runtime digests before allocation.
Preparation imports them, rejects candidates matching baselines and records
both identities. Files verify selection and use imported references. Otherwise
preparation builds the controller and imports or builds the runtime.
Cleanup checks k3d inventory around deletion, then Docker containers, networks
and volumes. Invalid inventory or possible survivors retain state.

The retired CLI-only installed repository lane is absent from the manifest:
`assertLane` rejects it before allocation; its preparation below is unreachable.

`scripts/ci/prepare.ts:retainRuntimeProvenance` compares platform-selected host
and CRI config digests. `scripts/ci/runtime-provenance.ts:readImageCodexProvenance`
reads bounded metadata; results and diagnostics retain only their preparation's evidence.
Missing metadata records `unavailable`; image policy is unchanged.
Extraction journals IDs before removal. Cleanup removes containers and anonymous volumes. Journal and cleanup errors fail preparation; unresolved resources retain receipts.

`scripts/ci/prepare-postgres.ts:ensurePostgresServer` journals exclusive bootstrap-directory
and SQL-copy ownership. It refuses existing paths and retires failed directory
records. Its container-readable `migrations/init-local.sql` copy is selected by
`OPENCLAW_CI_POSTGRES_INIT_SQL`.

Docker assigns the loopback port. Preparation rejects missing, non-loopback and
`55432` mappings before connecting. Failed discovery retains pending `0` and
prevents database preparation. Mixed fixture lanes start PostgreSQL before k3d.
Model lanes start k3d first and attach PostgreSQL before port discovery: Docker
can reassign automatic ports on attachment. Tests retain that attachment;
reverse-order cleanup removes PostgreSQL first.

`scripts/ci/cleanup.ts:cleanupComposePostgres` validates the directory against state.
Unconfirmed ownership preserves contents/state. Directory confirmation alone permits
empty-directory removal; confirmed SQL is removed after Compose teardown. Unexpected
contents or teardown failure retain state. Subnet exhaustion preserves the original
error and planned resource and prints [owned cleanup](../../testing/postgresql.md#subnet-pool-exhaustion).

`scripts/ci/prepare.ts:readState` rejects malformed lane, selected-file, env, and defaults fields; owners validate resources.
`prepareLane` atomically publishes without replacement; `prepareFile` registers fresh children. Cleanup verifies files, identity, lane, and path. Worker death remains recoverable; mismatches, symlinks, and failures preserve journals and parent references.

For hosted QA, `scripts/ci/qa-matrix-credentials.mjs` reads the selected
reviewed registry file only when a repository scenario is selected. It copies
that metadata, the selected private App key and approved endpoint CIDRs into one
private input directory under `RUNNER_TEMP`. Both fixtures pass that directory to
the repository consumer and independent App-backed observer. The observer mints
short-lived tokens for the selected repository; its credentials stay outside
Agents. It checks run ownership before closing a pull request or deleting a branch
with an exact-SHA lease. Invalid file input or an isolated target mismatch fails
before the runner receives credential paths.

Hosted `qa-matrix` records tagged or digest-pinned references and IDs privately
before tests (`scripts/ci/lane-images.ts:imageInventory`). Workstations and
failed snapshots lack a baseline. `restoreLaneImages` targets only launcher
patterns. It tries to restore changed or missing baseline tags and remove new matches.
Failed initial cleanup inventory skips both. Failed final inventory reports
`added`, `changed` and `missing` as null. Inventory and tag failures warn.
Returned resources leave state. Invalid ownership or state fails cleanup.
These observations cannot confirm runner acceptance of a shared-store commit.

Each Kubernetes fixture lane uses a server and worker with a shared local-path
mount. Preparation validates the server's route source to the worker Pod CIDR and
exports its `/32` as `OCC_TEST_KUBERNETES_PLUGIN_STATUS_PROXY_CIDRS`. It verifies
the imported digest alias on both nodes. A DaemonSet keeps the image active on both
nodes until cluster cleanup and exposes no Service. The status suite schedules the
runtime on the worker to test proxy ingress across nodes.

`scripts/ci/k3d-fixture-storage.ts:buildFixtureImage` separates engine probing
(default 30s) from building (30 minutes). Each keeps its cap and reserves test
time against any valid remaining deadline. Invalid timers fail. Exhaustion
names the blocked stage. POSIX timeouts target the owned group including
descendants. `scripts/ci/cleanup-command.ts` anchors its ID through the final
signal even on SIGINT. Group signaling ends with supervisor exit. Windows
targets the child.

Build failures summarize up to eight numbered FROM, RUN or COPY steps and
completion states across both streams, using the last 32,768 characters of
each. The summary omits arguments, container output and arbitrary errors.
It cannot locate a stall. Timeouts preserve stage and cause. Cleanup owns
the journaled tag before building. Only success marks it ready.

Preparation checks the storage controller before fixture setup, then restarts it
after image registration and requires the replacement to become ready before
publishing test inputs. Per-file cleanup repeats the health check while preserving
database cleanup. Failures report the last 30 lines of storage-controller logs, Pod scheduling
conditions, and node pressure/taints outside the sanitized test reporter; they do
not include tenant workloads or complete Pod specifications.

The runtime image recipe pins compatible OpenClaw, Codex-plugin and Slack-plugin releases together with the Codex app-server version required by the plugin. Image startup smoke verifies fresh-home plugin loading, actual app-server initialization, and nested Codex home ownership for generated images and credential files before credentialed tests. Routing additionally requires the Gateway identity-scope contract; embedded continuity requires outgoing media to remain visible through history and artifact APIs across Pod replacement. Image builds alone prove none of these outcomes.

`scripts/ci/image-build-cache.ts:reuseEngineImage` uses BuildKit's scalar
SHA-256 config digest to inspect the engine. A failed reuse probe falls back to
the build. In CI, both share the remaining `CI_RUNNER_DEADLINE_MS` budget,
reserving three minutes for preparation and tests. Exhaustion reports `Image
build out of lane time`, starts no further build, and leaves owned-tag removal to
job cleanup. Local runs and main's cache warmer have no lane deadline. The warmer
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

- 2026-12-02 16:13: Trace scheduled k3d runtime reuse and condense image preparation. (authoring-run/f41ca9d0-f2be-41a1-bb41-499507f6bdd9 - 87f69b864992a7f04c18c87bdfc17098a0d2f7e4)

- 2026-11-19 23:19: Stop queued logging pulls after failure. (authoring-run/b428bcb4-c4a3-4e68-b09d-cb10d3b8fc60 - d271eef41c4169a072750dca326fd4a00d19da00)

- 2026-11-19 18:56: Restore stock-Node image build budgets after removing Node compilation. (01a1f528-3827-7cb0-9d72-19b91cbb6f69 - 32662b9d2)

- 2026-11-18 03:52: Validate journals. (authoring-run/96d31457-49fb-4427-a877-88398bb619ab - a56c941614457b172727092dcc1c25e43496fd16)

- 2026-11-18 03:26: Point preparation callers to the TypeScript command. (authoring-run/ac86eb9c-8f66-4c1a-b92a-ec70193e5fd5 - f5ac2329754d41a36a6cc47950cd3a95eae1ebfc)

- 2026-11-18 02:08: Reject malformed preparation policy and preserve cleanup ownership. (authoring-run/3d960c94-5e42-4c7d-9cff-d0eb63beceb4 - 886eacfe0fce0e18c03a0f01d5f8dc9476efdfc2)
- 2026-11-18 01:27: Trace input admission and dispatch. (authoring-run/e8f2d1a8-8c76-495f-a77d-cfae21e183ef - 86c25391636e35f3d4bbdc88e2acd52e03aaa7a7)
