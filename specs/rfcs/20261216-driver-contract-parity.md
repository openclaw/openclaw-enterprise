---
status: Proposed
implementation_status: Not implemented
author: kevinlin-openai
---

# One contract per Driver capability

- **ID** RFC-20261216-driver-contract-parity
- **Created** 2026-12-16
- **Related** [Driver configuration contributions](0022-driver-configuration-contributions.md) and [shared Sandbox network policy](20261215-shared-sandbox-network-policy.md)

## Summary

An operator who selects a different implementation of the same Driver
capability must be able to keep the same configuration for every shared
feature. With the same inputs, permissions and resource state, every
implementation must apply the same defaults and decisions and deliver the
effects the contract guarantees. If a Driver cannot honor a request, it
must identify the unsupported requirement and refuse it.

## Motivation

OpenShell and Strands Box once used different network policy formats.
Administrators had to repeat managed destinations in Box settings.
The control plane also had two ways to represent whole-Agent access.
[The Sandbox change](https://github.com/openclaw/openclaw-enterprise/pull/8805)
removed both differences. The [Driver registry](../../packages/occ/src/configuration-registry.ts)
checks who owns a configuration contribution. Registration alone cannot tell
whether two implementations give an omitted field the same meaning.

## Goals

1. Let callers use a shared feature without learning which provider implements it.
2. Give each decision one owner across configuration, execution and recovery.
3. Make unsupported behavior visible before it can change the requested effect.

This proposal covers bundled and installed implementations of the same
[Driver capability](../../packages/contracts/src/drivers/index.ts). It does
not require identical infrastructure, a live provider switch or data migration.

## Proposal

### Review a new implementation

Start with a working request for the existing implementation. Change only
the Installation's provider selection and connection settings. If the
caller has to rewrite the request, identify the contract gap before coding.

| Rule                              | What the author must do                                                                                                                                                                                                                                                     |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1. Reuse the interface           | Use the same resource, operations, API routes, configuration keys, field names, types, units and response fields. Keep CLI flags, Console labels and actions consistent across providers. Use declared capabilities instead of branching on provider names.                 |
| R2. Define defaults once          | The capability contract defines required fields, omission, empty values, nulls, precedence, normalization and limits. Reuse its schema and validation. Apply defaults in the owning operation. A provider package, example or UI control cannot choose a different default. |
| R3. Ask for each decision once    | Derive access from the resource that authorizes it. Preserve independent approvals even when their effects coincide. Never require a second allowlist, mode or selector to express the same permission.                                                                     |
| R4. Share the decision logic      | The resource owner computes the effective request. Use the same implementation for preview, save, deployment and supported live changes. Pass the result and its restrictions to each Driver. Drivers translate and enforce that result without reconstructing it.          |
| R5. Preserve lifecycle guarantees | Keep the same version checks, retry behavior, confirmation, audit, withdrawal and cleanup rules. Distinguish saved intent from confirmed effects. Recheck mutable authority before acting on saved work.                                                                    |
| R6. Declare limits                | Use the contract's capability discovery and error model. Refuse unsupported combinations at the earliest reliable check. Never ignore a field, widen access, silently drop part of a request or switch providers.                                                           |

The [configuration contract](../../docs/reference/drivers/selection.md#configuration-definitions-and-discovery)
allows provider settings for connecting to or operating a backend. A useful
test is whether the setting changes **what the caller requests**. If it does,
it belongs in the shared contract. For example, a Kubernetes namespace and a
Vault mount can differ. Both [Secret Drivers](../../docs/reference/drivers/secret.md#method-delete)
must confirm deletion and accept a retry after deletion. The OpenClaw
Control Plane (OCC) keeps retirement pending when the outcome is unknown.

### Handle a provider difference

A Driver that cannot meet a required guarantee must not advertise that
capability. An optional feature can vary only where the contract defines
that choice. Expose availability through discovery. The Installation
selects the Driver.
Discovery and preview confer no write authority. The resource owner must
check permissions on each operation and apply the same redaction rules
and safe field errors across clients.

Verify whether a limit comes from the backend, its integration or a
platform requirement. Fix an avoidable integration limit in the Driver.
If the contract lacks a necessary distinction, [submit an RFC](../../docs/contributing/rfcs.md)
before implementation. Document the trigger, refusal, supported alternative
and verification. Do not introduce a provider-specific API or compatibility
parser to hide the difference.

### Apply the rules to network policy

OpenShell and Strands Box use [`policy.networkPolicies`](../../docs/reference/sandbox-policies.md#network-rules)
for Installation defaults. Both contribute [`(agent, sandbox-network-policy)`](../../docs/reference/sandbox-policies.md#discovery-and-preview)
for Agent additions. The resource owner supplies the API and actions.
With editing enabled and policy version 2, an editor with
[policy permissions](../../docs/reference/sandbox-policies.md#authority-and-admission)
can preview this request on either Driver.

```http
POST /namespaces/{namespaceId}/agents/{agentId}/sandbox-policy/networking/validate
Content-Type: application/json

{
  "expectedVersion": 2,
  "additions": [
    { "id": "docs", "host": "docs.example.com", "ports": [{ "from": 443, "to": 443 }] }
  ]
}
```

| Case                                                                                                                                                              | Required result                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The Installation ceiling covers every process at this host and port.                                                                                              | Preview returns `binary: "/**"` and writes nothing. Omitted Installation `binaries` has the same scope. There is no `subject: agent` alternative.                                                                                                 |
| The ceiling is empty or covers only curl.                                                                                                                         | Both refuse the whole-Agent addition with `OUTSIDE_CEILING`. A default selector grants no authority.                                                                                                                                              |
| The caller specifies `/usr/bin/curl` within the ceiling.                                                                                                          | OpenShell can enforce that selector. Box refuses it because it cannot distinguish executables.                                                                                                                                                    |
| The operator configures [public Git reads](../../docs/reference/repository-credentials/public-git-reads.md#select-the-default) on OpenShell or managed stock Box. | Omitting `sandboxNetworkPolicyDefaults` enables public Git reads unless a rule conflicts. `[]` disables optional defaults. Pinning `[github-public-git]` rejects conflicts. Separately, `policy.networkPolicies: []` supplies no custom defaults. |
| A managed binding restricts an exact host on 443 and an ordinary addition covers 443 and 8443.                                                                    | Only the approved request remains on 443. Port 8443 keeps its address limits. The saved addition stays intact. Withdrawal cannot reopen 443.                                                                                                      |

OCC [computes the remaining ports](../../packages/occ/src/agent-deployment-admission.ts)
for both Drivers. One grant can contain ports with different address limits.
A wildcard ceiling permits only public answers. Exact approval can permit
private addresses. Protected destinations remain denied. A Driver must
preserve those distinctions through native rendering and address changes.
OCC rejects a wildcard that covers a credential route it cannot safely narrow.

A network grant never authorizes credential injection. OCC checks the
model preset or Connection Template and access to the Source. Requiring a
separate Box endpoint list would duplicate that decision. A repository grant
can authorize the [exact anonymous metadata read](../../docs/reference/repository-credentials/access-levels.md#public-repository-metadata)
without a second ceiling entry. If a Plugin requests the same read, OCC
keeps its approval separately. The [Worker](../../apps/controller/src/worker.ts)
rechecks the Plugin's authority on recovery even if the repository grant remains.

Drivers own native enforcement, safe replacement and confirmation.
Box derives Kubernetes egress rules from approved destinations. Operators
do not select a second network mode for hostnames or IP addresses. Box
supports HTTP and HTTPS on configurable ports. This does not imply support
for arbitrary TCP.
[Box](../../docs/reference/drivers/strands-box.md#known-limitation-for-private-https-on-port-443)
can refuse a private destination when another hostname shares its port.
[OpenShell](../../docs/reference/sandbox-policies.md#desired-and-applied-versions)
can apply eligible changes live. Box requires redeployment. Neither may
report a saved rule as active before enforcement is confirmed.

Document [provider risks](../../docs/reference/drivers/credential-proxy.md#limits)
outside the shared guarantees. OpenShell can inject a credential on a
matching plaintext request. Box can forward an opaque placeholder unchanged.
Neither behavior grants authority to use a credential on a different route.

## Interface changes

### APIs

No changes.

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

Apply R1–R6 to new implementations and changes to shared features.
Use existing capability interfaces and resource owners. No new methods
or settings are required by this proposal.

## Simplifications

Reuse the existing schema, resource operations and conformance cases.
A separate adapter for each Console form would leave API clients and
Workers to reconcile the same differences. A single provider-neutral
storage or enforcement engine would duplicate work the Drivers already own.

## Acceptance Criteria

Use the same conformance cases for every implementation of a capability.
For a first implementation, record the cases with the contract.

- **AC-1 (R1–R2)** With equivalent Installations and permissions, submit
  identical explicit, omitted, empty and invalid inputs through supported
  clients. Compare normalized values, status, field errors and saved state.
  Record the common request and outcomes side by side.
- **AC-2 (R3–R5)** With real backends, exercise a normal operation, a
  denied request, a retry after interruption and cleanup. Verify the
  external effect, its scope and the reported state. For shared grants,
  revoke one approval and confirm recovery still checks each owner.
- **AC-3 (R6)** Try an unsupported request through the API and inspect
  the Console action where available. Verify that a refused edit names
  the limit and leaves saved state unchanged. If enforcement becomes unsafe
  after admission, verify that the Driver blocks the affected access.

## Delivery and verification

If accepted, use these criteria in [Driver reviews](../../docs/contributing/driver-development.md).
Record the tested revision, backend, exceptions and any unverified outcomes.
The [Sandbox network scenario](../../docs/testing/sandbox-network-policy.md)
illustrates this proof. This RFC proposes a common review rule. It does
not certify every current Driver.

## Manual Notes

## Changelog

- 2026-12-16 11:39 — Propose one contract and shared verification for each Driver capability. (authoring-run/7b4c1c11-e42c-47cb-b8e9-5cbf8ed2601e - 84d40ca0ee0b1a7a94852a8bac3255fe36b8cebb)
