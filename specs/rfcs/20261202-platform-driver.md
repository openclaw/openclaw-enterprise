---
status: Proposed
implementation_status: Implemented
author: kevinlin-openai
---

# Platform Drivers and Kerberos

- **ID** RFC-20261202-platform-driver
- **Created** 2026-12-02
- **Delivery** [Implementation plan](../plans/20261202-platform-driver.md) and [current reference](../../docs/reference/drivers/platform.md). Kerberos qualification remains separate.
- **Related** [Namespace lifecycle](0035-namespace-driver-lifecycle.md), [Driver selection](../../docs/reference/drivers/selection.md), [Agent deployment](../../docs/reference/agents.md)

<a id="problem-and-decision"></a>

## Summary

Platform Drivers add sidecars, mounts and projected ServiceAccount tokens
to OpenClaw Enterprise (OCE) Agent Pods. Agents select them by ID.

A Kubernetes integration test gates the Driver release. Qualify the
Kerberos reference configuration separately.

## Motivation

Customers need to run daemons and share files without rebuilding images.
The [workload start hook](../../docs/flows/compute-driver-lifecycle-hooks.md)
only adds environment variables.

<a id="scope"></a>

## Goals

- Support sidecars, one-time initialization and data-only mounts independently.
- Compose multiple registrations on a dedicated Kubernetes Harness. Qualify
  Codex first. Apply changes to existing Agents through normal redeployment.
- Provision each Agent and its credentials in one run. Isolate each revision.

## Non-goals

Exclude arbitrary Pod patches, external Deployments, live Pod mutation,
in-container package installation, tenant-supplied code, cross-Namespace
references, embedded execution and provider-managed Harnesses such as OpenShell.
Defer uninstall, external Secret store integration in OCE, directory account
creation and Key Distribution Center (KDC) provisioning.

<a id="design"></a>

## Proposal

### Routing declaration and four lifecycle hooks

Add `platform` to the [registry](../../packages/contracts/src/drivers/index.ts).
`drivers.platform` defaults to `[]`. Instantiate `KubernetesManifestPlatformDriver`
per unique ID. Prepare in Installation order. Report missing IDs and block dependent work.

```ts
interface PlatformDriver extends Driver {
  readonly capability: "platform";
  enableRouting(): readonly NetworkDestinationRule[];
  ensureNamespace(context: PlatformNamespaceContext): Promise<void>;
  prepareRevision(context: PlatformRevisionContext): Promise<RuntimeContribution>;
  cleanupRevision(context: PlatformRevisionContext): Promise<void>;
  deleteNamespace(context: PlatformNamespaceContext): Promise<void>;
}
```

Hooks receive Installation, Namespace, registration, settings, Secret operations
and cancellation. Revision hooks add Agent and revision IDs and frozen inputs.
Support retries across Worker restarts.

1. **Setup.** Use the [Namespace coordinator](../../packages/occ/src/namespace-lifecycle.ts).
   Run each registration once after existing participants in Installation
   order. New Namespaces wait. Queue existing Namespaces under Installation
   authority. Retry independently without blocking unrelated Agents.
2. **Prepare.** Only `prepareRevision` builds contributions after admission.
   Compute checks combined Restrictions before launch.
3. **Clean up.** On stop, replacement, withdrawal or terminal failure, Compute
   stops consumers and removes runtime copies. OpenClaw Control Plane (OCC)
   cleans up by saved scope in reverse order, including interrupted preparations.
   Retry failures. Absence is success.
4. **Delete.** After revisions drain, call `deleteNamespace` in reverse order
   before Compute releases infrastructure. Preserve operator assets.

### Declare network destinations

Use the [Channel Driver signature](../../packages/contracts/src/drivers/channel/index.ts).
Each registration binds its own manifest. `enableRouting()` deterministically
returns its `destinations` or `[]` without reading credentials or changing
infrastructure. At admission, OCC calls only selected registrations.
[Normalize](../../packages/contracts/src/network-destination.ts), deduplicate
and freeze their TCP rules. Reject exceptions and invalid rules.

