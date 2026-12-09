---
status: Proposed
implementation_status: Not implemented
author: kevinlin-openai
---

# Platform Drivers and Kerberos

- **ID** RFC-20261202-platform-driver
- **Created** 2026-12-02
- **Related** [Namespace lifecycle](0035-namespace-driver-lifecycle.md), [Driver selection](../../docs/reference/drivers/selection.md), [Agent deployment](../../docs/reference/agents.md)

<a id="problem-and-decision"></a>

## Summary

Ship one `kubernetes-manifest` Platform Driver with OpenClaw Enterprise (OCE).
Operators register manifests. Agents select IDs. Kubernetes Compute adds
sidecars, mounts and projected ServiceAccount tokens to selected Pods.

Kerberos is the reference configuration. The daemon owns ticket acquisition,
renewal and cache contents. Kubernetes probes report health. OCE enforces
workload authorization.

## Motivation

The [workload start hook](../../docs/flows/compute-driver-lifecycle-hooks.md)
only adds environment variables. Customers need to run their own daemon
and share its output without rebuilding OCE or the Agent image.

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

### Four lifecycle hooks

Add `platform` to the [Driver registry](../../packages/contracts/src/drivers/index.ts).
The ordered Installation list `drivers.platform` defaults to empty. Each
unique ID selects a bundled implementation or a reviewed, pinned package.
Prepare selected Drivers in Installation order. If a registration disappears,
block dependent work and report which registration to restore.

```ts
interface PlatformDriver extends Driver {
  readonly capability: "platform";
  ensureNamespace(context: PlatformNamespaceContext): Promise<void>;
  prepareRevision(context: PlatformRevisionContext): Promise<RuntimeContribution>;
  cleanupRevision(context: PlatformRevisionContext): Promise<void>;
  deleteNamespace(context: PlatformNamespaceContext): Promise<void>;
}
```

Pass Installation, Namespace, registration, trusted settings, Secret operations
and cancellation signal. Revision hooks also receive Agent and revision IDs
and frozen inputs. All hooks must tolerate retries and Worker restarts.

1. **Setup.** Adapt Namespace hooks to the [coordinator](../../packages/occ/src/namespace-lifecycle.ts).
   After Compute and existing participants, run Platform registrations once
   in Installation order. New Namespaces wait. For existing Namespaces, queue
   setup under Installation authority. Retry independently. Keep unrelated
   Agents available.
2. **Prepare.** After admission, the Worker calls `prepareRevision` on each
   selection. Only this hook builds the contribution. Compute validates the
   combined requirements against Restrictions before launch.
3. **Clean up.** On stop, replacement, withdrawal or terminal failure, Compute
   stops consumers and removes runtime copies. OpenClaw Control Plane (OCC)
   calls `cleanupRevision` in reverse order, including interrupted preparations.
   Use saved scope to find owned resources. Retry failures. Absence is success.
4. **Delete.** After revisions drain, call `deleteNamespace` in reverse order
   before Compute releases infrastructure. Preserve operator-owned resources.

### Register a Kubernetes manifest

```yaml
drivers:
  platform:
    - id: kerberos
      implementation: kubernetes-manifest
      configuration:
        manifestPath: /etc/oce/platform/kerberos.yaml
```

Parse one operator-owned, read-only document. Reject unknown fields,
duplicate keys, inline credentials and unapproved images. Never execute
templates or send raw YAML to Kubernetes. Data-only configurations need
just `version`, `volumes` and `harness.volumeMounts`.

