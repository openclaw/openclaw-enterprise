---
status: Proposed
implementation_status: Implemented
author: kevinlin-openai
---

# Platform Drivers and Kerberos

- **ID** RFC-20261202-platform-driver
- **Created** 2026-12-02
- **Delivery** [Implementation PR](https://github.com/openclaw/openclaw-enterprise/pull/8536), [plan](../plans/20261202-platform-driver.md) and [reference](../../docs/reference/drivers/platform.md). Kerberos qualification remains separate.
- **Related** [Namespace lifecycle](0035-namespace-driver-lifecycle.md), [Driver selection](../../docs/reference/drivers/selection.md), [Agent deployment](../../docs/reference/agents.md)

<a id="problem-and-decision"></a>

## Summary

Platform Drivers let Installation operators add sidecars, init containers,
volumes and approved labels to the Kubernetes Pod of an Agent's OpenClaw
Gateway. Agents select registrations by ID. Kubernetes Compute applies them
when it deploys the Gateway.

## Motivation

A customer needs a daemon to renew Kerberos tickets and publish a cache.
OCE owns the [Agent Gateway](../../docs/design/workloads.md), even when a
Sandbox provider such as OpenShell owns the Harness Pod. Running the daemon
beside the Gateway avoids changing the provider's workload or rebuilding
the Gateway image. A separate extension is needed to deliver files to tools
in a dedicated Harness.

<a id="scope"></a>

## Goals

- Compose multiple registrations on a dedicated Agent's OCE-managed Kubernetes
  Gateway. Support native and OpenShell-managed Harnesses.
- Allow a daemon, one-time setup, data mounts or Pod labels independently.
- Apply edits through normal Agent redeployment. Isolate each revision's
  configuration, credentials and network grants.

## Non-goals

Exclude embedded execution, which shares the Gateway runtime with the Harness.
Do not patch Harness workloads, install Gateway extensions, transfer files
between Pods or configure a service mesh. Exclude arbitrary Pod patches,
live mutations, external Deployments, tenant code and cross-Namespace references.
Customers own the broker, directory accounts and Key Distribution Center (KDC).

<a id="design"></a>

## Proposal

### Routing declaration and four lifecycle hooks

Add `platform` to the [registry](../../packages/contracts/src/drivers/index.ts).
`drivers.platform` defaults to `[]`. Instantiate `KubernetesManifestPlatformDriver`
per unique ID. Prepare in Installation order. Report missing IDs and block dependent work.

```ts
interface GatewayContribution {
  readonly registrationId: string;
  readonly manifest: PlatformManifest;
}

interface PlatformDriver extends Driver {
  readonly capability: "platform";
  enableRouting(): readonly NetworkDestinationRule[];
  ensureNamespace(context: PlatformNamespaceContext): Promise<void>;
  prepareRevision(context: PlatformRevisionContext): Promise<GatewayContribution>;
  cleanupRevision(context: PlatformRevisionContext): Promise<void>;
  deleteNamespace(context: PlatformNamespaceContext): Promise<void>;
}
```

Hooks receive Installation, Namespace, registration, settings and cancellation.
Revision hooks add Agent and revision IDs and frozen inputs. Support retries
across Worker restarts.

1. **Setup.** Use the [Namespace coordinator](../../packages/occ/src/namespace-lifecycle.ts).
   Run registrations after existing participants. New Namespaces wait. Queue
   existing Namespaces under Installation authority. Retry independently.
2. **Prepare.** Each Driver returns a typed `GatewayContribution` containing
   its registration ID and validated manifest. Check the combined Gateway
   configuration, policy and pinned inputs before stopping a serving predecessor.
   Compute owns Kubernetes writes. It uses the same frozen contributions
   whenever it renders the Gateway during preparation, activation or repair.
3. **Clean up.** On stop, replacement, withdrawal or terminal failure, Compute
   stops consumers and removes revision copies and grants. OpenClaw Control
   Plane (OCC) calls cleanup in reverse order, including interrupted preparations.
   Retry failures. Absence is success. Preserve successors.
4. **Delete.** After revisions drain, call `deleteNamespace` in reverse order
   before Compute releases infrastructure. Preserve operator assets.

The Gateway Deployment and ServiceAccount belong to the Agent across revisions.
Resolve the Gateway namespace and cluster independently of Harness placement.
Stage copies there and select the Gateway role, Agent and revision for grants.
Never apply candidate settings to a predecessor that still serves.

### Declare network destinations

Use the [Channel Driver signature](../../packages/contracts/src/drivers/channel/index.ts).
Each registration's `enableRouting()` returns its `destinations` or `[]`
without side effects. At admission, OCC calls selected registrations,
[normalizes](../../packages/contracts/src/network-destination.ts), deduplicates
and freezes their TCP rules.

Compute checks Installation restrictions and [Gateway network controls](../../docs/reference/drivers/kubernetes-compute/networking-and-isolation.md).
Reject denied routes, channel-policy conflicts and unenforceable destinations
before replacement. Native NetworkPolicy accepts IP addresses and CIDRs.
A grant applies to **all containers in the Gateway Pod**. Sidecars also
inherit Gateway egress and share its loopback interface. Treat sidecars as
trusted code. Do not expose unauthenticated local control endpoints. An empty
list adds no access. Preserve DNS, existing routes and Harness policy.

### Register a Platform Driver

```yaml
drivers:
  platform:
    - id: kerberos
      manifestPath: /etc/oce/platform/kerberos.yaml
    - id: monitoring
      manifestPath: /etc/oce/platform/monitoring.yaml
```

Select Kerberos on the Agent draft.

```yaml
platformDrivers: [kerberos]
```

Each path names one operator-owned, read-only manifest. Reject unknown fields,
duplicate keys, inline credentials and unapproved images. Never execute
templates or send raw YAML to Kubernetes.

| Field            | What Compute accepts                                                                                                                                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sidecars`       | Digest-pinned images, command, arguments, environment, mounts, resource limits and native probes. Run each daemon as a [restartable init container](https://kubernetes.io/docs/concepts/workloads/pods/sidecar-containers/). |
| `initContainers` | One-time setup without probes. Finish before dependent sidecars start.                                                                                                                                                       |
| `volumes`        | Size-limited memory volumes, approved immutable ConfigMaps in the Gateway namespace and projected ServiceAccount tokens.                                                                                                     |
| `gateway`        | Read-only data mounts and non-secret environment values for the Gateway container.                                                                                                                                           |
| `podLabels`      | Approved key and value pairs on the Gateway Pod template only.                                                                                                                                                               |

Keep token automount disabled. Isolate sidecars from Gateway state, credentials,
plugins and node bindings. Reject undeclared volumes, overlapping paths,
duplicate variables, host access, privilege escalation and identity changes.
Scope resource names to the registration and revision.

Set `restartPolicy: Always` on sidecars. A startup probe can delay Gateway
startup. A readiness failure removes the Pod from ready Service endpoints
while the Gateway keeps running. A liveness failure restarts the sidecar.
Never wait for Harness enrollment or file delivery in a Gateway startup probe.

### Select Pod labels

The Installation operator sets `platformPolicy.podLabels` to a map of keys
to allowed values, for example `{ "mesh.example.org/enroll": ["enabled"] }`.
By default no labels are allowed. A manifest selects one value per key.

```yaml
version: 1
podLabels:
  mesh.example.org/enroll: enabled
```

Reject conflicting values and reserved Kubernetes or OCE keys, including
ownership, selectors and network policy labels, even if listed. Never change
Deployment selectors, Namespace labels or Harness metadata. Review any
admission or network policy a label triggers before approving it.
Cluster operators own admission webhooks and mesh infrastructure.

### Project a ServiceAccount token

A sidecar may mount a [projected token](https://kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/)
for the Gateway's existing ServiceAccount. Validate audience and lifetime
against Installation policy. Operators must list every Kubernetes API audience
in `platformPolicy.apiServerAudiences` and approve a disjoint set of broker
audiences in `platformPolicy.tokenAudiences`. Reject API server and OCE audiences, mixed
sources, extra consumers, absolute or escaping file paths and `subPath`.
Only the designated sidecar mounts the read-only token directory. The kubelet
rotates tokens. Reopen the file before authentication. Never persist or log
token bytes. Rotation does not authorize a revision.

### Kerberos reference configuration

The customer broker verifies the token's issuer, audience, expiry and bound
Pod identity. It maps the Gateway ServiceAccount to a principal for one Agent
and environment. To distinguish revisions, verify the Pod UID against trusted
workload metadata. The ServiceAccount alone is stable across redeployments.

The customer daemon obtains and refreshes a keytab directly from the broker.
It keeps the keytab and ticket-granting ticket (TGT) in private memory.
OCE never imports a keytab or creates a Credential Source. Only the approved
service-ticket cache reaches the Gateway. The proposed flow ends there.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryTextColor: "#344054"
    lineColor: "#8B949E"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    nodeSpacing: 28
    rankSpacing: 32
    padding: 14
    subGraphTitleMargin:
      top: 10
      bottom: 14
---
flowchart TB
  subgraph Customer["Customer infrastructure"]
    Broker["<b>Credential broker</b><br/>Verifies Pod identity"]
    KDC["<b>Kerberos KDC</b><br/>Issues tickets"]
  end
  subgraph Pod["Agent Gateway Pod"]
    Token["<b>Projected token</b><br/>Broker audience"]
    Daemon["<b>Customer sidecar</b><br/>Private keytab and TGT"]
    Cache["<b>Memory volume</b><br/>Service ticket cache"]
    Gateway["<b>OpenClaw Gateway</b><br/>Read-only mount"]
    Token -.->|sidecar only| Daemon
    Daemon -.->|atomic replacement| Cache
    Cache -.->|read only| Gateway
  end
  Broker -.->|after token verification| Daemon
  KDC -.->|issues tickets| Daemon
  classDef integration fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  classDef trusted fill:#F1EEF5,stroke:#A091AD,color:#3A3243
  classDef file fill:#EDF2F7,stroke:#879AB0,color:#25364A
  class Daemon,Gateway integration
  class Broker,KDC trusted
  class Cache,Token file
  style Pod fill:#FAFBFC,stroke:#D8DEE6
  style Customer fill:#FAFBFC,stroke:#D8DEE6
```

This example uses a broker at `10.20.0.10` and a KDC at `10.20.0.11`.
Use the customer's HTTPS identity, TCP KDC configuration, approved ConfigMap
and image digest.

```yaml
version: 1
destinations:
  - destination: { kind: ip, address: 10.20.0.10 }
    ports: [443]
  - destination: { kind: ip, address: 10.20.0.11 }
    ports: [88]
volumes:
  - name: broker-identity
    projected:
      sources:
        - serviceAccountToken:
            audience: credential-broker
            expirationSeconds: 3600
            path: token
  - name: config
    configMap: { name: reports-krb5-v1 }
  - name: private
    emptyDir: { medium: Memory, sizeLimit: 4Mi }
  - name: tickets
    emptyDir: { medium: Memory, sizeLimit: 4Mi }
sidecars:
  - name: renew
    image: registry.example.test/tickets@sha256:<digest>
    command: [/usr/local/bin/ticket-daemon]
    args:
      - maintain
      - --broker=https://broker.example.test
      - --identity=/run/identity/token
      - --service=HTTP/reports.example.test@EXAMPLE.TEST
      - --cache=/run/tickets/cache
    startupProbe:
      exec:
        command: [/usr/local/bin/ticket-daemon, check-cache, --cache=/run/tickets/cache]
      periodSeconds: 5
      failureThreshold: 12
    livenessProbe:
      exec:
        command: [/usr/local/bin/ticket-daemon, check-health]
      periodSeconds: 10
    env:
      - { name: KRB5_CONFIG, value: /etc/krb/krb5.conf }
      - { name: KRB5_KTNAME, value: "FILE:/run/private/client.keytab" }
      - { name: KRB5CCNAME, value: "FILE:/run/private/tgt" }
    volumeMounts:
      - { name: broker-identity, mountPath: /run/identity, readOnly: true }
      - { name: config, mountPath: /etc/krb, readOnly: true }
      - { name: private, mountPath: /run/private }
      - { name: tickets, mountPath: /run/tickets }
gateway:
  volumeMounts:
    - { name: tickets, mountPath: /run/tickets, readOnly: true }
  env:
    - { name: KRB5CCNAME, value: "FILE:/run/tickets/cache" }
```

The daemon checks the client and service before atomically replacing the
cache. It renews credentials without redeployment. On confirmed denial it
removes the cache immediately. On temporary failure it retries and discards
expired tickets. Its health check measures progress independently of broker
and KDC availability. A directory mount exposes each replacement.

## Interface changes

### APIs

[Agent create and update](../../packages/contracts/src/api/routes.ts) accept
`platformDrivers?: string[]`. Reject duplicates, unknown IDs and objects.
Default new and legacy Agents to `[]`. [PATCH](../../docs/reference/agents.md#editable-configuration)
accepts this field alone. Omission preserves selection. A list replaces it.
Deploy `[]` to detach. Reads return draft IDs on Agents and frozen IDs on
revisions. No credential API is required.

For guarded first deployment, pass the selected IDs in draft order as
`expectedPlatformDrivers`. Omission expects an empty selection. Reject a
changed selection and bind the same expectation to receipt recovery.

### IAM

Keep [Agent authorization](../../docs/reference/authorization.md) and existing
[development-mode requirements](../../docs/reference/agents/deployment.md#development-mode).
Unsandboxed Kubernetes Agents still require `development: true`, even for
data-only mounts. A Gateway-only registration adds no such requirement to
an otherwise eligible sandboxed Agent. Operators control registrations, approved
labels, images, destinations and audiences. Agent editors select only IDs.
Selection grants no Secret access. Audit actor, registration, scope, decision
and cleanup. Exclude credentials and raw errors from reads, logs and audit.

### Database entities

Store selection on the [Agent](../../packages/contracts/src/index.ts).
At [admission](../../packages/occ/src/agent-deployment-admission.ts), freeze ordered IDs,
implementation versions, canonical manifests and digests, ConfigMap UIDs
and digests, settings and routes in the private revision snapshot. Persist
no credentials. Queue deployment and authority checks atomically. Track
readiness, withdrawal and cleanup separately.

### Driver contracts

- **Platform.** Reproduce contributions from frozen inputs. Manifest edits
  apply to new revisions. Reuse verified immutable copies during repair.
  If a new copy is necessary, verify the pinned source identity and digest.
- **Compute.** Pass contributions through [Compute revision context](../../packages/contracts/src/drivers/compute/index.ts).
  `ComputeDriver.prepareRevision` still returns `ComputeReadiness`. Compose
  contributions in the shared Gateway Deployment renderer. Recheck conflicts
  against the final template. Fail closed if containment cannot be enforced.
- **Sandbox and Secret.** No interface changes. The selected Sandbox Driver
  retains control of the Harness. No Platform credential store is required.

## Withdrawal and recovery

Check authority and pinned inputs before stopping predecessors, projecting
data, activating or repairing. Defer deployment if checks are unavailable.
Approved Pods keep serving and can restart during Worker outages.

The [Worker](../../apps/controller/src/worker.ts) checks running revisions
every 60 seconds. Queue known changes immediately. Reconcile on recovery.
Confirmed execution denial permanently withdraws the affected revision.
Persist cleanup authority even if the deployer loses access. Preserve
successors and later stops. Outages can delay revocation. Credential expiry
is independent.

## Simplifications

A workload start hook can add environment variables but cannot compose
Gateway volumes or sidecars. Reuse the existing Compute lifecycle and Channel
routing signature. Keep credential formats, broker protocols and renewal
inside the customer integration.

## Acceptance Criteria

Test manifest validation, conflicts, unsupported targets and deterministic
routing. Deploy the production Platform Driver through the regular Agent
workflow on Kubernetes. Use a dummy daemon, broker and synthetic data.

- **AC-1. Composition.** Register multiple Drivers in new and existing
  Namespaces. Verify one-time initialization, multiple sidecars, data-only
  mounts, ordered composition, frozen retries and unselected Agent isolation.
  Reject conflicts before stopping a serving predecessor.
- **AC-2. Identity.** Validate the real projected token through Kubernetes
  TokenReview. Check the audience, Gateway identity and Pod binding. Deny
  sibling identities. Verify only the designated sidecar can read the token.
- **AC-3. Consumption.** Publish a fresh broker response in shared memory.
  Read it from the Gateway container. Deny Gateway writes and Harness or
  sibling reads. Confirm no credentials appear in snapshots, logs or audit.
- **AC-4. Rotation and probes.** Delay issuance to gate startup. Observe
  token and output rotation without Pod replacement. Exercise denial,
  expiry, readiness loss and recovery. A liveness failure restarts only the
  daemon.
- **AC-5. Continuity and cleanup.** Stop the Worker for over 150 seconds.
  Verify continued service and container restart. Revoke access during the
  outage. Recover and drain only the affected revision. Test interrupted
  cleanup, reverse order, redacted audit and successor survival. Deploy
  `[]` to remove all contributions.
- **AC-6. Labels.** Verify approved labels on the Gateway Pod only. Reject
  unapproved keys or values, reserved keys and conflicting registrations.
- **AC-7. Routing.** Reach the broker. Deny forbidden or unenforceable
  routes. Preserve channel restrictions and unchanged access for the
  Harness and unselected Agents.
- **AC-8. Portability.** Use the same registration with native and
  OpenShell-managed Harnesses. Verify the Gateway contribution, an
  operational Agent and unchanged Harness workload in each topology.

## Delivery and verification

Deliver the Driver and its Kubernetes scenario in [PR #8536](https://github.com/openclaw/openclaw-enterprise/pull/8536).
Register it in the [QA matrix](../../docs/testing/ci.md#qa-matrix).
Require AC-1 through AC-8 without a KDC, directory credentials or a mesh.
Record the tested revision and evidence for each topology. Earlier
Harness-based results do not qualify this design. Stop affected Agents
to halt rollout. Retain registrations for cleanup.

## Separate Kerberos qualification

Use a customer broker and disposable MIT KDC or development realm. Verify
principal mapping, ticket renewal, rotation, expiry and service-ticket
isolation. Test SPNEGO from the intended client only when it has an approved
delivery path. Record customer broker and Active Directory results separately.

## Future work

- Deliver approved files to a dedicated Harness through a separate Gateway
  extension PR. Address receiver authorization, atomic updates, expiry and
  removal of copied credentials. Review exposure of usable tickets to tools.
- If OCE later needs to store credentials, use the existing
  [Secret Driver](../../packages/contracts/src/drivers/secret/index.ts).
- Give administrators an uninstall hook to drain dependencies and release
  Driver-owned assets. See the [earlier proposal](https://github.com/openclaw/openclaw-enterprise/pull/7819).

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-15 11:39 PST — Target Agent Gateways, restrict Pod labels and use broker-issued credentials in the Kerberos example. Remove private imports. (96c21c162)

- 2026-12-09 — Replace the execution lease with deployment checks and reconciliation of confirmed revocations.

- 2026-12-08 17:09 PST — Gate Platform Driver delivery on Kubernetes integration and qualify Kerberos separately.
- 2026-12-08 16:53 PST — Register Platform Drivers by ID and manifest path.
- 2026-12-08 16:43 PST — Declare Platform destinations with the Channel Driver’s `enableRouting()` signature.
- 2026-12-08 16:23 PST — Use Kubernetes sidecar probes for startup, readiness and liveness. Keep workload authorization independent.
- 2026-12-08 16:14 PST — Add sidecar token projection and separate the Kerberos reference configuration from the Driver contract.
- 2026-12-08 13:53 PST — Use one Kubernetes manifest Driver for sidecars and data mounts. Configure Kerberos as its first example.
- 2026-12-02 14:59 PST — Propose the four hooks and automated Kerberos provisioning against upstream `80ca13b69`.