Compute checks Installation restrictions and enforces the frozen union through
[existing network controls](../../docs/reference/drivers/kubernetes-compute/networking-and-isolation.md)
before Pod startup. Reject unsupported or denied routes before replacement.
An empty list adds no access. Scope grants to the revision’s Harness Pod.
Preserve Gateway policy and baseline DNS. NetworkPolicy covers the whole Pod.
Require Sandbox enforcement for narrower access. Remove revision grants
after consumers stop.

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
templates or send raw YAML to Kubernetes. Data-only configurations need
just `version`, `volumes` and `harness.volumeMounts`.

| Field            | What Compute accepts                                                                                                                                                                                                  |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sidecars`       | Digest-pinned images, command, arguments, environment, mounts, resource limits and probes. Run each daemon as a [restartable init container](https://kubernetes.io/docs/concepts/workloads/pods/sidecar-containers/). |
| `initContainers` | One-time setup with the same isolation. Complete setup before dependent sidecars start.                                                                                                                               |
| `volumes`        | Size-limited memory volumes, approved immutable Namespace ConfigMaps, private file inputs and projected ServiceAccount tokens.                                                                                        |
| `harness`        | Read-only data mounts and non-secret environment values.                                                                                                                                                              |

Set `restartPolicy: Always` on sidecars. Optional [probes](https://kubernetes.io/docs/concepts/workloads/pods/probes/)
gate initial startup, affect Pod readiness and Service traffic, or restart
an unhealthy sidecar. Readiness failures leave the Harness running.
Reject probes on one-time init containers.

Compute owns the Pod template and security settings. Scope names per
registration and revision. Reject reserved or overlapping paths, duplicate
variables, undeclared volumes, host access, privilege escalation and identity
changes. Redeploy to apply edits.

### Project a ServiceAccount token

Compute retains the Pod’s ServiceAccount with automount disabled.
One sidecar can receive a [projected token](https://kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/).

```yaml
volumes:
  - name: broker-identity
    projected:
      sources:
        - serviceAccountToken:
            audience: credential-broker
            expirationSeconds: 3600
            path: token
sidecars:
  - name: renew
    volumeMounts:
      - { name: broker-identity, mountPath: /run/identity, readOnly: true }
```

Validate audience and lifetime against Installation policy. Require a relative
path within the volume. Reject API server or OCE audiences, mixed sources,
other consumers and `subPath`. Isolate the read-only directory from [OCE’s
projection](../../apps/controller/src/drivers/compute/kubernetes/index.ts) or fail.
The kubelet rotates tokens. Reopen the file before authentication. Freeze
settings only. Never persist or log tokens. Rotation cannot renew execution
authority.

### Kerberos reference configuration

The reference workflow uses a replaceable daemon and customer-provisioned
directory accounts. Choose one keytab source per registration.

**Customer broker.** Add the broker’s HTTPS destination and token projection.
The broker verifies the token and maps the Pod’s ServiceAccount to a unique
principal per Agent and environment. The daemon refreshes the keytab in
private memory without redeployment. On denial, remove the cache immediately.
On temporary failure, retry and discard expired tickets.

Omit `credential`, the input volume and its mount, `KRB5_KTNAME` and the
assignment step below. Use a broker-aware image. OCE never receives the keytab.

**OCE import.** An administrator supplies the principal and keytab securely.
`ensureNamespace` checks storage without a keytab or KDC admin rights.
Trusted automation provisions the Agent in one run.

1. **Create.** [Save a stopped draft](../../docs/reference/agents.md) with
   `executionMode: dedicated` and `platformDrivers: ["kerberos"]`.
2. **Assign.** [Import](#apis) the keytab and principal with the returned Agent ID.
   The `kerberos-keytab` validator checks every key against the principal.
   OCC stores a private Secret and returns the assignment version.
3. **Deploy.** [Deploy once](../../docs/reference/agents/deployment.md#guarded-first-deployment)
   with that ID and assignment version. Missing inputs block deployment.

Retry by ID. Stop on uncertain creation. Names can be reused.

#### Imported keytab example

This example keeps the keytab and ticket-granting ticket (TGT) private.
The Gateway runs in a separate Pod.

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
  Driver["<b>Platform Driver</b><br/>prepareRevision"]
  Compute["<b>Kubernetes Compute</b><br/>Checks the contribution"]
  Source["<b>Secret Driver</b><br/>Exact keytab version"]
  KDC["<b>Existing KDC</b>"]
  subgraph Pod["Dedicated Harness Pod"]
    Companion["<b>Customer daemon</b><br/>Private keytab and TGT"]
    Cache["<b>Ticket cache</b><br/>Ephemeral file"]
    Harness["<b>Harness tools</b><br/>Read the cache"]
    Companion -.->|publishes service ticket| Cache
    Cache -.->|read only| Harness
  end
  Service["<b>Protected service</b>"]
  Driver -.->|declares files and process| Compute
  Source -.->|supplies verified bytes| Compute
  Compute -.->|projects keytab| Companion
  KDC -.->|issues tickets| Companion
  Harness -.->|authenticates| Service
  classDef integration fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  classDef trusted fill:#F1EEF5,stroke:#A091AD,color:#3A3243
  classDef file fill:#EDF2F7,stroke:#879AB0,color:#25364A
  class Driver,Compute,Companion,Harness integration
  class Source,KDC,Service trusted
  class Cache file
  style Pod fill:#FAFBFC,stroke:#D8DEE6
```

