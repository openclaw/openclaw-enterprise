---
created: 2026-08-28
updated: 2026-12-06
last_updated_session: authoring-run/827d8469-afe0-49dc-8fc0-e5b895e2400c
---

# Secret Storage and Gateway Delivery Flow

## Overview

An operator selects a static Credential Source for each Gateway environment
variable. OCC records the Source ID. At deployment the Worker reads the value
from the selected TokenService. Compute gives only that revision's Gateway
a copy. In embedded OpenClaw, the Harness and its tools share that Gateway.

Some direct [Harness authentication](native-service-account-credential-delivery.md)
paths still use a Namespace Secret. Steps 1 and 2 describe that separate store.
Step 3 starts the Gateway flow.

## Entry Points

- [HTTP handlers](../../apps/controller/src/index.ts) (`createFastifyApp`) serve the Console and [OCC CLI](../guides/cli.md#provision-integration-secrets).
- `POST /namespaces/:namespaceId/secrets` requires permission to create a Secret in a ready Namespace.
- [OCC](../../packages/occ/src/controller.ts) checks permission to operate each [Gateway Source](../reference/configuration/secrets.md#secret-bindings) on Configuration save and Agent assignment. Deployment also checks Agent access. Each binding requires a ready static Source in the same Namespace.
- [KubernetesSecretDriver](../../apps/controller/src/drivers/secret/kubernetes/index.ts) stores values.
- First Agent (`scripts/first-agent.ts:main`) uses the bootstrap service key.

## Flow

For example, an operator binds a Slack bot Source to `SLACK_BOT_TOKEN`.
The Source stays with its owner when Compute removes the revision.

```mermaid
graph TD
  A["<b>Configuration</b><br/>Variable and Source ID"] --> B["<b>OCC admission</b><br/>Check caller and Agent"]
  B -->|admit revision| C["<b>Worker</b><br/>Recheck permission"]
  C -->|resolve Source| D["<b>TokenService</b><br/>OCC or OpenShell"]
  D -->|value and version| C
  C -->|pass in memory| E["<b>Kubernetes Compute</b><br/>Stage a revision Secret"]
  E -->|reference by key| F["<b>Gateway</b><br/>Read at startup"]
  classDef control fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef storage fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef runtime fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  class A,B,C control
  class D storage
  class E,F runtime
```

## Execution Trace

### 1. Authorize storage without requiring a gateway

`packages/occ/src/secret-operations.ts:createSecret`

[createSecret](../../packages/occ/src/secret-operations.ts) validates
nonempty UTF-8 input of at most 65,536 bytes. OCC checks Secret `create` before
and after locking the Namespace, which must be ready. This can run before Agent
creation. OCC generates the Secret ID and the selected Driver supplies its backend
reference. The value stays in request and Driver memory.

### 2. Store material and commit safe identity

`apps/controller/src/drivers/secret/kubernetes/index.ts:KubernetesSecretDriver.create`

[KubernetesSecretDriver.create](../../apps/controller/src/drivers/secret/kubernetes/index.ts)
uses Compute-owned verified tenant storage placement. It creates a mutable Opaque Secret with
a Namespace-derived name, exact Namespace ownership metadata, and a fixed
`value` key. Its result contains only backend identity, including UID. [OCC state](../../packages/occ/src/state/postgres-state.ts)
persists immutable Namespace, driver, and backend metadata while public metadata
omits the backend locator and returns `{ kind: "secret", namespaceId, id }`.

A definite OCC transaction failure can compensate the created object; an unknown
commit cannot. A failed create deletes the owned object under its requested name.
A successful but refused create uses the returned UID and resourceVersion.
There is no value journal or automatic replay; a pending create can require
operator recovery.

`createStoredCredential` uses the same conditional deletion if Kubernetes
creates a Client Secret but returns an object that fails the ownership check.
OCC keeps the Client's internal record and Driver ID until
`cleanupCredentialClients` confirms the value is gone. See
[private custody](../reference/drivers/kubernetes-secret.md#tokenservice-private-custody).

Secret mutations share the 12-second Kubernetes budget of
[Configuration writes](configuration-driver/persistence-and-revisions.md).
A write needs at least 2 seconds remaining; otherwise it returns `503` without
being sent. Cleanup for a sent create runs outside that budget. A create refused
before sending needs no cleanup read.

### 3. Bind a source, then admit references

`packages/occ/src/agent-deployment-admission.ts:admitAgentDeployment`

[Configuration writes](../../packages/occ/src/configuration-operations.ts) keep
`secretBindings` in OCC metadata, separate from native `values`. Each binding
selects a static Credential Source in the same Namespace and an environment variable.
OCC defaults delivery to `env` and rejects unsupported modes and reserved names.
The caller needs `operate` on every binding, including those retained by PATCH.
[Agent writes](../../packages/occ/src/agent-drafts.ts) also check each binding
when the caller selects a Configuration.

[Admission](../../packages/occ/src/agent-deployment-admission.ts) checks
`operate` for both the deploying caller and the Agent's immutable
`servicePrincipalId`. Managed transactional Native IAM can
[grant access](../reference/authorization/default-users.md#grant-an-agent-its-credentials-at-deployment)
during admission. Otherwise the policy must already allow access.
A Namespace lock serializes admission with deletion. OCC checks the selected
owner and records references and owner identity in the revision. Values and
storage locations stay private. Only enabled Channel environment references
require matching bindings.

Model-auth environment destinations are reserved for Agent `harnessAuth`;
Configuration bindings cannot select or override model credentials in either
execution topology.

### 4. Grant the first local Agent access to its model credential

`scripts/first-agent.ts:main`;
`scripts/first-agent.ts:assertManagedRevision`;
`internal/occdev/kubernetes.go:writeInstallation`;
`scripts/first-agent.ts:ensureModelCredentialGrant`

[First Agent](../../scripts/first-agent.ts) reads this checkout's v3 Kubernetes
state, marker, HTTPS Console origin, browser port, Agent domain and loopback
OCC endpoint. Only OpenShell supports `--control-ui` and requires `--harness codex`.
`loadLocalInstallation` clears inherited Docker TLS settings. Compose uses the
saved engine socket for controller discovery and psql. k3d uses its saved port
and runs psql through `kubectl`.

First Agent checks the Installation ID and reads `data.key` to provision through OCC.
`OPENCLAW_FIRST_AGENT_MODEL` defaults to `openai/gpt-6-astra`. Reruns keep the
model, Harness and Sandbox Driver. OCC audits the Agent principal's exact
`operate` grant. Reruns recheck the Role and reuse the binding.

- Embedded OpenClaw uses a static OpenAI Source. Each Gateway revision gets a copy.
- Dedicated Codex with OpenShell uses a static OpenAI or Codex PAT Source.
  TokenService notifies Credential Proxy on replacement.
- Dedicated Codex without OpenShell uses a Namespace Secret. Only this path
  reads Secret metadata from PostgreSQL and enrolls only on `[]`. If output is
  missing or invalid, check Local Setup and retry the same name.

First Agent creates only missing records and preserves unrecognized ones.
It can recover credentials by name without an ID. Malformed IDs block lookup
and replacement. Keep the record. Check `occ namespace list` and
`occ --namespace <namespace-id> credential-source list` or, for direct Secrets,
`occ --namespace <namespace-id> secret list`.

`withRecord` locks by PID and writes atomically at `0600` regardless of umask.
Failed writes preserve the record. Only the creator removes the lock. Release
failure reports the path, fails the command and preserves earlier errors.
Existing locks block provisioning until [recovery](../guides/operate/local-setup-troubleshooting.md#first-agent-reports-an-existing-lock).

Before PATCH, `--replace-key` saves the Agent ID, creating a stopped Agent if
needed. A create conflict blocks reuse. First Agent records intent
in v4 without the key. Older v3 helpers refuse v4. Until First Agent confirms
the update and checks the newest revision, retry with
[explicit replacement](../guides/operate/local-setup-troubleshooting.md#first-agent-cannot-confirm-a-key-replacement).
That revision might still use the old key. First Agent saves v3, checks drift
and reuses only a newer revision or deploys one. For stopped Agents, it exits
with the `occ agent deploy` command. Local OpenShell requires the Driver-owned
`/sandbox/enterprise` workspace and frozen Codex policy: `sandbox: "danger-full-access"`
and `approvalsReviewer: "user"` for API-key and PAT sources. Prior PAT revisions
with `workspace-write` are recognized; new deployments use current policy.
Other workspace or Configuration differences fail drift checks.
After OCC selects the version, [findGateway](../../scripts/first-agent-model.ts)
uses `openclaw.dev/namespace`. Both modes use one
provider-owned Harness namespace.
Selection requires exact Agent labels, the revision ConfigMap mount, and a
Running, Ready Pod.
`kubectl exec` runs the type-stripped verifier with nonce and optional prompt on
stdin. Proof requires a refusal-free assistant reply matching the whole nonce
after trimming whitespace, removing one final period, and removing one quote
pair, backtick pair, or multiline fence. Custom answers stay verbatim.
The key stays in the embedded OpenClaw Gateway container or dedicated Codex Pod
or Sandbox. Kubernetes Compute owns experimental two-cluster placement.
The helper ignores execution mode for placement.
`scripts/first-agent.ts:main` distinguishes authentication failure from policy refusal
before verification. See [deployment recovery](../guides/operate/local-setup-troubleshooting.md#first-agent-deployment-fails).
On model failure, the CLI prints the original error and [revision diagnostics](../../scripts/first-agent-diagnostics.ts).
The API resolves Kubernetes and OpenShell Harness ownership. Pod UID or restart
count changes suppress log attribution. Diagnostics report container state, admitted startup fields, and fixed Codex
connection, fallback, and retry classes. They exclude free-form logs and provider
bodies.
Collection allows ten seconds, 64 KiB per response, and two container streams per
role. Same-stream gaps retain valid but incomplete evidence. Missing or incomplete
evidence preserves the original failure. Startup observations cannot establish its cause.
The tool retains installation resources on exit.

<span id="4-render-only-the-exact-gateways-projection"></span>
<span id="4.-render-only-the-exact-gateway's-projection"></span>

### 5. Render only the exact gateway's projection

`apps/controller/src/worker/revision-inputs.ts:createRevisionCredentialResolver`

[ControllerWorker](../../apps/controller/src/worker.ts) supplies Compute with
`gatewayStartupCredentials`. The Worker checks the claim, grants and owner
around each `resolveCredential` call. The [OpenShell Driver](../../apps/controller/src/drivers/token-service/openshell/provider.ts)
uses [operator access](../reference/drivers/kubernetes-compute/gateway-credentials.md#openshell-operator-access)
to read the exact Provider. Both owners return a value and version in memory.

[Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
stages a Secret for this revision and sets `env[].valueFrom.secretKeyRef`.
A missing key prevents startup. The ConfigMap keeps the native reference.
Compute waits for the revision's Gateway Pods to stop before removing the copy.

In embedded OpenClaw, admission also checks that the model Source is static.
The Worker resolves it alongside the Configuration bindings. Compute selects
the provider's [model variable](../reference/harness-execution.md#harness-authentication).
Dedicated model delivery stays separate. Channels require dedicated execution.

For an embedded replacement, preparation stages its immutable ConfigMap without
requiring the old gateway to be healthy. The worker commits the selected Agent revision
before activation replaces the gateway Deployment and checks readiness. This lets
an explicit corrected deployment recover from a native SecretRef startup failure;
preparation alone is not proof that the replacement runtime is ready.

Kubelet sets each environment variable. OpenClaw resolves its native
`{ source: "env", provider, id }` reference.

The trusted worker reads canonical sources and manages Harness runtime projections; workload
ServiceAccounts have no Secret API verbs. A trusted workload writer can still
project namespace Secrets, so controller compromise remains outside workload isolation.

<span id="5-update-restart-or-remove"></span>
<span id="5.-update,-restart,-or-remove"></span>
<span id="5.-update%2C-restart%2C-or-remove"></span>

### 6. Update, restart, or remove

`packages/occ/src/secret-operations.ts:updateSecret`

[updateSecret](../../packages/occ/src/secret-operations.ts) serializes writes.
Kubernetes checks ownership and the resource version. Updating a value keeps
the same reference and leaves bindings, revisions and running Pods unchanged.

For coordinated channel replacement, stop the Agent before updating credentials
individually. If an update fails, repair it before deploying. For Gateway bindings
and embedded model Sources, update the Source and redeploy each consumer. A Pod
restart within a running revision reuses the staged copy.
[OCC TokenService](../../apps/controller/src/drivers/token-service/occ/driver.ts)
checks saved revision owners before replacing a static Source value.
Admission and replacement lock the Namespace and Source. Staged admission
serializes the owner check and write across Namespaces. Both PostgreSQL API
modes and the Worker check saved owners at startup.

If the model uses a Namespace Secret, update it and deploy each consuming Agent.
`KubernetesComputeDriver.deliverHarnessAuth` stages the current value for the new
revision before the Harness starts. After activation, verify a model request before
revoking the old key at its issuer. Pod restarts reuse the existing projection.
Revoking `operate` blocks new OCC admission. Existing Pods retain their credential.

[deleteSecret](../../packages/occ/src/secret-operations.ts) refuses Secrets referenced by
Agent drafts, selected revisions, or pending work. The `409` response and
`readSecret` show up to 50 references, ordered by kind and ID. OCC names references the
caller can read and counts the rest.

The Kubernetes Secret Driver checks ownership and sends DELETE with the stored UID and
current resource version. OCC removes the PostgreSQL record after the Driver confirms
absence. If a finalizer delays deletion, OCC returns `503` and keeps the record.
The Driver refuses updates and new projections while deletion is pending. Retry after the finalizer clears. OCC also retains the record if ownership changes.

Replacing the Gateway leaves the original Source with its owner. To revoke its use immediately,
stop the workloads or revoke the credential at its issuer.

## Debugging and Verification

- Read public Secret metadata without requesting or dumping values. Inspect safe
  ownership/UID metadata separately as an authorized operator; do not print
  `Secret.data`, complete process environments, or credential-bearing requests.
- A stored Secret with no ready gateway is valid. Update success does not imply
  delivery. Compare Agent revision/Pod identities and use noncredential sentinel values
  for restart assertions.
- On local failure, resolve any reported lock before rerunning with the same
  Agent name. Agent and Agent revision IDs print only after the model responds.
- Source selection, exact Namespace ownership, consumption authorization, missing
  material, and concurrent backend mutations fail closed. Do not retry a denial
  against another driver or model-key source.
- [Real Agent acceptance](../../tests/integration/harness-topology-k3d-real.test.mjs)
  requires explicitly selected PostgreSQL/Kubernetes, digest-pinned real runtime
  images, and an authorized model key. It must prove the native-ref negative control,
  genuine turn, and env restart behavior; mocked rendering is not that proof.
- Run focused conformance, API, startup, Helm, PostgreSQL Secret-state, real
  Compute, and real Agent suites when changing this flow's implementation. State
  skipped credentials, infrastructure, or runtime hooks as verification gaps
  rather than replacing them with mocked rendering.

## Related docs

- [SecretDriver implementation specification](../../specs/.archive/14-secret-driver.md)
- [Secret access architecture](../design/safeguards.md#secret-access)
- [Kubernetes deployment](../guides/deploy.md)
- [Set up an OpenShell Codex Agent](../guides/deploy/local-setup.md)
- [Configuration](../reference/configuration.md)
- [Kubernetes Secret Driver](../reference/drivers/kubernetes-secret.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-06 00:46: Explain interrupted replacement for Sources and direct Secrets. (authoring-run/827d8469-afe0-49dc-8fc0-e5b895e2400c - 1c61d0da77364795413924b83dc535b303ee9650)
- 2026-12-04 22:23: Check revisions after key replacement. (authoring-run/0c25eef1-da13-400e-81e4-a4a8b3454d9f - 9fb66bd7866502d31a6250e2d28866a681506839)
- 2026-12-04 20:15: Clarify Source access checks and use the standard flow diagram format. (authoring-run/36e000e5-1966-495f-a3be-15cba105f312 - d9aaaeb458a49fe50e54e15e8fd75aed34300c8f)
- 2026-12-04 20:15: Distinguish the Embedded Source from the direct Dedicated Secret during recovery. (authoring-run/fa175d4c-facb-41bf-898d-311a35be3d2b - 7a146e82a0fc6acd8e4d2602f0b78de52558654a)
- 2026-12-04 20:12: Shorten the entry points and First Agent recovery steps. (authoring-run/03af07bf-a661-4afe-9730-faf1513c3e6e - f6441bcd10f3694b9aa1d727827fd915a02d315b)
- 2026-12-04 18:56: Keep invalid resume records intact when selecting a model Source. (authoring-run/aa1a5759-d98e-48f8-83b4-13a38fe571c7 - 8d5eaf42a363458fa6442772372a79bdd394947b)
- 2026-12-04 18:34: Record pending model key replacement before PATCH. (authoring-run/659e87c3-d8c3-40e6-a97b-6d2a3d0df2f4 - ae00f5cb00cf7172c75e178a72ecc47340bb4e87)
- 2026-12-04 18:13: Preserve unrecognized resume records. (authoring-run/4b681a73-1df8-4782-989d-8ebf76118965 - b9be3836093a44642a59a007e8d865b0ecc82d24)
- 2026-12-04 18:02: Check saved Source and Secret IDs before First Agent reuses or replaces credentials. (authoring-run/7c6f27aa-2737-406b-8739-64bef71c5657 - 75cc238c9cf9d00bb7f82c67a2e8d5e52677d42c)
- 2026-12-04 17:29: Explain invalid saved Secret references. (authoring-run/4758b8a4-8580-43fc-856c-2a10fa6f297c - fe05e283cfe630415b2a425b961569143d2492de)
- 2026-12-04 16:47: Keep the complete PostgreSQL lookup check on the direct Codex path. (authoring-run/b14a8318-a87d-44a4-a956-c51e4a48ce82 - 30f02fe5be7b2bd8c4220b0b4a4ea361c926c695)
- 2026-12-04 16:03: Require complete Secret lookup output. (authoring-run/866a3d2c-4c32-4ee1-be05-d2dcac5dae96 - ea6f9492f0dcc726a142036f87cbb8b4a8456018)
- 2026-12-04 09:47: Trace static Source delivery to the Gateway and separate direct Harness Secrets. (authoring-run/893a4684-3dc1-4411-b2a4-bd4625289f55 - 30c9c8b491b6492e0a71ceb633a1c88a02018dec)

- 2026-12-04 09:30: Explain Client cleanup and delayed deletion. (authoring-run/7da68317-7aca-421d-850a-0f9a8927ba74 - 4591ed6aad61218fa9729252e53beb581904a2cd)
- 2026-12-04 08:58: Trace the OpenShell Provider read with the shared operator key. (authoring-run/a3240340-2544-46d7-a96a-401477a1aa7f - 17f59e94fb153c2d6506c3c499aede52d75a8e33)
- 2026-12-04 01:26: Identify the Worker operator mount. (authoring-run/f4cf615b-a84f-4e0d-8048-4dd8f5955ff7 - d6e0b1fb9d87c85d1a502d8464b0d36c9c046f5a)

- 2026-12-02 19:57: Trace OpenShell Source resolution and the revision copy. (authoring-run/2223a603-f90c-4a96-b565-5433a4d4fb6a - 7d7b1952e62c86c89c06827361c3d8fbf1bd0699)
- 2026-11-30 11:04: Clarify first-Agent authentication failure. (authoring-run/eecdf67e-f323-49aa-970b-30933b04d342 - 66bd721e1c291dc60b1a38e21c2cec70773a28d9)
- 2026-11-26 17:37: Confirm Kubernetes Secret absence before removing its OCC record. (authoring-run/f45ede94-8b6c-4c71-86c4-3cf15cd0540c - 972a23356848ff30bc40eaa375536eb1424eddca)
- 2026-11-26 10:21: Describe Slack Source delivery separately from remaining Namespace Secret bindings. (authoring-run/289d45aa-7fc1-43db-bc12-472d3ac827c5 - 3733308f3a1a47555563c351f97f5113c8993091)
- 2026-11-21 16:05: Allow simple formatting in assistant nonce proof. (authoring-run/1065fff4-04fa-4b9e-b140-4ed9dbdde80f - ff770f5bef21b30cc12018e776add31a606d6f0d)

- 2026-11-20 19:04: Refresh sources. (authoring-run/8a8bde8b-71de-4de5-80bf-e32f0e335c34 - 220f62d86ceb3dfc6f66dbee7c6f86cda50e5d05)
- 2026-11-20 16:35: Point Configuration binding writes to their OCC module. (authoring-run/a6c7283a-ee8f-4603-ad88-67df4c2f9eea - 81cdb33c3d2d2ba64dfd783b0216b5dbcfebe395)
- 2026-11-20 16:31: Update OCC Secret operation source pointers. (authoring-run/458791ca-cb2c-4838-b771-39a35c8aa29c - 8eb97c71e0aa0b84779e19f9bbacc2d37f22fa14)
- 2026-11-16 14:46: Bind the first-Agent helper to confirmed Installation state and use authenticated IAM operations for exact model credential grants. (authoring-run/c2d26d3b-d809-484b-b391-f6736ce6c822 - 6255bbe8fe564e52941b311a7ce8ce8699d1f236)

- 2026-11-11 08:41: Compensate confirmed but refused Installation-private Secret creation without changing ordinary ownership or cleanup custody. (authoring-run/ed486d39-4be4-45b1-a9ac-46e7f93d38bc - 228632a152f96c22a4d7c9aa7554c6ba22911bd4)

- 2026-11-10 17:23: Require inspected recovery for existing first-Agent locks; preserve creator-only cleanup. (authoring-run/d6e637ad-6f81-4bcd-9a8e-c6bc1e9bff7b - 6e4cf8ff54412aa15773039ffc471e029a8dbfa8)

- 2026-11-10 12:13: Distinguish first-Agent deployment policy refusal, authentication failure, and other failure advice. (authoring-run/c16642a2-889c-409e-833b-d6afc7957d68 - 3c5686897dcb09293562aa30d1a2cecaacc71353)
- 2026-11-09 22:31: Document bounded first-Agent failure evidence, fixed diagnostic classifications, and exact Gateway stream ownership. (authoring-run/9e4bd520-55c8-4edd-bde2-4c149544135a - 3eae65fcdfe89b0ee7c1d6eaf757c8dddcdfefb9)
- 2026-11-09 13:02: Require current Local Setup browser settings independently of the Sandbox Driver in the accompanying first-Agent fix. (authoring-run/4c855680-1f37-4507-8ded-fa8be08d1be2 - 8adaa729fa03df318246a2ba3318aae51c603f8d)

- 2026-11-01: A Secret create refused as not sent runs no cleanup read and keeps its `503`. (fix-3108, finding 3108)

- 2026-11-01 08:10: Secret create, update and delete send no Kubernetes call after the 12-second write budget. (fix-3106b, finding 3106)

- 2026-10-29 19:38: Keep local first-Agent records owner-readable under restrictive umasks. (authoring-run/d5feb6ab-c39d-4b0f-9af9-d6aec0acfb42 - cadab7afee966df8ff7a13250df443404ae76314)

- 2026-10-16 01:36: Combine the OpenShell workspace guard with credential-independent Codex permissions. (authoring-run/3cfe533a-7ff7-4f25-ba91-7a0fc8bc35b6 - 5af46154157b7da222e2dd9839fd1bcb741c3056)

- 2026-10-16 00:10: Align the first-Agent revision guard with the selected OpenShell workspace while preserving exact drift checks. (01a11d95-ebef-76e1-b9b9-9d3d2e88e99e - 22e779fab82cccc65cadf5b518a881278f2f62f9)

- 2026-10-15 09:40: Align first-Agent revision validation with OpenShell full access for API-key and PAT sources. (authoring-run/7eb24321-3670-4154-adde-41a0f1b36728 - 7d777fb82e9af717fe40c46b6602df9851ec519e)

- 2026-10-13 15:07: Align the first-Agent revision check with OpenShell's explicit user approval reviewer in the accompanying helper fix. (authoring-run/503e74ea-e82a-4d1a-8081-fcf4fc4e6868 - 05a515c7f57faf3a870b7265b2792c407c0c4305)

[Secret storage and delivery documentation history](secret-storage-and-delivery/history.md) preserves the older dated entries.
