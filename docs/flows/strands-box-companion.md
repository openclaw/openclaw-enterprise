---
created: "2026-11-18"
updated: "2026-12-22"
last_updated_session: "authoring-run/446e46e9-3f26-4909-bb50-62a8b89bd205"
---

# Run the Strands Box companion

## Overview

Both launchers pin each Dedicated Codex revision's listener certificate.
Managed stock Box injects credentials on approved HTTPS requests. On other
allowed requests, [the Proxy can forward an opaque placeholder](../reference/drivers/credential-proxy.md#limits).

## Entry Points

[Kubernetes Compute](../reference/drivers/strands-box.md) supplies the revision, namespace and requirements through [`apps/controller/src/drivers/compute/kubernetes/harness/runtime.ts:SandboxHarnessRuntime.prepare`](../../apps/controller/src/drivers/compute/kubernetes/harness/runtime.ts).

[Build the companion](../guides/integrations/build-strands-box-companion.md) with the reviewed Box binaries and matching OCE modules. It runs as `node`.

## Flow

Discovery checks the Harness Service even before workload readiness.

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

[`apps/controller/src/drivers/sandbox/strands-box/driver.ts:harnessStatus`](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts) sends the authenticated readiness request to the diagnostic listener over pinned TLS. Compute checks that the Harness still reports `serving` before activation. [Kubernetes startup convergence](#kubernetes-startup-convergence) covers pending, failed and lost executions.

## Default receiver startup and transport

1. [outer.mjs](../../deploy/runtime/strands-box/outer.mjs) supervises Box using the mounted manifest and `/etc/strands-box/box.toml`. Box provides a private PID namespace, exchanges framed messages on stdin/stdout and logs to stderr.
2. Inside Box, [bootstrap](../../deploy/runtime/strands-box/inner.mjs) reads the projected `secretEnvironment` files and starts the admitted `command` in `workspace`. Keep its model credentials out of the manifest and Box configuration.
3. Gateway and worker verify the [Pod certificate](../../deploy/runtime/strands-box/initialize-listener.mjs) before sending credentials. The [supervisor](../../deploy/runtime/strands-box/supervisor.mjs) checks the revision bearer before forwarding native traffic. Diagnostics reserve readiness capacity even when sessions are full and refuse native upgrades. The [handshake](../../deploy/runtime/strands-box/handshake.mjs) checks native initialization.
4. The [contained proxy](../../deploy/runtime/strands-box/inner.mjs) routes the configured Gateway over the private stream and other destinations through Box's policy proxy. A disconnect or failed write during setup closes that channel. Both ends reserve space for close or abort after queued data. If the reserve runs out or a terminal write fails or stalls for 30 seconds, the shared transport stops. Normal EOF drains queued writes.

Both listeners allow five seconds from TCP acceptance for the TLS handshake. On close, timeout or shutdown, the supervisor releases the pending socket and timer. Established sessions outlive that deadline. Diagnostic and rejection sockets close on flush or after one second.

## Stock launcher

The [opt-in preview](../reference/drivers/strands-box.md#stock-launcher-preview)
uses unmodified Box v0.3.3. Both launchers set `EXPERIMENTAL_LINUX_SUPPORT=TRUE`.
Kubernetes supplies the model key through the trusted launcher to Box.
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

Before deploying v0.3.3, verify admission, enforced `oce-strands-box-v0.3.1` AppArmor and seccomp profiles, restored procfs masks and the matching listener certificate receipt. Qualify the Agent and a child process. Artifacts alone are insufficient.

On [EKS 1.36](../guides/deploy/strands-box-installation.md), omit the RuntimeClass exemption.
[`verifyStagedNamespace`](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts)
checks tenant identity, Gateway membership and Pod Security before sensitive writes.
Material and release recheck the original Pod before authorization.
[Renewal](../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts)
rechecks the Pod after resolution. The Installation namespace holds Source and
Client values.

For [retirement](../guides/deploy/strands-box-installation.md#6-retire-or-recover), [`scripts/lib/stock-box-transition.ts:prepareStockBoxTransition`](../../scripts/lib/stock-box-transition.ts) checks the bound inputs offline. Unbind requires verified Restricted enforcement. Only unbind accepts a saved Worker count of zero, after verifying a completed API-only bind.

### Self-managed admission

Isolate the Kubernetes 1.35 cluster and keep tenant labels Restricted. Exempting `oce-strands-box` skips every Pod Security check for that class cluster-wide. Keep the validating policy and Deny binding active throughout.

1. Pin the image digest and verify Box binaries. Use reviewed nodes with matching
   `kubernetes.io/arch` (`arm64` or `amd64`) and enforcing
   [node profiles](../../deploy/runtime/strands-box/profiles/README.md).
   [`seccomp.py:generate`](../../deploy/runtime/strands-box/profiles/seccomp.py)
   checks exact kernel path sets and policy digests from a Restricted control.
   It narrows only the reviewed Ubuntu 2.2.1 amd64 input to the 2.3.8 policy
   before appending unchanged Box allowances.
2. Install the [admission policy and deny binding](../../deploy/runtime/strands-box/admission/render.ts)
   for the exact image, ReplicaSet controller ServiceAccount and
   `request.namespace`. Use that namespace in the
   [stock launcher configuration](../reference/drivers/strands-box.md#stock-launcher-preview)
   with its required Compute settings. Use the managed `oce-<15-hex>` name or
   a pre-created Restricted namespace registered via `existingNamespace`.
   Verify policy status before installing the class and exemption. Only trusted
   operators may change policies, bindings, the class or node profiles. Restrict
   workload templates, configuration, Secrets, exec and attach to trusted operators
   and OCE. Exclude untrusted mutating webhooks. The creator check identifies
   the controller only. Restrict who can write its Deployment.
3. Check [admission](../../deploy/runtime/strands-box/admission/check.ts)
   against the generated Deployment. The lab uses the
   `kube-system:replicaset-controller` ServiceAccount. Compare sensitive path
   access in the Agent and child against a same-node Restricted container.
   Confirm the launcher passes a disposable value to Box and neither Agent nor
   child can recover it, even after the launcher deletes its JavaScript
   environment entry. Verify a Box request succeeds. Requalify after Box, node
   or runtime upgrades.
4. Stop the Agent and confirm its Pods are gone before teardown. Remove the
   exemption before removing the guard. Deleting the policy or binding first
   removes protection even with `failurePolicy: Fail`.

Box uses private Linux namespaces. The launcher masks sensitive procfs entries
with empty mounts. Startup checks masks and profile enforcement. No application
sandbox is required. The model key stays fixed after startup.

The [supervisor](../../deploy/runtime/strands-box/outer.mjs) installs `SIGTERM`/`SIGINT`
handlers before [waiting for the launcher](../../deploy/runtime/strands-box/stock-launch-transport.mjs),
allowing 180 seconds for the pinned certificate receipt (a mismatch blocks launch)
and 60 seconds for the private Harness socket connection. On either signal, it
cancels polling or closes the listener and any accepted socket, clears timers,
and exits 0 without starting the Harness.

On either signal, the [launcher](../../deploy/runtime/strands-box/stock-launch.mjs)
stops the version probe or cancels connection and skips Box startup; after launch
it forwards shutdown to Box. Loss of supervision ends the workload.

### Agent metadata

When enabled, the [Agent metadata socket](../reference/authentication/agent-workloads.md#stock-strands-box)
lets the harness read its active revision. The companion [authenticates to OCC](agent-workload-identity.md).

### Managed Source startup

Use the [managed stock launcher](../reference/drivers/strands-box.md#use-a-managed-openai-source).
Only the trusted launcher mounts credentials. Over pinned TLS it reports Source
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

Credential Proxy verifies stored material after a lost reply. After each confirmed
`-material` or `-release` write, the Sandbox Driver patches the launcher Pod's
`openclaw.dev/strands-box-projection` annotation so kubelet projects the file at once.
Best-effort patch failures (missing Pod, refusal, transient error, or the 10 s
per-request timeout) are ignored, leaving delivery to kubelet's periodic resync.
Caller or owner cancellation (`AbortSignal` aborted before or during the patch)
propagates instead of being swallowed; retries recover from the already-created
retained `-material` or `-release` object. Sandbox can adopt a matching release
after expiry. Replacement launchers reject it. After a POST starts,
[Stop or withdrawal](../../specs/rfcs/20261118-strands-box/strands-box-held-launch.md#authorization-at-send)
can still race with material delivery or Box startup. Stop and redeploy to
replace the seed. Confirm Pod and credential removal before settling withdrawal.

<a id="git-renewal-after-release"></a>

### Renewal after release

Boxes own `-refresh` Secrets. [TokenService](../../apps/controller/src/backends/token-service/oauth-connection.ts)
renews OAuth and Google Sources once, scheduling retries before delivery.
OCC can resend saved versions after restart. Abort blocks dispatch; sent writes can complete.

Before guarded writes, [Proxy](../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts)
rereads Pod and Namespace after credential resolution.
[OCC](../../apps/controller/src/composition/token-service.ts) then checks Driver,
revision, bindings, Git routes, withdrawals and `credential_source:operate`
before CREATE or PATCH. Retry and no-op updates require authorization; matching copies need no write. Concurrent rotation can defer DNS
updates. Persistent mismatches fail.

A missing initial Secret can be pending. Missing `tokens.json` fails.
If a direct token expires during rotation, Proxy rereads once.
Only a different unexpired token can remain pending until custody confirms it.

[`credsd`](../../deploy/runtime/strands-box/stock-credsd.mjs) enforces expiry
even when status is `ready`. It rereads projections per lookup. Git and draft
requests share a Source. Invalid replacements require reauthentication.
It rejects known superseded versions. It cannot revoke cached tokens.
It sets cache expiry to the earlier of token expiry and 30 seconds. The socket closes above 64 KiB before decoding. Tokens require
1–4096 printable ASCII characters, excluding spaces and the `strands_box_` prefix.

### Credential failure and retirement

`StrandsBoxCredentialProxyDriver` sets `requiresRuntimeRetirementForWithdrawal: true`.
During maintenance with a pending non-model withdrawal, the [Worker](../../apps/controller/src/worker.ts)
accepts only `failed` results from `observeCredentialDeployment` received before five seconds.
It checks elapsed time even if the timer fires late. Claim loss and Compute ownership errors propagate.

Under Namespace and Agent locks, one `READ COMMITTED` transaction records the published
revision’s terminal credential error code and queues retirement. Pending Git removal cannot replace retirement.

If withdrawal blocks first activation, the deadline or retry limit triggers `CREDENTIAL_WITHDRAWN`.
[Queue recovery](../../packages/occ/src/state/postgres-work-queue.ts) checks exhausted work
after locking to include withdrawals committed during the wait. See the
[retirement contract](../../specs/rfcs/20261118-strands-box/strands-box-held-launch.md#driver-owned-retirement-and-retained-status).

For both stock delivery paths, Stop checks the pinned Pod UID before removing copies.
After Compute confirms removal, retirement and Stop settle late withdrawals
(`WITHDRAWAL_REVISION_RETIRED`) under those locks at `READ COMMITTED` before clearing the
matching active revision. A newer deployment can supersede Stop.

## Kubernetes startup convergence

For controllers checking `gateway-state-lock` on `workspace-node`, rebuild the companion
with matching bridge modules. Pin `drivers.compute.configuration.images.agent` to its digest
before or during the controller update, then redeploy affected Agents. Older companions
reject the check before opening the diagnostic listener.

[Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts) requests the Harness endpoint and reads status.
The [Sandbox Driver](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts) pins the Deployment UID, Pod UID and certificate
in an owned, immutable listener receipt. Pod replacement preserves the original certificate pin.

Compute reports `running` only for the sole matching pinned Pod with exactly one `Ready=True`
condition. The TLS supervisor (`agent`) and separate launcher (`box-workload`, if present)
must each be running on their first start. A missing pinned Pod, replacement Deployment or
confirmed process exit means `lost`, even during `Pending`. Failed or ambiguous reads return
`unknown`. The [Sandbox observer](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts)
retries Kubernetes client initialization on the next observation after failure and reuses a successful client.

Before the first receipt exists, startup is pending only for an empty Pod list or one revision-labelled Pod with a valid UID, no deletion request and a verified controller chain through its ReplicaSet to the expected Deployment. Its phase must be absent, `Pending` or `Running`. The initializer must be absent, running, or waiting with no reason, `ContainerCreating` or `PodInitializing`. A terminal Pod cannot establish the first pin. Neither can a Pod whose supervisor or separate Box launcher has exited or restarted. After initializer success, discovery can pin the certificate while these containers are waiting to start or before their statuses appear.

Pending startup raises `TransientDependencyError` without creating a receipt or granting readiness. A successful initializer must provide a certificate matching the Pod UID and both Service hostnames, with a valid self-signature and non-CA status. Ownership, state and certificate failures refuse discovery. Endpoint preparation spends an attempt on these refusals. The later status read also treats `DependencyUnavailableError` as transient.

The [Worker](../../apps/controller/src/worker.ts) defers pending startup, and the [PostgreSQL queue](../../packages/occ/src/state/postgres-work-queue.ts) restores the attempt. The [deadline](../reference/controller/reconciliation.md#deferred-namespace-and-agent-convergence) defaults to 15 minutes from operation creation. Startup still pending at the deadline fails with `SANDBOX_GATEWAY_UNAVAILABLE`. The [status tests](../../tests/conformance/strands-box-status.test.ts) cover refusals.

## Resource adoption and endpoint refresh

[Provisioning](../../apps/controller/src/drivers/sandbox/strands-box/provisioning.ts)
checks name, kind, namespace, owner, Agent, revision, input hash and deletion
state, including after create conflicts. Immutable ConfigMaps must match the
rendered files and omit binary data. Both Services require `ClusterIP`, the
revision selector and one matching TCP port and target. Only the diagnostic
Service publishes unready Pods. Discovery rechecks both routes.

Both launchers compile the revision's defaults and additions.
[Box](../../apps/controller/src/drivers/sandbox/strands-box/config.ts)
checks `net:connect` and `http:request`. [Destination checks](../../apps/controller/src/drivers/sandbox/strands-box/network.ts)
exclude [protected ranges](../../apps/controller/src/drivers/compute/kubernetes/sandbox-destinations.ts)
and keep wildcards and `publicOnlyAdditions` off private routes.

`networkEndpointEgress` allows public ranges on hostname ports. It combines
private answers for eligible exact names and private literals into
[Pod-wide address and port pairs](../reference/drivers/strands-box.md#private-addresses-on-shared-ports).
`refreshRetainedPolicy` recomputes the pairs from the frozen grants and current
DNS answers. `refreshEndpointPolicy` replaces stale rules using UID and
`resourceVersion` preconditions and verifies readback.

On reuse the Driver checks Deployment metadata, refreshes policy and verifies
or recreates diagnostics. It skips ConfigMap rendering and full Pod comparison.
Concurrent writes and extra policies remain possible. Refusal preserves
workloads and prior writes. See [adoption checks](../../tests/conformance/strands-box-adoption.test.ts).

## Inspect standalone Git routes

[Shared GitHub admission](../../apps/controller/src/composition/github-repository-admission.ts)
derives Git and [API requests](../reference/drivers/strands-box.md#repository-access-and-direct-api-sources)
from repository grants. Dedicated-key mode refuses managed Git.

Run the [standalone renderer](../../scripts/render-strands-box-git.ts) from the repository root.

```sh
node scripts/render-strands-box-git.ts policy.json delegation.json layout.json
```

Supply three nonsecret inputs.

- `policy.json` supplies the saved Strands `SandboxPolicySnapshot` with empty defaults
  and additions and canonical `repositoryNetworkPolicy`. API grants are unsupported.
- `delegation.json` requires `binary: "/**"` and the Installation's
  `repositoryNetworkPolicyCeiling`. The command checks both locally.
- `layout.json` supplies `name`, `workspace`, a single-executable `command` array,
  and `read`, `write` and `exec` path arrays.

It prints `box.toml` and `policy.dw` as JSON for `github.com:443` and
`credsd://github` Basic authentication. It starts no workload, issues no
credentials and changes no revisions. Verify mounts and links cannot reach
`/etc/strands-box`, `/run/strands-box` or the issuer socket before launch.

Read and write permit `GET /{owner}/{repo}.git/info/refs` (query selects service;
Box matches path). Read permits POST `git-upload-pack`; write adds POST
`git-receive-pack` for all refs. Configure branch and repo rules at the Git host.

## Debugging and Verification

```sh
node --test tests/conformance/strands-box-adoption.test.ts \
  tests/conformance/strands-box-transport.test.ts \
  tests/conformance/strands-box-runtime-guards.test.ts
```

For stalled startup, check the native handshake, child exit and projected files.
HTTP 401 on the native listener indicates invalid or missing transport credentials.
Inspect revision and Pod status. Exclude bearer headers and Secret values from logs.

## Related docs

- [Harness execution topology](harness-execution-topology.md) follows the handoff to Compute and the Gateway.
- [Strands Box configuration](../reference/drivers/strands-box.md) covers the prerequisites for each launcher.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-22 20:01: Document Ubuntu policy normalization. (authoring-run/446e46e9-3f26-4909-bb50-62a8b89bd205 - 58b0f509b0250cba6b2d801383af30535aa29f21)

- 2026-12-22 19:57: Reauthorize renewal. (authoring-run/05ac8bd8-7dab-420f-9afe-e83315605a6a - 50855ee24e6562b5a0be9708a319cd6219a19dad)

- 2026-12-22 19:39: Trace guarded managed writes and post-resolution checks. (authoring-run/0eb44e5f-302b-43a4-b840-f944b40339ed - c99734de5ed1a2502713df4a86cb24445af8a21f)

- 2026-12-22 19:26: Trace reviewed seccomp baseline acceptance. (authoring-run/c79e8bfa-67a3-41ad-a3ba-17752b972c28 - 7afc89f015d7dafb80900972217b143041037d4f)

- 2026-12-18 23:26: Include Google token delivery. (authoring-run/f8ccd666-2056-46cb-aa2c-6f9b7f68eaed - 210a6aace3a652e305bf7525f329b547b9c99521)

- 2026-12-17 11:35: Link the optional metadata read. (authoring-run/67133ab8-267d-4c2a-abcf-0c14ca966fe8 - 89c81c7e7f8417f355b87a55c4c85e7dbd3ac72f)
- 2026-12-16 19:38: Trace private addresses shared across approved Box routes. (authoring-run/eb1b331e-5a41-41a3-8ae1-738bbaf36a90 - 2f8e9e4b2a7a41823ad1c05d60ba3e5024d603a8)

- 2026-12-15 22:57: Distinguish bound credential injection from forwarding a placeholder. (authoring-run/a075746a-72dd-488f-a764-4deb0b43e237 - 8e06d5ad9120e99ed47ac5a87894e5182d0ea842)

- 2026-12-15 01:03: Flag the managed delivery block. (authoring-run/01007061-1c6e-4780-b7ed-4c78d4a24601 - 1f91cb88bb9121a7616874b1a003a5dbb52f5d95)

- 2026-12-15 00:32: Trace Box route compilation and cluster exclusions. (authoring-run/01007061-1c6e-4780-b7ed-4c78d4a24601 - a31e11ea27c13d91d92e28043505f3c382ba7406)

- 2026-12-08 18:32: Tighten retirement and startup guidance. (authoring-run/4c372366-7e0d-40c9-a8f2-1cd344da411c - 68f0a7c9894ed50cbd3931d362c4b3ac01f175a7)
- 2026-12-08 07:21: Explain how a missed delivery survives restart and later renewal. (authoring-run/c68d22f9-b64d-4dbc-bf14-56511feb3960 - 37e6be8bc12ee7a0f2747a643ba5dfb2253ac401)
- 2026-12-08 05:15: Explain how OCC checks each Box before delivering a shared Source. (authoring-run/7c41b075-839d-4f48-8b61-d4bb9e215b45 - fcad26d3c3b7f723565845a203616044ead8512a)
- 2026-12-08 03:28: Clarify the status deadline. (authoring-run/1fb47cbe-abfb-4e00-b62d-55d9a4f15604 - a996dbc76edec11dd3bf850770f528ec1441c62c)
- 2026-12-07 20:50: Describe public HTTPS and pinned endpoint policy adoption. (authoring-run/984eb01d-63a7-45ea-9d52-3e414c304022 - ff701c434235464ccc64ddc28a54793bab8bec8a)
- 2026-12-07 18:29: Distinguish tenant Configuration checks from Installation credential storage. (authoring-run/8a94a2dd-de4d-4ba5-b630-14695ab40261 - e369f91b42961fd937bd3877534e20d5dbe400d3)
- 2026-12-07 18:05: Clarify retirement transactions. (authoring-run/886a784e-5ca1-412c-8940-70ecd55c319e - 42275c20ac56db2291b23aed5c6450686ceb633a)

[Earlier entries](strands-box-companion/history.md).
