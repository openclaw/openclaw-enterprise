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

Add a `PlatformDriver` capability to OpenClaw Enterprise (OCE). The Installation
operator enables trusted Drivers. An Agent selects them by ID. For Kerberos,
trusted automation creates the Agent, imports its keytab and deploys it in
one run. OpenClaw Control Plane (OCC) calls `prepareRevision` on each
selected Driver. Kubernetes Compute uses the result to give a companion
the keytab and the dedicated Harness a read-only cache of approved service
tickets. The Gateway gets neither credential.

## Motivation

An operator wants to give one Agent access to a Kerberos service without
forking the controller. The [workload start hook](../../docs/flows/compute-driver-lifecycle-hooks.md)
can supply environment values. Kerberos also needs private files, a process
that refreshes tickets, and a way to stop execution when credentials expire.

<a id="scope"></a>

## Goals

- Compose multiple Drivers without provider-specific logic in OCC or Compute.
- Isolate each revision's credentials through startup, replacement and cleanup.
- Verify a normal Agent turn on a dedicated Harness that Kubernetes Compute
  runs directly. Qualify the Codex Harness first.

## Non-goals

Defer uninstalling any Platform Driver, including Kerberos. Exclude Key
Distribution Center (KDC) provisioning, automatic principal creation, Vault
or external-secrets backend selection, tenant package installation, arbitrary
Pod or Deployment patches and cross-Namespace references. Reject embedded,
provider-managed (including OpenShell) and non-Kubernetes execution.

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

Pass the Installation, Namespace, Driver identity, trusted settings, scoped
Secret operations and cancellation signal. Revision calls also get the Agent
and revision IDs and frozen inputs. All hooks must tolerate retries after a
lost response or Worker restart.

1. **Namespace setup.** Adapt both Namespace methods to the
   [existing coordinator](../../packages/occ/src/namespace-lifecycle.ts).
   After Compute, run existing participants in registration ID order, then
   Platform registrations in Installation order. Count each owner once.
   New Namespaces wait for setup. When enabling a Driver, queue setup for
   existing Namespaces under Installation authority. Retry each registration
   separately. Keep unrelated deployments available.
2. **Revision preparation.** After admission, the Worker calls each selected
   `prepareRevision`. It can prepare external resources and must return typed
   requirements. Before launch, Compute checks the combined result against
   Restrictions. Reject unsupported targets, conflicting mounts or variables,
   unapproved images and excess permissions. Enforce all conditions on
   activation, repair and restart.
3. **Revision cleanup.** On stop, replacement, withdrawal or terminal failure,
   Compute stops consumers and removes runtime copies. OCC calls
   `cleanupRevision` in reverse order. Include interrupted calls, even when
   preparation returned no result. Use saved scope to find owned resources.
   Treat absence as success and retry incomplete cleanup.
4. **Namespace deletion.** After revisions drain, run `deleteNamespace` in
   reverse order before Compute releases infrastructure. Each Driver deletes
   only its own assets. The external realm and keys stay with the administrator.

### Provision an Agent in one run

Bundle the Kerberos Driver, provisioning workflow and companion with OCE.
The operator configures an existing realm and service.

```yaml
drivers:
  platform:
    - id: kerberos
      configuration:
        realm: EXAMPLE.TEST
        kdc: kdc.example.test
        service: HTTP/reports.example.test@EXAMPLE.TEST
```

Kerberos `ensureNamespace` checks realm settings and private storage. It
needs no keytab or KDC administration rights. Other Drivers can reference
controller-only Installation credentials in trusted settings.

Trusted automation takes normal Agent inputs for a ready Namespace. An
administrator supplies a principal and keytab per Agent through a separate
protected input. No one needs to predict an Agent or Secret ID.

1. **Create.** Use [Agent creation](../../docs/reference/agents.md) to save a
   stopped draft named `reports`. Set `executionMode: dedicated` and
   `platformDrivers: ["kerberos"]`. Save the returned Agent ID.