This proposed `kerberos.yaml` uses an operator-approved ConfigMap containing
`krb5.conf`. Replace the image digest placeholder before registration.

```yaml
version: 1
destinations:
  - destination: { kind: dns, name: kdc.example.test, match: exact }
    ports: [88]
  - destination: { kind: dns, name: reports.example.test, match: exact }
    ports: [443]
credential:
  name: keytab
  format: kerberos-keytab
  target: renew
  subjectEnv: OCE_PRINCIPAL
volumes:
  - name: input
    secretRef: { input: keytab, file: client.keytab }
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
      - --service=HTTP/reports.example.test@EXAMPLE.TEST
      - --cache=/run/tickets/cache
    startupProbe:
      exec:
        command: [/usr/local/bin/ticket-daemon, check-cache, --cache=/run/tickets/cache]
      periodSeconds: 5
      failureThreshold: 12
    readinessProbe:
      exec:
        command: [/usr/local/bin/ticket-daemon, check-cache, --cache=/run/tickets/cache]
      periodSeconds: 5
    livenessProbe:
      exec:
        command: [/usr/local/bin/ticket-daemon, check-health]
      periodSeconds: 10
    env:
      - { name: KRB5_CONFIG, value: /etc/krb/krb5.conf }
      - { name: KRB5_KTNAME, value: "FILE:/run/input/client.keytab" }
      - { name: KRB5CCNAME, value: "FILE:/run/private/tgt" }
    volumeMounts:
      - { name: input, mountPath: /run/input, readOnly: true }
      - { name: config, mountPath: /etc/krb, readOnly: true }
      - { name: private, mountPath: /run/private }
      - { name: tickets, mountPath: /run/tickets }
harness:
  volumeMounts:
    - { name: config, mountPath: /etc/krb, readOnly: true }
    - { name: tickets, mountPath: /run/tickets, readOnly: true }
  env:
    - { name: KRB5_CONFIG, value: /etc/krb/krb5.conf }
    - { name: KRB5CCNAME, value: "FILE:/run/tickets/cache" }
```

`prepareRevision` returns a typed `RuntimeContribution` with the pinned
file reference, ownership, mode and limits. Only `renew` gets
the keytab (`0440`) and approved subject in `OCE_PRINCIPAL`. Before projection,
verify Sandbox isolation. Configure the KDC client for TCP. UDP requires
a separate policy decision.

The daemon renews or reacquires its TGT, verifies client and service, then
atomically publishes only the approved ticket. Directory mounts expose
replacements. Sharing a TGT for dynamic access grants broader authority
and requires explicit operator approval.

The image’s `check-cache` verifies ticket usability. `check-health` checks
daemon progress independently of KDC availability. The daemon removes
expired tickets. Applications retry or fail authenticated calls. OCE never
inspects the cache.

## Interface changes

### APIs

