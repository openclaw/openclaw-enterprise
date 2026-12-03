---
created: "2026-11-18"
updated: "2026-12-03"
last_updated_session: "authoring-run/4611a532-4905-48ed-9509-769ac8105948"
---

# Run the Strands Box companion

## Overview

When you deploy a dedicated Codex Agent on Kubernetes with Strands Box, Compute prepares a Harness for that revision. The two launchers start Box differently. Both use a pinned listener certificate for readiness checks and Gateway connections.

## Entry Points

Configure [Kubernetes Compute and the Strands Box Driver](../reference/drivers/strands-box.md) before deploying. Compute passes the revision, namespace and workload requirements to the Driver in [`apps/controller/src/drivers/compute/kubernetes/harness/runtime.ts:SandboxHarnessRuntime.prepare`](../../apps/controller/src/drivers/compute/kubernetes/harness/runtime.ts).

Build the provider layer from [its Dockerfile](../../deploy/runtime/strands-box/Dockerfile) against the OCE runtime for the target architecture. In the build context, supply the reviewed `strands-box`, `strands-box-sock-alias` and `strands-box-contain-trampoline` binaries. Put the matching bridge modules in `bridge/`. Set the build arguments `OCE_RUNTIME_IMAGE` and `STRANDS_BOX_SOURCE_REVISION`. The image runs as `node`.

## Flow

The Driver can discover the endpoint before the workload is ready.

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
uses the unmodified Box v0.3.3 release for Linux ARM64 (`arm64`) or Linux x86-64
(`amd64`). Box v0.3.3 on Linux requires `EXPERIMENTAL_LINUX_SUPPORT=TRUE`, which
both OCE launchers (`stock-launch.mjs` and `outer.mjs`) set when starting Box.
Kubernetes supplies the provider key to the trusted launcher, which passes it to
Box. The Agent and its children run inside Box in the same container. They must
be unable to read the key from either process. The workspace node connects to
the Gateway. The Agent has no Gateway tunnel. Its model traffic goes through Box
to OpenAI.

