---
created: "2026-11-18"
updated: "2026-12-06"
last_updated_session: "authoring-run/f700ba69-a99d-4738-8724-15f9b53fafd5"
---

# Run the Strands Box companion

## Overview

Compute prepares a Strands Box Harness for each dedicated Kubernetes Codex Agent revision. Both launchers use the pinned listener certificate for readiness and Gateway connections.

## Entry Points

Configure [Kubernetes Compute and the Strands Box Driver](../reference/drivers/strands-box.md) before deploying. Compute passes the revision, namespace and workload requirements to the Driver in [`apps/controller/src/drivers/compute/kubernetes/harness/runtime.ts:SandboxHarnessRuntime.prepare`](../../apps/controller/src/drivers/compute/kubernetes/harness/runtime.ts).

Build the provider layer from [its Dockerfile](../../deploy/runtime/strands-box/Dockerfile) for the target OCE runtime architecture. Supply reviewed `strands-box`, `strands-box-sock-alias` and `strands-box-contain-trampoline` binaries, matching modules in `bridge/`, and build arguments `OCE_RUNTIME_IMAGE` and `STRANDS_BOX_SOURCE_REVISION`. The image runs as `node`.

## Flow

Endpoint discovery can precede workload readiness.

```mermaid
graph TD
  A["Driver looks up the<br/>listener receipt"] -->|Exists| B["Check the saved pin<br/>against the Deployment"]
  A -->|Absent| C["Check Pod ownership<br/>and initializer status"]
  C -->|Starting| D["Worker defers startup"]
  C -->|Valid certificate| E["Pin Deployment, Pod<br/>and certificate"]
  C -->|Invalid identity| F["Refuse discovery"]
  B -->|Mismatch| F
  B -->|Match| G["Return the endpoint<br/>and pinned certificate"]
  E --> G
```

## Execution Trace

### 1. Prepare the revision

