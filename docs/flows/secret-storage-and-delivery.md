---
created: 2026-08-28
updated: 2026-12-11
last_updated_session: authoring-run/22734f1b-ef91-4d3b-996c-175c8793285b
---

# Secret Storage and Gateway Delivery Flow

## Overview

An operator selects a static Credential Source for each Gateway environment
variable. OCC records the Source ID. At deployment the Worker reads the value
from the selected TokenService. Compute gives only that revision's Gateway
a copy. In embedded OpenClaw, the Harness and its tools share that Gateway.

The Source and the copy have different lifetimes. The selected TokenService
owns the Source. Kubernetes Compute owns the copy. A Source update does not
change the environment of a running process.

## Entry Points

`packages/occ/src/credential-source-operations.ts:createCredentialSourceOperations`

- [Register a Source](../reference/credential-sources.md#register-a-source) through the Console or API.
- [Bind a Gateway variable](../reference/configuration/secrets.md#secret-bindings) in the Agent's Configuration.
- [Deploy the Agent](../reference/agents/deployment.md) to read the selected version.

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

### 1. Store the credential with its owner

`apps/controller/src/composition/token-service.ts:installTokenServiceDriver`

[Installation validation](../../apps/controller/src/composition/installation-config.ts)
allows `drivers.secret` to be absent only with OpenShell TokenService.
At startup, OCC checks the selected owner's store identity. If the OpenShell
Gateway is unavailable, OCC cannot substitute its own store.

[Source operations](../../packages/occ/src/credential-source-operations.ts)
authorize the caller in the exact Namespace. OCC saves the Source ID, owner
and metadata. The API does not return the value.

- [OCC TokenService](../../apps/controller/src/drivers/token-service/occ/driver.ts)
  stores the value through the [Secret Driver](../reference/drivers/secret.md).
  The address identifies the Installation and owner. A Namespace Source and an
  Installation Client can share the backend without sharing an address.
- [OpenShell TokenService](../reference/drivers/kubernetes-compute/gateway-credentials.md#openshell-operator-access)
  uses its own storage. Both the API and Worker need the configured operator
  access for operations that require a usable value. After rechecking Provider
  ownership, the [operator read](../../apps/controller/src/drivers/token-service/openshell/provider.ts)
  rejects an expired value. Only static Sources may omit the expiry. A ready
  renewal status can describe a newer token than the one read.

See [static Source storage](token-service-static-custody.md) for registration
and recovery.

### 2. Select a recipient

`packages/occ/src/configuration-operations.ts:createConfigurationOperations`

A Configuration binding names a Gateway variable. A [model binding](native-service-account-credential-delivery.md)
names the Source for the Harness. A Channel proxy account supplies Envoy. Each use
requires its own authorization. A separate Gateway does not receive a Dedicated
model key through the Harness binding.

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

### 4. Grant the first local Agent access to its model credential

`scripts/first-agent.ts:ensureModelCredentialGrant`

[First Agent](../../scripts/first-agent.ts) checks the saved binding and the
selected Installation before enrollment or replacement. An incomplete lookup
cannot establish that a Source is missing. The command stops in that case.
First Agent grants the Agent permission to use the selected Source. Embedded
OpenClaw and plain Kubernetes Codex receive a static key directly. Both paths
require `--development` each time First Agent deploys because tools can read
the key. First Agent checks the choice before asking for or replacing the key.
On retry, it can resume an accepted deployment without that flag. If it needs
a new deployment, it checks the flag before restoring a grant or transport
credential. Codex with OpenShell uses Credential Proxy.

Use the [Local Setup guide](../guides/deploy/local-setup.md) for the supported
profiles and [deployment recovery](../guides/operate/local-setup-troubleshooting.md#first-agent-deployment-fails)
for a failed first turn.

### 5. Deliver a startup copy

`apps/controller/src/worker.ts:resolveStartupSource`

The [Worker](../../apps/controller/src/worker.ts) checks the admitted owner and
current grants. It calls `resolveCredential` on that TokenService. TokenService
returns a usable value and its version. A Gateway startup binding accepts only
a ready static Source. A refresh token or a signing key used to issue another
credential stays with TokenService.

[Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
stages the Gateway values in a Kubernetes Secret for that revision, even
when the Installation has no Secret Driver. The Gateway Pod references the
staged keys in its environment. Compute checks authorization before launch.
A replacement Pod can reuse the same revision's copy.

OCC checks the revision's [development choice](../reference/agents/deployment.md#development-mode)
before it lets Agent tools read a usable credential. Embedded OpenClaw
shares the Gateway environment. With a separate Gateway, its Configuration
bindings stay in the Gateway Pod. Workload managers who can change Pods in
that namespace remain trusted.

### 6. Replace, withdraw or delete

`apps/controller/src/drivers/token-service/occ/driver.ts:updateSource`

- Replace a static Source through TokenService. Deploy a new revision to pick
  up the new value. A Proxy that supports renewal has its own update path.
- [Withdraw access](../reference/credential-sources/withdrawal.md) to prevent
  new use. Stop or retire the affected revision to remove an existing startup
  copy. Compute waits for the recipient to stop before deleting the copy.
- Delete the Source through its owner. Removing an Agent does not delete a
  reusable Source. For OCC storage, deletion must confirm absence. A Kubernetes
  finalizer can delay it. Retry through the owner after the object disappears.

[OCC TokenService](../../apps/controller/src/drivers/token-service/occ/driver.ts)
checks saved revision owners before replacing a static Source value.
Admission and replacement lock the Namespace and Source. Staged admission
serializes the owner check and write across Namespaces. Both PostgreSQL API
modes and the Worker check saved owners at startup.

## Debugging and Verification

Check the exact Source ID, Namespace, selected owner and both principals'
grants. For an unexpected value after replacement, compare the running revision
with the new deployment. Use a provider operation that distinguishes the two
versions. Keep values out of logs and diagnostics.

## Related docs

- [Source lifecycle](credential-source-lifecycle.md)
- [Kubernetes Secret Driver](../reference/drivers/kubernetes-secret.md)
- [Gateway startup credentials](../reference/drivers/kubernetes-compute/gateway-credentials.md)
- [Channel egress](channel-egress.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-11 07:41: Check expiry after the OpenShell operator read. (authoring-run/22734f1b-ef91-4d3b-996c-175c8793285b - 13bd4ad025a90f2c44a7c2f1b06a179ad691a774)
- 2026-12-08 11:55: Trace OpenShell storage and Gateway delivery without a Secret Driver. (authoring-run/461dff1c-302c-404d-9310-aecf14224aa3 - 7300eac0d715409d25ba8f2a5fa482479c258044)

- 2026-12-07 22:24: Require opt-in for each direct First Agent deployment. (authoring-run/c4b688f4-f7c1-4097-a482-080c405d9698 - cf05ac70fe37e165ddec22b873720724e2b373c3)

- 2026-12-05 05:49: Clarify the first model grant and which workload receives the key. (authoring-run/4f6c8999-e011-45e6-b783-bd3bf0d624ad - 1c76efa6ea5218831778a5515e1c5b1c3b7ce0ac)

- 2026-12-05 05:42: Separate standalone Secret storage from model and Gateway delivery. (authoring-run/1f50850f-8048-4393-8600-3deb7a52a3b5 - 4ee79c7f25f88d07c9a93c39a3d19b718457c843)

- 2026-12-05 05:17: Trace Source storage and recipient-specific delivery after retiring public Secrets. (authoring-run/4f6c8999-e011-45e6-b783-bd3bf0d624ad - 5b37dc5a04a4170a2c9e877b49dcf76ff0b8cf77)

- 2026-12-04 23:33: Confirm cleanup after Kubernetes returns a rejected Secret. (authoring-run/4f4015df-78d6-40c5-88e2-3bf223480fe8 - cba0ad3f0ff84d1264d03d6edcdc2fa22437a827)
- 2026-12-04 22:23: Check revisions after key replacement. (authoring-run/0c25eef1-da13-400e-81e4-a4a8b3454d9f - 9fb66bd7866502d31a6250e2d28866a681506839)
- 2026-12-04 20:15: Clarify Source access checks and use the standard flow diagram format. (authoring-run/36e000e5-1966-495f-a3be-15cba105f312 - d9aaaeb458a49fe50e54e15e8fd75aed34300c8f)
- 2026-12-04 20:15: Distinguish the Embedded Source from the direct Dedicated Secret during recovery. (authoring-run/fa175d4c-facb-41bf-898d-311a35be3d2b - 7a146e82a0fc6acd8e4d2602f0b78de52558654a)
- 2026-12-04 20:12: Shorten the entry points and First Agent recovery steps. (authoring-run/03af07bf-a661-4afe-9730-faf1513c3e6e - f6441bcd10f3694b9aa1d727827fd915a02d315b)
- 2026-12-04 18:56: Keep invalid resume records intact when selecting a model Source. (authoring-run/aa1a5759-d98e-48f8-83b4-13a38fe571c7 - 8d5eaf42a363458fa6442772372a79bdd394947b)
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