Download the matching release distribution (`box-v0.3.3-linux-arm64.tar.gz` or
`box-v0.3.3-linux-x86_64.tar.gz`) from the
[Box v0.3.3 release](https://github.com/strands-agents/box/releases/tag/v0.3.3).
Verify the archive and each extracted file against these SHA-256 digests before building.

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

The existing `oce-strands-box-v0.3.1` AppArmor and seccomp profile names identify
the unchanged policy. Keep those profiles and the RuntimeClass guard intact.
Before using v0.3.3, verify that the profiles are enforced, the procfs masks
are restored and launch requires a matching listener certificate receipt. Test the
Agent and a child process as described below.
Artifact verification alone does not qualify an installation.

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
   Use a disposable test value. Confirm the launcher received it and passed
   it to Box. Check that neither the Agent nor its child can recover that
   value from either process, even after the launcher deletes its JavaScript
   environment entry. Verify that a request through Box still succeeds.
   Repeat qualification after Box, node or runtime upgrades.
4. Stop the Agent and confirm its Pods are gone before teardown. Remove the
   exemption before removing the guard. Deleting the policy or binding first
   removes protection even with `failurePolicy: Fail`.

Box starts the workload in private Linux namespaces. The launcher replaces
present sensitive procfs entries with empty mounts. Startup checks the masks
and enforced profiles. No application sandbox is required. The listener waits
up to 180 seconds for its pinned certificate receipt. A mismatch prevents
Box from starting. The launcher then has 60 seconds to connect over the
private socket for Harness frames. Loss of supervision ends the
workload. If the [stock launcher](../../deploy/runtime/strands-box/stock-launch.mjs)
receives `SIGTERM` or `SIGINT` during the version check, it stops the probe
and waits for it to exit. If it is waiting for the control socket, it cancels
the connection. In both cases it exits without launching Box. After launch,
it forwards shutdown to Box.
The key remains a startup snapshot.

### Managed Source startup

In [staged mode](../reference/drivers/strands-box.md#use-a-managed-openai-source),
the Worker authenticates the idle launcher. Only the trusted launcher mounts
credentials. Over pinned TLS it reports Source versions, policy and config hashes,
a challenge and an HMAC. The Worker verifies the HMAC of the challenge and model
key with a fresh key from the Secret. Neither proof nor key enters the release
ConfigMap. Verify procfs masks separately.

Credential Proxy checks CREATE replies, rereads the Secret even after lost
replies and preserves it on adoption. TokenService verifies values and versions.
The Worker rechecks authority. Immediately before each Secret or release CREATE,
it rechecks the selected Drivers, verifier and observer. For first release it
matches staged Git expiry against TokenService and checks the earliest deadline.
Expiry blocks CREATE (`CREDENTIAL_ACTIVATION_PENDING`). Persistent delay fails
at the convergence deadline (normally 15 minutes). Static credentials have no
staged deadline. Validity can change during the write.

Sandbox can recover a matching release after expiry. A replacement launcher
cannot reuse it. Stop and redeploy to replace the immutable seed. Retirement
confirms Pod and credential removal before settling withdrawal.

### Git renewal after release

TokenService saves the replacement before the Proxy writes the refresh Secret.
The Worker checks custody before and after reading it. Version, value and effective
expiry must match. The local issuer checks the clock before serving the token.

If delivery was pending or the version changed during the read, the Worker retries
a stale version on the next pass. Pending delays DNS refresh without retiring the
revision or granting access. Persistent mismatches fail. Stop and withdrawal are unchanged.

A released OAuth Source has no Git delivery version. If custody's renewal push has not reached
the Pod or was refused, the projection reads `pending` until the Pod's token expires, then fails
with `CREDENTIAL_SOURCE_VERSION_CHANGED`. While a non-model Source's withdrawal waits for Stop,
maintenance only reads this status, so the same expiry still fails the revision.

After release, [`credsd`](../../deploy/runtime/strands-box/stock-credsd.mjs)
reads `-refresh` on each rotating token lookup. Git and draft requests share
per-Source state. After rotation, expiry or a missing or malformed projection
returns `REAUTH_REQUIRED`. The process rejects previously superseded versions,
but cannot order unseen versions or revoke cached tokens.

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

Run `node --test tests/conformance/strands-box-transport.test.ts` for channel limits, proxy handling and shutdown. When startup stalls, check for a refused native handshake, a failed child, or missing projected files. An HTTP 401 on the native listener indicates missing or invalid transport credentials. Inspect revision and Pod status without logging bearer headers or Secret values.

## Related docs

- [Harness execution topology](harness-execution-topology.md) follows the handoff to Compute and the Gateway.
- [Strands Box configuration](../reference/drivers/strands-box.md) covers the prerequisites for each launcher.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-03 07:05: Describe optional GitHub API admission for Git deployments (authoring-run/4611a532-4905-48ed-9509-769ac8105948 - 17858f33e3071486ef9fc085c7736e7902e80925)
- 2026-12-02 20:17: Check delivered Git expiry (authoring-run/9614d062-2950-409f-8b71-d6dc3fb707e8 - f1f0096ab7498bf3a6ae6cab55125dfdd2287a0c)
- 2026-12-02 17:03: Describe pending released Git renewal (authoring-run/d95052f1-1270-486b-b938-34029670ec4a - b5c26f8d26c2dec47212f9f8407ebac1de3d285a)
- 2026-12-02 15:01: Clarify first-release expiry, retry deadline and recovery (authoring-run/69b6e918-d8b7-4c03-a3c4-d54aed51827d - 5cb1b70e3e5205e5abcf3ca5a1c453d11e4893c3)
- 2026-12-02 14:53: Document the accompanying first-release Git expiry check (authoring-run/6bb8a2c5-444d-4c56-aa0d-b738d8ace8b2 - 648c7aee186fbe7774a599994815e8bb10c00e38)
- 2026-12-01 18:58: Trace rotating token expiry (authoring-run/d372a564-94f0-4b85-a4a8-fc6f2ece8645 - f057091e97475943cb8390cc9c16833f4425df19)
- 2026-12-01 06:08: Describe the ownership checks before the Secret and release writes (authoring-run/f2224b9b-7c67-42d4-9e25-5deb5cf177a9 - df757447344833435247b8d64dc0dde91cb2ac3c)
- 2026-12-01 02:35: Trace how the Worker verifies the cached model key before release (authoring-run/a658c926-e1e3-4413-b923-bb31dabaa5ff - a62dad329e7458148b6ccd280f1a8688b5eef0bc)
- 2026-12-01 00:42: Group standalone Git inspection with operational checks, separate from launcher startup (authoring-run/fd36135a-f7c6-40a9-a006-07814a3e19d6 - 413964d4ea554a104839de4b63ab8ca6e251974c)
- 2026-12-01 00:28: Document standalone Git rendering, discovery and provider ref rules (authoring-run/1ae7df3d-6aeb-43c1-811b-31004738748f - 9d2501a79232db02708dca0ba50a6d4631f5aa67)
- 2026-11-30 21:29: Organized the companion startup trace, diagrammed listener discovery and linked the configuration and Harness flows (authoring-run/48531768-fa15-4722-a9a0-d22e9da72392 - 599515e2e0b9da76c6aea17a04a8922dec267e5b)