2. **Assign.** Send that ID, the principal and the keytab to the Driver
   through the [credential API](#apis). The Driver verifies that the file
   contains keys for exactly the approved principal, for example
   `reports-reader@EXAMPLE.TEST`. OCC creates a private Secret and returns
   the assignment version. A missing assignment blocks deployment.
3. **Deploy.** Call [guarded first deployment](../../docs/reference/agents/deployment.md#guarded-first-deployment)
   with the same Agent ID and assignment version. Wait for deployment success.

Keep the IDs for retries. Stop if creation is uncertain. A replacement can
reuse an Agent name, so a name alone must never authorize import.

### Deliver the files

The Driver generates `krb5.conf` and the companion settings. The companion uses
the keytab to obtain a ticket-granting ticket (TGT) and an approved service ticket.

Dashed arrows show proposed delivery. The Gateway runs in a separate Pod.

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
  Driver["<b>Kerberos Driver</b><br/>prepareRevision"]
  Compute["<b>Kubernetes Compute</b><br/>Checks the contribution"]
  Source["<b>Secret Driver</b><br/>Exact keytab version"]
  KDC["<b>Existing KDC</b>"]
  subgraph Pod["Dedicated Harness Pod"]
    Companion["<b>Ticket companion</b><br/>Private keytab and TGT"]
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

This excerpt shows the `RuntimeContribution` from
`KerberosPlatformDriver.prepareRevision`. The `keytab` source references
the approved version. The companion creates the cache on the `tickets`
volume. Scope resources to the Driver and revision.

```yaml
files:
  - source: keytab
    encoding: base64
    target: companion
    path: /run/krb/client.keytab
    readOnly: true
volumes:
  - { name: private, storage: memory }
  - { name: tickets, storage: memory }
companion:
  image: approvedImageDigest
  command: [kerberos-helper, maintain]
  env:
    KRB5_CONFIG: /run/tickets/krb5.conf
    KRB5_KTNAME: FILE:/run/krb/client.keytab
    KRB5CCNAME: FILE:/run/private/tgt
  mounts:
    - { volume: private, path: /run/private }
    - { volume: tickets, path: /run/tickets }
harness:
  mounts:
    - { volume: tickets, path: /run/tickets, readOnly: true }
  env:
    KRB5CCNAME: FILE:/run/tickets/cache
    KRB5_CONFIG: /run/tickets/krb5.conf
executionCondition:
  producer: companion
  requiredFile: /run/tickets/cache
  validUntilFile: /run/tickets/valid-until
  onLoss: stopHarness
```

The full contribution also specifies resource limits, file owners and modes,
realm settings, principal and permitted destinations. Compute validates the
image digest and builds the Pod. Verify containment before projecting the
keytab. Kubernetes network policy covers the whole Pod. The Harness must
restrict tools to the approved service. Verify that the companion can reach
the KDC. Reject layouts that cannot enforce both limits.

The companion keeps the TGT and staging files private. It publishes the realm
configuration. Before it replaces the cache atomically, it verifies the client,
service and absence of other tickets. Its deadline cannot exceed ticket expiry.
It renews the TGT or obtains another with the keytab and refreshes the ticket.
Mount the directory so tools see replacements. The companion can export the
service ticket with [MIT Kerberos `kvno --out-cache`](https://web.mit.edu/kerberos/krb5-latest/doc/user/user_commands/kvno.html).

Compute starts the companion as a
[restartable init container](https://kubernetes.io/docs/concepts/workloads/pods/sidecar-containers/).
Its startup probe waits for a usable cache. A supervisor checks the expiry
signal and cache before each Harness start and during execution. Tools cannot
write the signal. On expiry or loss the supervisor stops the process tree,
blocks restart and reports unready. Recovery requires current authority and
fresh credentials.

## Interface changes

### APIs

[Agent create and update](../../packages/contracts/src/api/routes.ts) accept
`platformDrivers?: string[]` on the draft. Reject duplicate IDs, unknown IDs
and objects. Omission means no selection on create or older records. On PATCH,
omission preserves the list and an explicit list replaces it. Return the
selected Driver IDs on Agent reads and the frozen IDs on revision reads.

Accept `platformDrivers` alone as an [Agent PATCH](../../docs/reference/agents.md#editable-configuration).
To opt out, send `{"platformDrivers":[]}` and deploy. Until deployment the
running revision keeps its selection. The assignment and registration remain.

For registrations that require an Agent credential, add
`/namespaces/{namespaceId}/agents/{agentId}/platform-drivers/{driverId}/credential`.
Use PUT to import or rotate, GET for metadata and DELETE to withdraw.
PUT accepts the approved principal and base64 keytab over a protected connection.
PUT and GET return the assignment version. Require absence on initial import.
Check the exact Agent and expected version on rotation or withdrawal.
After an uncertain write, read metadata for the same IDs. Stop on ambiguity.

The provisioning run passes the complete expected Driver list and assignment
versions to `deploy-first`. Compare both in the admission transaction. Include
them in the [receipt digest](../../packages/occ/src/agent-deployment-requests.ts)
and recovery query. Preserve the existing digest when callers omit this check.

Both first and later deployments require ready registrations, compatible
workloads and valid inputs. Reject known failures before stopping a predecessor.
[Dedicated replacement](../../docs/reference/agents/planned-replacement.md)
stops the previous workload before preparing its successor. A later KDC failure
can interrupt service.

### IAM

Keep [Agent authorization](../../docs/reference/authorization.md). The run
needs Agent creation and deployment rights, Configuration `read` for admission
and recovery, and AgentRevision `read` for status. Draft edits need Agent `update`.

Platform Drivers have administrative Secret access. For Secrets a Driver
creates or consumes, OCC neither requires nor grants `operate` to the user
or Agent service principal. Ordinary bindings retain their own checks.

Credential administration requires Installation `administer` and exact
Namespace and Agent `read`. Regular users can redeploy without these
administrative rights. Agent edits cannot select a principal, Secret or path.

Anyone who can run tools as this Agent can copy its service ticket. This is
a proposed exception to the [credential boundary](../../docs/design/safeguards.md#secret-access).

Record the actor, Driver, scope, decision and cleanup outcome. Exclude
credential values and raw errors from API reads, revisions, logs and audit.

### Database entities

Store the selection on the [Agent](../../packages/contracts/src/index.ts).
Keep one current assignment per Installation, Namespace, Agent and registration.
OCC reserves each import before writing its private Secret. Publish the
principal and a new version only after success. Recover uncertain writes by
the reserved identity. Once consumers stop, delete superseded, withdrawn and
abandoned imports. On [Agent deletion](../../apps/controller/src/worker.ts),
also delete unused assignments. Retry cleanup before releasing identities.

At [deployment admission](../../packages/occ/src/agent-deployment-admission.ts),
OCC saves the ordered IDs, implementation versions, effective non-secret
settings, assignment and exact Secret identities and versions in the private
`AgentRevision` snapshot. Queue deployment and the first authority check in
the same transaction. Keep Namespace readiness, withdrawal and cleanup
progress outside the immutable snapshot. Rotation withdraws the previous
version and can interrupt service until the owner deploys again.

### Driver contracts

- **Platform.** Registration supplies input requirements and an import
  validator. Only `prepareRevision` builds the runtime contribution. It
  must reproduce the result from saved inputs on retry or fail.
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

The [Worker](../../apps/controller/src/worker.ts) checks the assignment, Secret
version and execution authority before projection, activation and repair.
Recheck pending and running revisions at least once per 60 seconds under
healthy reconciliation. Queue known changes immediately.

- **Allowed.** Retain the [prototype's execution lease](https://github.com/openclaw/openclaw-enterprise/blob/ba0014d615f89616d83d27d6cf84286e3b0d2ecf/docs/reference/drivers/platform.md#execution-limits)
  so a Pod cannot restart indefinitely during an outage. Only a successful
  check renews it. Start with 150 seconds to allow for projection delays.
  Compute projects the expiry read-only. Both the companion and supervisor
  require a valid lease on startup, restart and during execution.
- **Unavailable.** If verification fails temporarily, block new controller
  starts, withhold renewal and retry. At lease expiry stop both ticket requests
  and Harness execution. A controller outage can delay detection and cleanup.
- **Withdrawn.** An authoritative denial, removed assignment or replaced
  keytab permanently withdraws the revision. Persist withdrawal and queue
  cleanup even if the deployer lost access. Controller cleanup authority
  permits only release. Check revision identity before changing Agent state
  so delayed cleanup preserves a replacement or later stop. Copied tickets
  can remain valid until expiry.

## Simplifications

A fixed sidecar would require Compute changes for each integration. The hooks
reuse Namespace coordination, the deployment queue and workload retirement.
Passing the new Agent ID directly to the Driver removes the manual mapping
and signing step in the prototype. Only credential administration needs a
new route.

## Acceptance Criteria

Use stock OCE, an existing KDC, an administrator-issued keytab and a real
protected service. Record missing prerequisites. The shipped Kerberos Driver
owns setup. Integration tests can call the production workflow, inject faults
and collect evidence. Never put Kerberos setup in a test helper.

- **AC-1. Selection and composition.** Enable two Drivers in an Installation
  with an existing Namespace, then create another. Observe setup in both,
  ordered contributions for selected IDs and no mounts for an unselected
  Agent. Reject conflicting mounts and unsupported workloads before launch.
- **AC-2. Authentication.** Provision without prior Agent or Secret IDs.
  Redeploy as a regular user. Verify that neither user nor Agent needs or
  gains keytab `operate`. Run a tool through chat on the dedicated Codex
  Harness. Match a fresh value in its reply to the service's record for the
  approved principal. Record whether a live model or deterministic endpoint
  selected the command.
- **AC-3. Isolation.** Inspect the actual mounts and try reads as the Gateway,
  Harness tool and a sibling Agent. Only the companion can read the projected
  keytab and TGT. Inspect the cache for exactly the approved service ticket.
  Deny a foreign reference, a mismatched principal, an unapproved destination
  and an ordinary binding without its own grant. Deny unauthorized imports.
  Interrupt provisioning. Verify that retries cannot transfer access to a
  replacement with the same name or deploy a different assignment.
- **AC-4. Continuity.** Block the KDC at startup, restore it and observe
  renewal and reacquisition. Force ticket expiry during an outage. Separately
  stop the Worker through lease expiry and restart the containers. Verify
  process termination and blocked restart, then authenticate after recovery.
  Rotate the keytab. Recover the original first deployment receipt without
  starting another workload. Redeploy and verify use of the new key.
- **AC-5. Cleanup.** Withdraw access during preparation and while running.
  Interrupt cleanup and restart the Worker. Check timing, redacted audit
  records, reverse cleanup after partial failure, removal of projections and
  caches, and survival of a newer revision and external keys. Redeploy with
  `[]` and verify both files are absent. Delete an undeployed Agent with
  an assignment. Check import cleanup before deleting the Namespace.

## Delivery and verification

Start implementation from the latest upstream `main`. The earlier
[Kerberos prototype](https://github.com/openclaw/openclaw-enterprise/pull/7784)
built runtime settings during admission. This proposal moves that result to
`prepareRevision`. AC-1 through AC-5 need fresh evidence.

Submit the contract for review before implementation. Write a separate plan
for the shared contract and selection, then qualify Kerberos in one Installation.
To stop rollout, stop affected Agents and retain the registration for cleanup.

## Future work

- Give administrators an uninstall hook to drain dependencies, release
  Driver-owned assets and remove a registration safely. See the
  [earlier uninstall proposal](https://github.com/openclaw/openclaw-enterprise/pull/7819).
- Let the Kerberos Driver provision a KDC in `ensureNamespace`. That requires
  a separate decision about realm storage, administration and deletion.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-02 14:59 PST — Propose the four hooks and automated Kerberos provisioning against upstream `80ca13b69`.