| Field            | What Compute accepts                                                                                                                                                                                                  |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sidecars`       | Digest-pinned images, command, arguments, environment, mounts, resource limits and probes. Run each daemon as a [restartable init container](https://kubernetes.io/docs/concepts/workloads/pods/sidecar-containers/). |
| `initContainers` | One-time setup with the same isolation. Complete setup before dependent sidecars start.                                                                                                                               |
| `volumes`        | Size-limited memory volumes, approved immutable Namespace ConfigMaps, private file inputs and projected ServiceAccount tokens.                                                                                        |
| `harness`        | Read-only data mounts and non-secret environment values.                                                                                                                                                              |

Compute renders sidecars with `restartPolicy: Always`. Support optional
[Kubernetes probes](https://kubernetes.io/docs/concepts/workloads/pods/probes/)
on sidecars. A `startupProbe` gates initial startup of subsequent containers.
A failed `readinessProbe` makes the Pod unready and can interrupt Service
traffic. It leaves the Harness running. Repeated startup or liveness failures
restart only the affected sidecar. Reject probes on one-time init containers.

Compute scopes container and volume names to the registration and revision. Reject
reserved or overlapping paths, duplicate variables, undeclared volumes,
host access, privilege escalation and changes to workload identity.
Compute owns security settings and the Pod template. Roll out a replacement
through the existing deployment flow. Never modify a running Pod.

### Project a ServiceAccount token

Compute retains the Pod’s ServiceAccount with automount disabled. Operators
can request a separate [projected token](https://kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/)
for one sidecar, as in this fragment.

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

Compute validates the audience and requested lifetime against Installation
policy. Require one approved audience and a relative path inside the volume.
Reject API server or OCE audiences, other projection sources, additional
consumers and `subPath`. Mount the directory read-only. Keep OCE’s own
[service principal projection](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
separate. Fail deployment if Compute cannot isolate the mount.

The kubelet rotates the token. The sidecar reopens the file before each
authentication. Freeze only the projection settings. Never persist or log
token bytes. Token refresh does not renew the OCE execution lease.

### Kerberos reference configuration

Ship a manifest, replaceable daemon and provisioning workflow. The customer
provisions directory accounts. Choose one keytab source per registration.

**Customer broker.** Use the projection above. The broker verifies the token
and binds the Pod’s ServiceAccount to a distinct directory principal per Agent
and environment. The daemon fetches the keytab into private memory and
refreshes it without redeployment. On denial, remove the cache immediately.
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
  Driver["<b>Manifest Driver</b><br/>prepareRevision"]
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
file reference, ownership, mode, limits and destinations. Only `renew` gets
the keytab (`0440`) and approved subject in `OCE_PRINCIPAL`. Before projection,
verify Sandbox isolation. Pod network policy alone cannot separate daemon
KDC access from Harness service access.

The reference daemon renews or reacquires its TGT. Verify the client and
service before atomically publishing only the approved service ticket.
Mount the directory to see replacements. Customers can supply
a daemon that shares a TGT for dynamic service access. This grants tools
broader authority and requires explicit operator approval in the registration.
The Driver never parses the cache.

The example image supplies both probe commands. `check-cache` verifies
a usable service ticket. `check-health` checks daemon progress independently
of ticket validity and KDC availability. The daemon removes expired tickets.
Applications retry or fail authenticated calls when credentials are missing.
OCE never inspects the cache.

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

One Driver handles file mounts and sidecars. Credential formats, broker
protocols and ticket policy stay outside the Driver. Reuse Namespace
coordination and revision retirement.

## Acceptance Criteria

Use production provisioning, a customer image, an existing KDC and a real
service. AC-2 through AC-5 use the imported keytab example.

- **AC-1. Composition.** Register Kerberos and a ConfigMap-only manifest
  in new and existing Namespaces. Redeploy with both. Verify order, no
  mounts on unselected Agents and data-only operation without credentials
  or daemons. Retry after edits to verify frozen inputs. Reject conflicts,
  unsafe manifests and unsupported workloads.
- **AC-2. Authentication.** Provision without prior IDs. Redeploy as a regular
  user. Verify neither user nor Agent needs or gains keytab `operate`.
  Match a fresh dedicated Codex chat result to the service record for the
  approved principal. Identify the live or deterministic model endpoint.
- **AC-3. Isolation.** Verify only the daemon can read the keytab and TGT.
  Check Gateway, Harness and sibling access. Confirm exactly one approved
  service ticket. Reject foreign references, mismatched principals, forbidden
  destinations, unauthorized imports and ungranted ordinary bindings.
  Interrupt provisioning. Retries must preserve Agent ID and assignment.
- **AC-4. Continuity.** Block the KDC at startup. Verify the Harness waits.
  Restore access and observe renewal. Block the KDC through ticket expiry.
  Verify the Pod becomes unready, the Harness and daemon keep running and
  fresh authentication fails. Restore access and verify recovery. Stall
  the daemon and verify only it restarts. Rotate the import. Recover the
  original deployment receipt without relaunching. Redeploy with the new key.
- **AC-5. Cleanup.** With healthy probes, stop the Worker through lease expiry.
  Verify termination, blocked restart and recovery. Separately withdraw
  during preparation and execution. Interrupt
  cleanup and restart the Worker. Verify timing, redacted audit, reverse
  cleanup, removed projections and caches, and preserved successors and
  external keys. Deploy `[]` and check mounts disappear. Delete an undeployed
  Agent and verify import cleanup before Namespace deletion.
- **AC-6. Broker projection.** Verify only the designated sidecar can read
  the token. Reject an unapproved audience and a second consumer. Rotate
  the token and broker keytab without replacing the Pod. Authenticate again
  as the same principal. Verify no keytab entered OCE or a Kubernetes Secret.
  Reject a sibling identity. Verify cache loss during a broker outage
  changes readiness without terminating the Harness.

## Delivery and verification

Start implementation from the latest upstream `main`. The earlier
[Kerberos prototype](https://github.com/openclaw/openclaw-enterprise/pull/7784)
built runtime settings during admission. This proposal moves that result to
`prepareRevision`. AC-1 through AC-6 need fresh evidence.

Submit the contract for review before implementation. Write a separate plan
for the shared contract and selection, then qualify Kerberos in one Installation.
To stop rollout, stop affected Agents and retain the registration for cleanup.

## Future work

- Give administrators an uninstall hook to drain dependencies, release
  Driver-owned assets and remove a registration safely. See the
  [earlier uninstall proposal](https://github.com/openclaw/openclaw-enterprise/pull/7819).
- Consider KDC provisioning separately. Define realm ownership and deletion first.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-08 16:23 PST — Use Kubernetes sidecar probes for startup, readiness and liveness. Keep workload authorization independent.
- 2026-12-08 16:14 PST — Add sidecar token projection and separate the Kerberos reference configuration from the Driver contract.
- 2026-12-08 13:53 PST — Use one Kubernetes manifest Driver for sidecars and data mounts. Configure Kerberos as its first example.
- 2026-12-02 14:59 PST — Propose the four hooks and automated Kerberos provisioning against upstream `80ca13b69`.
