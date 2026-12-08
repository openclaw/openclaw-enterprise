---
created: "2026-11-18"
updated: "2026-12-07"
last_updated_session: "authoring-run/984eb01d-63a7-45ea-9d52-3e414c304022"
---

# Run the Strands Box companion

## Overview

Compute prepares a Strands Box Harness for each dedicated Kubernetes Codex Agent revision. Both launchers use the pinned listener certificate for readiness and Gateway connections.

## Entry Points

Configure [Kubernetes Compute and Strands Box](../reference/drivers/strands-box.md). Compute passes the revision, namespace and workload requirements through [`apps/controller/src/drivers/compute/kubernetes/harness/runtime.ts:SandboxHarnessRuntime.prepare`](../../apps/controller/src/drivers/compute/kubernetes/harness/runtime.ts).

[Build the companion](../guides/integrations/build-strands-box-companion.md) for the target OCE runtime architecture with reviewed `strands-box`, `strands-box-sock-alias` and `strands-box-contain-trampoline` binaries, matching modules in `bridge/`, and [its Dockerfile](../../deploy/runtime/strands-box/Dockerfile). The image runs as `node`.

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

[`apps/controller/src/drivers/sandbox/strands-box/driver.ts:harnessStatus`](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts) sends the authenticated readiness request to the diagnostic listener over pinned TLS. Compute checks that the Harness still reports `serving` before activation. See [Kubernetes startup convergence](#kubernetes-startup-convergence) for pending, failed and lost executions.

## Default receiver startup and transport

1. [outer.mjs](../../deploy/runtime/strands-box/outer.mjs) supervises Box using the mounted manifest and `/etc/strands-box/box.toml`. Box provides a private PID namespace, exchanges framed messages on stdin/stdout and logs to stderr.
2. Inside Box, [bootstrap](../../deploy/runtime/strands-box/inner.mjs) reads the projected `secretEnvironment` files and starts the admitted `command` in `workspace`. Keep its model credentials out of the manifest and Box configuration.
3. Gateway and worker verify the [Pod certificate](../../deploy/runtime/strands-box/initialize-listener.mjs) before sending credentials. The [supervisor](../../deploy/runtime/strands-box/supervisor.mjs) checks the revision bearer before forwarding native traffic. Diagnostics reserve readiness capacity even when sessions are full and refuse native upgrades. The [handshake](../../deploy/runtime/strands-box/handshake.mjs) checks native initialization.
4. The [contained proxy](../../deploy/runtime/strands-box/inner.mjs) routes the configured Gateway over the private stream and other destinations through Box's policy proxy. A disconnect or failed write during setup closes that channel. Both ends reserve space for close or abort after queued data. If the reserve runs out or a terminal write fails or stalls for 30 seconds, the shared transport stops. Normal EOF drains queued writes.

Both listeners allow five seconds from TCP acceptance for the TLS handshake. On close, timeout or shutdown, the supervisor releases the pending socket and timer. Established sessions outlive that deadline. Diagnostic and rejection sockets close on flush or after one second.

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

Before deploying v0.3.3, verify admission, enforced `oce-strands-box-v0.3.1` AppArmor and seccomp profiles, restored procfs masks and the matching listener certificate receipt. Qualify the Agent and a child process. Artifacts alone are insufficient.

On [EKS 1.36](../guides/deploy/strands-box-installation.md), use a dedicated key and keep the RuntimeClass exemption off. [Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts) verifies the managed tenant UID, Gateway membership and Pod Security labels; Configuration and Secrets verify the tenant before storage access. For [retirement](../guides/deploy/strands-box-installation.md#6-retire-or-recover), [`scripts/lib/stock-box-transition.ts:prepareStockBoxTransition`](../../scripts/lib/stock-box-transition.ts) checks bound inputs offline; only unbind accepts a saved zero Worker count after verifying a completed API-only bind, and all unbinds require verified Restricted enforcement first.

### Self-managed admission

Isolate the Kubernetes 1.35 cluster and keep tenant labels Restricted. Exempting `oce-strands-box` skips every Pod Security check for that class cluster-wide. Keep the validating policy and Deny binding active throughout.

1. Pin the provider image by digest and verify the Box release binaries.
   Select `kubernetes.io/arch: arm64` or `kubernetes.io/arch: amd64` to match
   the companion image architecture and node-qualified seccomp profile. Restrict
   scheduling to reviewed nodes. Install the
   [node profiles](../../deploy/runtime/strands-box/profiles/README.md) in enforce mode.
   The seccomp generator requires the OCI Linux specification from an ordinary
   Restricted container using the reviewed containerd defaults.
2. Install the [admission policy and deny binding](../../deploy/runtime/strands-box/admission/render.mjs)
   for the exact image, ReplicaSet controller ServiceAccount and
   `request.namespace`. Use the same namespace in the
   [stock launcher configuration](../reference/drivers/strands-box.md#stock-launcher-preview)
   with its required Compute settings. Use the managed `oce-<15-hex>` name or
   a pre-created Restricted namespace registered via `existingNamespace`.
   Verify policy status before installing the class and exemption. Only trusted
   operators may change policies, bindings, the class or node profiles. Restrict
   workload templates, configuration, Secrets, exec and attach to trusted operators
   and OCE. Exclude untrusted mutating webhooks. The creator check identifies
   the controller only. Restrict who can write its Deployment.
3. Check [admission](../../deploy/runtime/strands-box/admission/check.mjs)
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
matching release after expiry. Replacement launchers reject it. After a POST starts,
[Stop or withdrawal](../../specs/rfcs/20261118-strands-box/strands-box-held-launch.md#authorization-at-send)
can still race with material delivery or Box startup. Stop and redeploy to
replace the seed. Confirm Pod and credential removal before settling withdrawal.

### Git renewal after release

TokenService saves replacements before the Proxy updates `-refresh`. Worker custody checks bracket
the read (version, value, expiry). Pending delivery or concurrent rotation retries next pass, deferring DNS
refresh without retiring the revision or granting access. Persistent mismatches fail.

Before writing `-refresh`, [`assertRenewalAuthorized`](../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts)
runs `renewalAuthorizer` ([`installTokenServiceDriver`](../../apps/controller/src/composition/token-service.ts)),
checking driver selection, active revision, binding snapshots, Git routes and revision-wide pending
credential or finite repository withdrawals. Live IAM `credential_source:operate` checks only the
pushed Source, so losing `operate` on an unrelated Source does not block renewal without a pending
withdrawal.

After release, an unexpired OAuth token awaiting delivery is `pending`; a matching `-refresh` entry
can report `ready` while `credsd` enforces expiry. The Proxy rereads `-refresh` once when the
observed token expires and custody moved on: only a different, unexpired entry for that Source
defers `CREDENTIAL_SOURCE_VERSION_CHANGED` and stays `pending` until verified against custody. An
absent first Secret can be pending; an existing Secret without `tokens.json` fails.

[`credsd`](../../deploy/runtime/strands-box/stock-credsd.mjs) closes the socket if
buffered bytes plus the incoming chunk exceed 64 KiB. It checks before splitting
lines and decoding UTF-8. Initial and refreshed tokens must contain 1–4096
printable ASCII characters without spaces and must not start with `strands_box_`.

Each rotating lookup reads `-refresh`. Git and draft requests share Source state.
After rotation, expired, missing or malformed projections return `REAUTH_REQUIRED`.
The daemon rejects superseded versions but cannot order unseen versions or revoke
cached tokens. It caps `expires_at` at 30 seconds or token expiry, whichever comes
first. Box can pick up a projected replacement on its next lookup.

### Credential failure and retirement

`StrandsBoxCredentialProxyDriver` sets `requiresRuntimeRetirementForWithdrawal: true`.
During maintenance with a pending non-model withdrawal, the [Worker](../../apps/controller/src/worker.ts)
can wait up to five seconds for `observeCredentialDeployment`. Only a timely `failed` result
triggers a credential failure here. Claim loss and Compute ownership failures propagate.

For a published revision, the Worker records terminal credential failure and queues
retirement in one `READ COMMITTED` transaction under the Namespace and Agent locks.
It keeps the credential error code. Pending Git removal cannot replace retirement.

When withdrawal blocks first activation, the Worker records `CREDENTIAL_WITHDRAWN`
at the deadline or on retry exhaustion. [Queue recovery](../../packages/occ/src/state/postgres-work-queue.ts)
also handles exhausted work. It checks withdrawals after acquiring the locks so it
can see requests committed during the wait. See the
[retirement contract](../../specs/rfcs/20261118-strands-box/strands-box-held-launch.md#driver-owned-retirement-and-retained-status).

After Compute confirms Pod and credential removal, retirement and Stop settle late withdrawals
(`WITHDRAWAL_REVISION_RETIRED`) under those locks at `READ COMMITTED` before clearing the
matching active revision. A newer deployment can supersede Stop.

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

Before creating a Deployment, the [Sandbox Driver](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts) verifies name, kind, namespace, owner, Agent, revision, input hash and deletion state on reads and creates, including conflict recovery. ConfigMaps must be immutable, match rendered files and omit binary data.

Both Services require `ClusterIP`, the revision selector and one TCP port matching its expected number and target. Only the diagnostic Service publishes unready Pods. Discovery rechecks each route.

The Driver converts the live NetworkPolicy to its [wire representation](../../apps/controller/src/drivers/kubernetes/network-policy.ts) and compares selector, policy types, ingress and static egress against the [rendered policy](../../apps/controller/src/drivers/sandbox/strands-box/resources.ts). Receiver default `pinned-endpoints` mode (also the stock hardening opt-out) checks IPv4 `/32` or IPv6 `/128` rules on approved TCP ports and replaces stale endpoints using the UID and `resourceVersion`; stock default `public-https-443` mode verifies static IPv4/IPv6 `ipBlock.except` TCP `443` rules without DNS refresh. The [adoption tests](../../tests/conformance/strands-box-adoption.test.ts) cover these checks.

The Driver normalizes the live NetworkPolicy to its [wire representation](../../apps/controller/src/drivers/kubernetes/network-policy.ts) and matches selector, policy types, ingress and static egress to the [rendered policy](../../apps/controller/src/drivers/sandbox/strands-box/resources.ts). Endpoint rules must use IPv4 `/32` or IPv6 `/128` addresses and approved TCP ports. It updates stale endpoint rules using UID and `resourceVersion` and verifies the full returned spec. See [adoption tests](../../tests/conformance/strands-box-adoption.test.ts).

With an existing Deployment, the Driver checks metadata, refreshes policy and verifies or recreates the diagnostic Service. It skips ConfigMap rendering and full Pod template comparison. Concurrent writes and extra policies remain possible. Refusal preserves workloads and stored mutations.

## Inspect standalone Git routes

Stock Git requires `allowRepositoryAccess: true` in `agentGrants`. Dedicated-key mode refuses Git.
With `api.github.com:443`, [Box admission](../../apps/controller/src/composition/strands-box-credential-admission.ts)
applies [issue and pull request permissions](../reference/drivers/strands-box.md#repository-access-and-direct-api-sources) to the whole Agent.

Run the [standalone renderer](../../scripts/render-strands-box-git.ts) from the repository root.

```sh
node scripts/render-strands-box-git.ts policy.json delegation.json layout.json
```

Supply three nonsecret inputs.

- `policy.json` supplies the saved Strands `SandboxPolicySnapshot` with empty defaults
  and additions and canonical `repositoryNetworkPolicy`. API grants are unsupported.
- `delegation.json` sets `subject` to `"agent"` and supplies the Installation's
  `repositoryNetworkPolicyCeiling`, which the command checks locally. Operator
  authorization covers the Agent and its children.
- `layout.json` supplies `name`, `workspace`, a single-executable `command` array,
  and `read`, `write` and `exec` path arrays.

The command prints JSON `box.toml` and `policy.dw` for HTTPS Git at
`github.com:443` using `credsd://github` Basic auth without starting a workload,
issuing credentials, or changing revisions. Verify mounts and links cannot reach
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
Inspect revision and Pod status. Keep bearer headers and Secret values out of logs.

## Related docs

- [Harness execution topology](harness-execution-topology.md) follows the handoff to Compute and the Gateway.
- [Strands Box configuration](../reference/drivers/strands-box.md) covers the prerequisites for each launcher.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-07 20:50: Describe public HTTPS and pinned endpoint policy adoption. (authoring-run/984eb01d-63a7-45ea-9d52-3e414c304022 - ff701c434235464ccc64ddc28a54793bab8bec8a)
- 2026-12-07 18:05: Clarify retirement transactions. (authoring-run/886a784e-5ca1-412c-8940-70ecd55c319e - 42275c20ac56db2291b23aed5c6450686ceb633a)

[Earlier entries](strands-box-companion/history.md).