[`apps/controller/src/drivers/sandbox/strands-box/driver.ts:provisionHarness`](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts) creates the revision’s resources or [checks the existing Deployment and refreshes its endpoint policy](#resource-adoption-and-endpoint-refresh).

### 2. Connect the supervisor to Box

[`deploy/runtime/strands-box/supervisor.mjs:serveHarness`](../../deploy/runtime/strands-box/supervisor.mjs) serves both listeners. The [default receiver](#default-receiver-startup-and-transport) uses the Box process's standard streams. The [stock launcher](#stock-launcher) connects over a private socket after the Driver pins the certificate.

### 3. Check readiness

[`apps/controller/src/drivers/sandbox/strands-box/driver.ts:harnessStatus`](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts) sends the authenticated readiness request to the diagnostic listener over pinned TLS. Compute checks that the Harness still reports `serving` before activation. See [Kubernetes startup convergence](#kubernetes-startup-convergence) for pending, failed and lost executions.

## Default receiver startup and transport

1. The supervisor reads the mounted manifest and runs Box with `/etc/strands-box/box.toml`. [outer.mjs](../../deploy/runtime/strands-box/outer.mjs) owns the child lifetime. Box supplies the private PID namespace. Its standard input and output carry framed channel messages. Child logs go to standard error.
2. The contained [bootstrap](../../deploy/runtime/strands-box/inner.mjs) opens the projected files named by `secretEnvironment` and starts the admitted `command` in `workspace`. Model credentials belong to that process. Keep their values out of the manifest and Box configuration.
3. The [listener initializer](../../deploy/runtime/strands-box/initialize-listener.mjs) creates a certificate for the Pod. The Gateway and worker verify the admitted certificate before sending credentials. The [supervisor](../../deploy/runtime/strands-box/supervisor.mjs) validates the revision bearer before passing native traffic to the contained process. The diagnostic listener accepts the revision readiness request and cannot upgrade to a native session. The [handshake](../../deploy/runtime/strands-box/handshake.mjs) checks native initialization. Readiness retains capacity when session channels are full.
4. The contained proxy forwards the configured Gateway address over the private stream. Other destinations use Box's policy proxy. If a client disconnects or a write fails while the [contained proxy](../../deploy/runtime/strands-box/inner.mjs) opens a connection, it closes that channel. Both ends reserve space to send a close or abort after queued data, so other channels can continue. If that reserve runs out or a terminal write fails or stalls for 30 seconds, the shared transport stops. A normal EOF lets the destination finish its queued writes.

On both listeners, the supervisor closes a connection if its TLS handshake has not completed within five seconds of TCP acceptance. On close, timeout or shutdown, the supervisor cancels the deadline and releases the pending socket. Established sessions remain open after the handshake deadline. For diagnostic and rejection replies, the supervisor closes the socket after the response flushes or after one second.

## Stock launcher

The [opt-in preview](../reference/drivers/strands-box.md#stock-launcher-preview)
uses unmodified Box v0.3.3. Both launchers set `EXPERIMENTAL_LINUX_SUPPORT=TRUE`.
Kubernetes supplies the model key to the trusted launcher, which passes it to Box.
The Agent and its children run inside Box in the same container. They must be
unable to read the key from either process. The workspace node connects to the
Gateway. The Agent has no Gateway tunnel and reaches OpenAI through Box.

Verify the [Linux archive](https://github.com/strands-agents/box/releases/tag/v0.3.3)
and extracted binaries before building.

| Architecture | Artifact                         | SHA-256                                                            |
| ------------ | -------------------------------- | ------------------------------------------------------------------ |
| `arm64`      | `box-v0.3.3-linux-arm64.tar.gz`  | `a36fd2509929d4732ca0f8f91676b8b342517e9fe8c54e018dd6af0d2c437bd0` |
| `arm64`      | `box` (supply as `strands-box`)  | `1f8093dc66e89c1c5dbb972429ae57c2b2a219d5a62c3cb721fe136d23a8d6c6` |
| `arm64`      | `strands-box-contain-trampoline` | `f9fdcb0f0388ce19d2fccba2fa142004c684afc5e2bdae998baf84eaa3f7a7be` |
| `arm64`      | `strands-box-sock-alias`         | `a5c41441fb5d79e7c84e0b1e71bb6c7fe4b70ead6e4ec1574c20d37e14904fe6` |
| `amd64`      | `box-v0.3.3-linux-x86_64.tar.gz` | `ad8ded47cfd1239f622ec4e9d66ecef64ec9a9317bd85c6a89c1b012e9c6c4b0` |
| `amd64`      | `box` (supply as `strands-box`)  | `aa42701f30225f856cdec172e2977315adab5b84f3548f6e590381d70c5bcdf3` |
| `amd64`      | `strands-box-contain-trampoline` | `1360d73dd4de035765cbc719867a20a474d4d328d9300425e627bd5abbc7c159` |
| `amd64`      | `strands-box-sock-alias`         | `768298a2d285413dec6181efe965c28c84f79ad887cfe59e721a81c17e5c0465` |

Keep the unchanged `oce-strands-box-v0.3.1` AppArmor and seccomp profiles and
RuntimeClass guard. Before using v0.3.3, verify profile enforcement, restored
procfs masks and the required matching listener certificate receipt. Qualify the
Agent and a child process as described below. Artifacts alone are insufficient.

**Use an isolated cluster.** The `oce-strands-box` RuntimeClass requires a
Pod Security exemption. An exemption skips every Pod Security check for that
class across the cluster. Keep tenant labels Restricted. A separate validating
policy must remain in force for the full lifetime of the exemption.

1. Pin the provider image by digest and verify the Box release binaries.
   Select `kubernetes.io/arch: arm64` or `kubernetes.io/arch: amd64` to match
   the companion image architecture and node-qualified seccomp profile. Restrict
   scheduling to reviewed nodes. Install the
   [node profiles](../../deploy/runtime/strands-box/profiles/README.md) in enforce mode.
   The seccomp generator requires the OCI Linux specification from an ordinary
   Restricted container using the reviewed containerd defaults.
2. Install the [admission policy and deny binding](../../deploy/runtime/strands-box/admission/render.mjs)
   for the target Kubernetes namespace name, exact image, and ReplicaSet
   controller ServiceAccount. Pass the Kubernetes `request.namespace` value
   (the OCE-managed `oce-<15-hex>` name or a pre-created Restricted Kubernetes
   namespace registered via `existingNamespace`), not the OCE Namespace display
   name. Match that name and apply the required Compute settings in the
   [Stock launcher preview](../reference/drivers/strands-box.md#stock-launcher-preview)
   configuration. Verify policy status before installing the class and its
   exemption. Only trusted operators may change policy, bindings, the class or
   node profiles. Keep workload templates, configuration, Secrets and exec or
   attach access exclusive to trusted operators and OCE. Exclude untrusted
   mutating webhooks. The Pod creator check identifies the controller, not the
   Deployment author.
3. Check [admission](../../deploy/runtime/strands-box/admission/check.mjs)
   against the generated Deployment. The lab uses the
   `kube-system:replicaset-controller` ServiceAccount. Compare sensitive path access inside Box
   and in a child process with a Restricted container on the same node.
   Use a disposable value. Confirm the launcher passes it to Box and that neither
   the Agent nor its child can recover it from either process, including after
   deletion of the launcher’s JavaScript environment entry. Verify a Box
   request succeeds.
   Repeat qualification after Box, node or runtime upgrades.
4. Stop the Agent and confirm its Pods are gone before teardown. Remove the
   exemption before removing the guard. Deleting the policy or binding first
   removes protection even with `failurePolicy: Fail`.

Box uses private Linux namespaces. The launcher masks sensitive procfs entries
with empty mounts. Startup checks masks and profile enforcement. No application
sandbox is required. The model key stays fixed after startup.

The [supervisor](../../deploy/runtime/strands-box/outer.mjs) registers `SIGTERM`
and `SIGINT` handlers before [waiting for the launcher](../../deploy/runtime/strands-box/stock-launch-transport.mjs).
It allows 180 seconds for the pinned certificate receipt. A mismatch blocks
launch. The launcher then has 60 seconds to connect to the private Harness socket.

During either wait, these signals cancel receipt polling or
close the listener and clear its timer. The supervisor closes any accepted
socket and exits with status 0 without starting the Harness.

On either signal, the [launcher](../../deploy/runtime/strands-box/stock-launch.mjs)
stops the version probe and awaits its exit, or cancels its connection attempt.
In either case it skips Box startup. After launch it forwards shutdown to Box.
Loss of supervision ends the workload.

### Managed Source startup

In [staged mode](../reference/drivers/strands-box.md#use-a-managed-openai-source),
only the trusted launcher mounts credentials. Over pinned TLS it reports Source
versions, policy and config hashes, and a challenge. The Worker verifies the
challenge and model key by HMAC with a fresh Secret key. Neither the proof nor
the key enters the release ConfigMap. Verify procfs masks separately.

For new material or first release, the [Worker](../../apps/controller/src/worker.ts)
waits for the handoff to commit, then commits a separate authority check before
SDK discovery. A rollback blocks the write. After authentication, the Worker
checks authority again as the Driver starts the POST. The Driver checks
ownership and the verified expiry without rereading Source values. Expiry yields
`CREDENTIAL_ACTIVATION_PENDING`. Static credentials have no deadline. Convergence
normally times out in 15 minutes.

Credential Proxy verifies stored material after a lost reply. Sandbox can adopt a
matching release after expiry. Replacement launchers reject it. A [late release](https://github.com/openclaw/openclaw-enterprise/pull/8211)
can still start a held Agent after Stop. Replace the seed by stopping and redeploying.
Confirm Pod and credential removal before settling withdrawal.

### Git renewal after release

TokenService saves replacements before the Proxy updates the refresh Secret.
Worker custody checks bracket the read and compare version, value and expiry.
The local issuer checks expiry before use. Pending delivery or concurrent rotation
allows retry next pass. Pending defers DNS refresh, retains the revision and
grants no access. Persistent mismatches fail. Stop and withdrawal are unchanged.

Before writing `-refresh`, [`assertRenewalAuthorized`](../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts)
runs `renewalAuthorizer` ([`installTokenServiceDriver`](../../apps/controller/src/composition/token-service.ts)),
verifying driver selection, active revision state, binding snapshots, Git routes, and
revision-wide pending credential or finite repository withdrawals. Live IAM
`credential_source:operate` is checked only for the pushed Source, so losing `operate`
on an unrelated Source does not block another Source's renewal without a pending withdrawal.

After launcher release, an unexpired OAuth token awaiting delivery is `pending`.
A refresh entry matching custody can still report `ready`, while the daemon checks
expiry on use. The Proxy rereads the Secret once only when the observed token has
expired and custody reports a different version. Only a different, unexpired entry
for that Source defers `CREDENTIAL_SOURCE_VERSION_CHANGED`; it stays `pending`
until a later pass verifies the replacement against custody before reporting `ready`.
An absent first Secret can be pending; an existing Secret without `tokens.json` fails.

[`credsd`](../../deploy/runtime/strands-box/stock-credsd.mjs) closes the socket if
buffered bytes plus the incoming chunk exceed 64 KiB. It checks before splitting
lines and decoding UTF-8. Initial and refreshed tokens must contain 1–4096
printable ASCII characters without spaces and must not start with `strands_box_`.

Each rotating lookup reads `-refresh`. Git and draft requests share Source state.
After rotation, expired, missing or malformed projections return `REAUTH_REQUIRED`.
The daemon rejects superseded versions but cannot order unseen versions or revoke
cached tokens. It caps `expires_at` at 30 seconds or token expiry, whichever comes
first. Box can pick up a projected replacement on its next lookup.

## Kubernetes startup convergence

Before you deploy a controller that reports `gateway-state-lock` from
`workspace-node`, rebuild the companion with the matching bridge modules.
Pin its digest in `drivers.compute.configuration.images.agent` before or with
the controller update, then redeploy affected Agents. An older companion
rejects this check before it opens the diagnostic listener.

[Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts) requests the Harness endpoint, then reads its status. The [Sandbox Driver](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts) records the Deployment UID, Pod UID and pinned certificate in an owned, immutable listener receipt. Endpoint discovery keeps the original certificate pinned across Pod replacement.

Compute reports `running` only when the recorded Pod is the sole match and has one `Ready=True` condition. The TLS supervisor (`agent`) must be running on its first start. If the Pod has a separate Box launcher (`box-workload`), that container must also be running on its first start. A missing pinned Pod, a replacement Deployment or a confirmed exit of either process means the execution is `lost`. Compute checks for exit even during `Pending`. Failed reads and ambiguous observations return `unknown`. If the [Sandbox observer](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts) cannot initialize its Kubernetes client, the next observation retries setup. Successful setup reuses the client.

Before the first receipt exists, startup is pending only for an empty Pod list or one revision-labelled Pod with a valid UID, no deletion request and a verified controller chain through its ReplicaSet to the expected Deployment. Its phase must be absent, `Pending` or `Running`. The initializer must be absent, running, or waiting with no reason, `ContainerCreating` or `PodInitializing`. A terminal Pod cannot establish the first pin. Neither can a Pod whose supervisor or separate Box launcher has exited or restarted. After initializer success, discovery can pin the certificate while these containers are waiting to start or before their statuses appear.

Pending startup raises `TransientDependencyError` without creating a receipt or granting readiness. A successful initializer must provide a certificate matching the Pod UID and both Service hostnames, with a valid self-signature and non-CA status. Ownership, state and certificate failures refuse discovery. Endpoint preparation spends an attempt on these refusals. The later status read also treats `DependencyUnavailableError` as transient.

The [Worker](../../apps/controller/src/worker.ts) defers pending startup, and the [PostgreSQL queue](../../packages/occ/src/state/postgres-work-queue.ts) restores the attempt. The [deadline](../reference/controller/reconciliation.md#deferred-namespace-and-agent-convergence) defaults to 15 minutes from operation creation. Startup still pending at the deadline fails with `SANDBOX_GATEWAY_UNAVAILABLE`. The [status tests](../../tests/conformance/strands-box-status.test.ts) cover refusals.

## Resource adoption and endpoint refresh

Before creating a Deployment, the [Sandbox Driver](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts) verifies resource names, kind, namespace, owner, Agent, revision, input hash and deletion state across read or created resources (including existing objects after create conflicts). ConfigMaps must be immutable and match rendered files without extra binary data.

The Driver normalizes the live NetworkPolicy to its [wire representation](../../apps/controller/src/drivers/kubernetes/network-policy.ts) and matches selector, policy types, ingress and static egress to the [rendered policy](../../apps/controller/src/drivers/sandbox/strands-box/resources.ts). Endpoint rules must use IPv4 `/32` or IPv6 `/128` addresses and approved TCP ports. It updates stale endpoint rules using UID and `resourceVersion` and verifies the full returned spec. See [adoption tests](../../tests/conformance/strands-box-adoption.test.ts).

On existing Deployments, it checks metadata, refreshes network policy and verifies the diagnostic Service without re-rendering the ConfigMap or comparing the full Pod template. Separate API responses mean concurrent writes or extra policies can still apply between checks; refusals preserve existing workloads and stored mutations.

## Inspect standalone Git routes

Installed stock Agents require `allowRepositoryAccess: true` in `agentGrants`. Dedicated-key mode
refuses Git grants. Admission adds eligible pull request creation only when the
Agent endpoint `api.github.com:443` is configured. See [GitHub repository
access](../reference/drivers/strands-box.md#repository-access-and-direct-api-sources).
To inspect standalone Box files, run
[`render-strands-box-git.ts`](../../scripts/render-strands-box-git.ts) from the repository root.

```sh
node scripts/render-strands-box-git.ts policy.json delegation.json layout.json
```

Supply three nonsecret inputs.

- `policy.json` supplies the saved Strands `SandboxPolicySnapshot` with empty defaults
  and additions and canonical `repositoryNetworkPolicy`. API grants are unsupported.
- `delegation.json` sets `subject` to `"agent"` and supplies the Installation's
  `repositoryNetworkPolicyCeiling`, which the command checks locally. Operator
  authorization covers the Agent and its children.
- `layout.json` supplies `name`, `workspace`, a `command` array with one absolute
  executable, and `read`, `write` and `exec` path arrays.

The command prints JSON `box.toml` and `policy.dw` for HTTPS Git at
`github.com:443` using `credsd://github` Basic auth. It starts no workload, issues
no credential and changes no revision. Verify mounts and links cannot reach
`/etc/strands-box`, `/run/strands-box` or the issuer socket before launch.

Read and write permit `GET /{owner}/{repo}.git/info/refs`. The query selects the
service. Box matches the path. Read permits POST `git-upload-pack` and write adds
POST `git-receive-pack` for all refs.
Configure branch and repository rules at the Git host.

## Debugging and Verification

Check transport, cancellation and framing.

```sh
node --test tests/conformance/strands-box-transport.test.ts \
  tests/conformance/strands-box-runtime-guards.test.ts
```

For stalled startup, check the native handshake, child exit and projected files.
HTTP 401 on the native listener indicates invalid or missing transport credentials.
Inspect revision and Pod status. Keep bearer headers and Secret values out of logs.

## Related docs

- [Harness execution topology](harness-execution-topology.md) follows the handoff to Compute and the Gateway.
- [Strands Box configuration](../reference/drivers/strands-box.md) covers the prerequisites for each launcher.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-06 06:23: Keep startup cancellation and staged dispatch checks together. (authoring-run/f700ba69-a99d-4738-8724-15f9b53fafd5 - 6bc394b899ed056b4390c4d302a4dae29930aaeb)
- 2026-12-06 01:22: Explain startup cancellation and credential limits (authoring-run/44368e55-3c0c-4437-b2bc-ff8b1448e9e0 - db47e03a14009e9f130e3c21e6282731c7176f23)
- 2026-12-04 23:27: Document the enclosing Worker commit required before fresh Box SDK preparation. (authoring-run/f2d881ba-639a-4942-a0f8-c589804968b2 - 242fc27b89d9f87b629bee77b8f5916ed0371dcc)
- 2026-12-04 21:32: Document staged Box dispatch checks and the remaining release condition. (authoring-run/8e8cc703-1bba-4379-b538-c7aa1153dbfb - 30f9db8f151eb15bcab682c414e7dcd707abb132)
- 2026-12-03 07:05: Describe optional GitHub API admission for Git deployments (authoring-run/4611a532-4905-48ed-9509-769ac8105948 - 17858f33e3071486ef9fc085c7736e7902e80925)

Earlier entries are preserved in [Strands Box companion documentation history](strands-box-companion/history.md).