[Agent create and update](../../packages/contracts/src/api/routes.ts) accept
`platformDrivers?: string[]`. Reject duplicates, unknown IDs and objects.
Default new and legacy Agents to `[]`. [PATCH](../../docs/reference/agents.md#editable-configuration)
accepts this field alone. Omission preserves selection. A list replaces it.
Deploy `[]` to detach without deleting assignments. Reads return draft IDs
on Agents and frozen IDs on revisions.

For imported files only, add
`/namespaces/{namespaceId}/agents/{agentId}/platform-drivers/{driverId}/credential`.
PUT imports a subject and base64 file over a protected connection.
A format validator checks the import outside the Driver. PUT and metadata-only GET return
the assignment version. Require absence on creation and the exact Agent
and version for rotation or DELETE (withdrawal). Resolve uncertain writes
with GET. Stop on ambiguity.

Pass expected IDs and assignment versions to `deploy-first`. Compare
atomically at admission. Include both in [receipt hashing](../../packages/occ/src/agent-deployment-requests.ts)
and recovery. Preserve legacy digests when omitted.

Check readiness, compatibility and inputs before [replacement](../../docs/reference/agents/planned-replacement.md)
stops the predecessor. Preparation failure can still interrupt service.

### IAM

Keep [Agent authorization](../../docs/reference/authorization.md). The run
needs Agent creation and deployment rights, Configuration `read` for admission
and recovery, and AgentRevision `read` for status. Draft edits need Agent `update`.

Platform Drivers have administrative Secret access. Neither users nor Agent
principals need or gain Secret `operate`. Ordinary bindings retain their checks.
Imports, rotation, withdrawal and metadata require Installation `administer`
and exact Namespace and Agent `read`. Regular deployers cannot specify
principals, Secrets or paths.

Tools can copy shared credentials. This requires a [credential boundary exception](../../docs/design/safeguards.md#secret-access).
Audit actor, registration, scope, decision and cleanup. Exclude credentials
and raw errors from reads, revisions, logs and audit.

### Database entities

Store selection on the [Agent](../../packages/contracts/src/index.ts).
Keep one current assignment per Installation, Namespace, Agent and registration.
Reserve before writing. Recover by reservation ID. Publish only after success.
Rotating an import withdraws the prior version. Redeploy to resume. After
consumers stop, retry cleanup of retired or abandoned imports.
[Agent deletion](../../apps/controller/src/worker.ts) clears unused assignments
before releasing identities.

At [admission](../../packages/occ/src/agent-deployment-admission.ts), freeze ordered IDs,
implementation versions, canonical manifest and digest, immutable ConfigMap
UIDs and digests, settings and any assignment and Secret versions in the
private revision snapshot. Exclude Secret bytes. Atomically queue deployment
and authority checks. Track readiness, withdrawal and cleanup separately.

### Driver contracts

- **Platform.** Reproduce contributions from frozen inputs or fail. File
  edits apply only to new revisions. Reject changed ConfigMap identities.
- **Secret.** Reuse [private Secret storage](../../packages/contracts/src/drivers/secret/index.ts).
  Scope each private address to the owning Namespace, Agent, registration
  and import. Store canonical base64. Pin the store, address and file digest.
  Before projection, verify ownership and digest on the same read. Only
  the verified bytes go into the revision copy. The Pod gets no Secret API grant.
- **Compute and Sandbox.** Pass contributions through
  [Compute revision context](../../packages/contracts/src/drivers/compute/index.ts).
  `ComputeDriver.prepareRevision` still returns `ComputeReadiness`. Add a
  bundled Kubernetes [Sandbox](../../docs/reference/drivers/sandbox.md) that
  enforces containment on the selected Compute-owned Pods. Scope this to
  those Pods because selecting a Sandbox globally excludes embedded Agents.

## Withdrawal and recovery

The [Worker](../../apps/controller/src/worker.ts) verifies execution authority
and any required assignment and Secret version before projection, activation
and repair. Check pending and running revisions every 60 seconds during
healthy reconciliation. Queue known changes immediately.

- **Allowed.** Renew the [execution lease](https://github.com/openclaw/openclaw-enterprise/blob/ba0014d615f89616d83d27d6cf84286e3b0d2ecf/docs/reference/drivers/platform.md#execution-limits)
  for 150 seconds to cover projection delays. Compute enforces the lease
  independently of probes, including across container restarts.
- **Unavailable.** If authority checks fail temporarily, block starts and lease
  renewal. Retry. At lease expiry, stop the sidecars and Harness. Outages can delay cleanup.
- **Withdrawn.** An execution denial or a withdrawn or replaced OCE assignment
  permanently withdraws the revision. Persist withdrawal and queue cleanup
  under release-only authority even if the deployer loses access. Check
  revision identity to preserve successors and later stops. Copied credentials
  can remain valid until expiry.

## Simplifications

Defer an implementation selector until needed. Reuse Channel routing rules.
Keep credential formats, broker protocols and ticket policy outside the Driver.

## Acceptance Criteria

Run unit tests on each PR for manifest validation, conflicts, unsupported
targets and deterministic routing. In integration CI, deploy the production
Platform Driver on Kubernetes through the regular Agent workflow. Only the
sidecar, broker and protected HTTP service are test fixtures.

- **AC-1. Composition.** Register `test-credentials` and a ConfigMap-only
  Driver by ID and manifest path. Verify setup in new and existing Namespaces,
  ordered composition, data-only mounts and isolation of unselected Agents.
  Inspect the Pod. Retry after edits using frozen inputs.
- **AC-2. Identity.** The mock broker validates the real projected token
  through Kubernetes TokenReview, checks audience and workload identity,
  and issues a short-lived credential. Reject sibling identities. Only the
  sidecar can read the token. Verify no token appears in logs or snapshots.
- **AC-3. Consumption.** The dummy sidecar writes the credential to shared
  memory. Through dedicated Codex chat, use the configured environment path
  to authenticate. Match a fresh response to the service’s Agent record.
  Deny Harness writes and Gateway or sibling reads.
- **AC-4. Continuity.** Delay issuance to gate startup. Rotate token and
  credential without replacing the Pod. Verify renewed access and rejection
  of expired credentials. Interrupt renewal through expiry. Verify readiness
  loss and recovery without Harness restart. Stall the daemon and verify
  only it restarts.
- **AC-5. Cleanup.** Stop the Worker through lease expiry. Verify termination
  and blocked restart. Withdraw during preparation and execution. Restart
  interrupted cleanup. Check reverse order, redacted audit and successor
  survival. Deploy `[]` and verify removal of sidecars, mounts and routes.
- **AC-6. Imports.** Separately import a synthetic private file. Reject
  unauthorized imports and mismatched assignments. Verify guarded retries,
  sidecar-only access without user or Agent Secret `operate`, rotation,
  redeployment and cleanup on Agent deletion.
- **AC-7. Routing.** Reach the broker and service. Verify deduplication,
  denial of forbidden or unenforceable routes, and unchanged access for
  the Gateway and unselected Agents.

## Delivery and verification

After RFC submission, deliver the production Driver and its Kubernetes
integration scenario together in one PR. Extend the existing Agent workflow
and register it in the [QA matrix](../../docs/testing/ci.md#qa-matrix).
Require AC-1 through AC-7 without a KDC or directory credentials. Record
the tested revision and CI evidence. See [implementation evidence](https://github.com/openclaw/openclaw-enterprise/pull/8536).
Stop affected Agents to halt rollout. Retain registrations for cleanup.

## Separate Kerberos qualification

Use a disposable MIT KDC or customer development environment. Verify keytab
validation, ticket renewal, rotation and SPNEGO against real services.
Confirm service-ticket isolation in the default configuration. For approved
TGT sharing, exercise `gokrb5` and `curl --negotiate` across two hostnames
and verify attribution after renewal. Record Active Directory and customer
broker results separately. These checks gate only Kerberos qualification.

## Future work

- Give administrators an uninstall hook to drain dependencies, release
  Driver-owned assets and remove a registration safely. See the
  [earlier uninstall proposal](https://github.com/openclaw/openclaw-enterprise/pull/7819).
- Consider KDC provisioning separately. Define realm ownership and deletion first.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-08 17:09 PST — Gate Platform Driver delivery on Kubernetes integration and qualify Kerberos separately.
- 2026-12-08 16:53 PST — Register Platform Drivers by ID and manifest path.
- 2026-12-08 16:43 PST — Declare Platform destinations with the Channel Driver’s `enableRouting()` signature.
- 2026-12-08 16:23 PST — Use Kubernetes sidecar probes for startup, readiness and liveness. Keep workload authorization independent.
- 2026-12-08 16:14 PST — Add sidecar token projection and separate the Kerberos reference configuration from the Driver contract.
- 2026-12-08 13:53 PST — Use one Kubernetes manifest Driver for sidecars and data mounts. Configure Kerberos as its first example.
- 2026-12-02 14:59 PST — Propose the four hooks and automated Kerberos provisioning against upstream `80ca13b69`.
