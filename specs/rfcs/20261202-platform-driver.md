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
An Installation operator registers a YAML manifest. Agents select its ID.
Kubernetes Compute adds the declared sidecars, data volumes and Harness
mounts when it builds each selected Agent Pod.

Kerberos is the first manifest. Customers can supply their own daemon image.
Only the daemon receives the keytab. The Harness reads the service ticket
cache. The Gateway receives neither credential.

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
Defer uninstall, external Secret stores, principal creation and Key
Distribution Center (KDC) provisioning.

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
   combined requirements against Restrictions before launch. Enforce execution
   conditions during activation, repair and restart.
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

The operator supplies a read-only file to the controller. Parse one versioned
document. Reject unknown fields, duplicate keys, inline credentials and
unapproved images. The Agent supplies only IDs. Never execute templates or
pass YAML directly to the Kubernetes API.

Use Kubernetes container and volume fields with OCE input, Harness and
execution rules. For data only, declare `version`, `volumes` and
`harness.volumeMounts`. Omit credentials, sidecars and execution conditions.

| Field                 | What Compute accepts                                                                                                                                                                                                  |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sidecars`            | Digest-pinned images, command, arguments, environment, mounts, resource limits and probes. Run each daemon as a [restartable init container](https://kubernetes.io/docs/concepts/workloads/pods/sidecar-containers/). |
| `initContainers`      | One-time setup with the same isolation. Complete setup before dependent sidecars start.                                                                                                                               |
| `volumes`             | Size-limited memory volumes, approved immutable Namespace ConfigMaps and private file inputs.                                                                                                                         |
| `harness`             | Read-only data mounts and non-secret environment values.                                                                                                                                                              |
| `executionConditions` | Required files and expiry signals that control Harness execution.                                                                                                                                                     |

Compute scopes container and volume names to the registration and revision. Reject
reserved or overlapping paths, duplicate variables, undeclared volumes,
host access, privilege escalation and changes to workload identity.
Compute owns security settings and the Pod template. Roll out a replacement
through the existing deployment flow. Never modify a running Pod.

### Provision an Agent in one run

Ship a reference manifest, ticket daemon and provisioning workflow.
Customers can substitute a compatible image or adapt the manifest.
`ensureNamespace` checks configuration and private storage without a keytab
or KDC administration rights. Installation credentials stay controller-only.

An administrator supplies a principal and keytab through a protected input.
Trusted automation performs these steps in a ready Namespace.

1. **Create.** Use [Agent creation](../../docs/reference/agents.md) to save a
   stopped draft named `reports`. Set `executionMode: dedicated` and
   `platformDrivers: ["kerberos"]`. Save the returned Agent ID.
2. **Assign.** Send the ID, principal and keytab through the [credential API](#apis).
   The declared `kerberos-keytab` validator checks that all keys belong to
   the approved principal, for example `reports-reader@EXAMPLE.TEST`.
   OCC stores a private Secret and returns the assignment version.
   Missing required inputs block deployment.
3. **Deploy.** Call [guarded first deployment](../../docs/reference/agents/deployment.md#guarded-first-deployment)
   with the same Agent ID and assignment version. Wait for deployment success.

Keep the IDs for retries. Stop if creation is uncertain. A replacement can
reuse an Agent name, so a name alone must never authorize import.

### Run the customer’s ticket daemon

The daemon keeps the keytab and ticket-granting ticket (TGT) private.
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
      - --deadline=/run/tickets/valid-until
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
executionConditions:
  - producer: renew
    requiredFile: /run/tickets/cache
    validUntilFile: /run/tickets/valid-until
    onLoss: stopHarness
```

`prepareRevision` returns a typed `RuntimeContribution`. It replaces
`secretRef.input` with the pinned reference and sets `OCE_PRINCIPAL` on
`renew`. Only that container can mount the keytab. The contribution includes
file ownership, modes, resource limits and permitted destinations. Compute
verifies containment before projection. Pod network policy alone cannot separate
daemon KDC access from Harness service access. Reject layouts where
the Sandbox cannot enforce both limits.

The daemon renews or reacquires its TGT. It can export a service ticket
with [MIT Kerberos `kvno --out-cache`](https://web.mit.edu/kerberos/krb5-latest/doc/user/user_commands/kvno.html).
Stage privately. Verify the client, service and absence of other tickets
before atomic publication. Mount the directory so readers
see replacements. Publish a Unix deadline no later than ticket expiry.
Delete both files on expiry. Wrap incompatible images to implement the
deadline and [execution lease](#withdrawal-and-recovery).

A startup probe waits for a usable cache. The Harness supervisor checks both
files and the deadline before every start and during execution, even if the
daemon crashes. On loss or expiry, stop the process tree and block readiness
and restart until credentials and authority recover.

## Interface changes

### APIs

[Agent create and update](../../packages/contracts/src/api/routes.ts) accept
`platformDrivers?: string[]`. Reject duplicates, unknown IDs and objects.
Default new and legacy Agents to `[]`. [PATCH](../../docs/reference/agents.md#editable-configuration)
accepts this field alone. Omission preserves selection. A list replaces it.
Deploy `[]` to detach without deleting assignments. Reads return draft IDs
on Agents and frozen IDs on revisions.

For registrations that require an Agent credential, add
`/namespaces/{namespaceId}/agents/{agentId}/platform-drivers/{driverId}/credential`.
PUT imports a subject and base64 file over a protected connection.
The registration selects the validator. PUT and metadata-only GET return
the assignment version. Require absence on creation and the exact Agent
and version for rotation or DELETE (withdrawal). Resolve uncertain writes
with GET. Stop on ambiguity.

Pass expected IDs and assignment versions to `deploy-first`. Compare
atomically at admission. Include both in [receipt hashing](../../packages/occ/src/agent-deployment-requests.ts)
and recovery. Preserve legacy digests when omitted.

Check readiness, compatibility and inputs before [replacement](../../docs/reference/agents/planned-replacement.md)
stops the predecessor. Preparation or KDC failure can still interrupt service.

### IAM

Keep [Agent authorization](../../docs/reference/authorization.md). The run
needs Agent creation and deployment rights, Configuration `read` for admission
and recovery, and AgentRevision `read` for status. Draft edits need Agent `update`.

Platform Drivers have administrative Secret access. Neither users nor Agent
principals need or gain keytab `operate`. Ordinary bindings retain their checks.
Imports, rotation, withdrawal and metadata require Installation `administer`
and exact Namespace and Agent `read`. Regular deployers cannot specify
principals, Secrets or paths.

Tools can copy service tickets. This requires a [credential boundary exception](../../docs/design/safeguards.md#secret-access).
Audit actor, registration, scope, decision and cleanup. Exclude credentials
and raw errors from reads, revisions, logs and audit.

### Database entities

Store selection on the [Agent](../../packages/contracts/src/index.ts).
Keep one assignment per Installation, Namespace, Agent and registration.
Reserve imports before Secret writes. Recover by reservation ID. Publish
subject and version only after success. Rotation permanently withdraws the
prior version. Redeploy to resume. After consumers stop, retry removal of
abandoned and retired imports. [Agent deletion](../../apps/controller/src/worker.ts) removes
unused assignments before releasing identities.

At [admission](../../packages/occ/src/agent-deployment-admission.ts), freeze ordered IDs,
implementation versions, canonical manifest and digest, immutable ConfigMap
UIDs and digests, settings, assignment and exact Secret versions in the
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
  for 150 seconds to cover projection delays. Compute mounts expiry read-only.
  The daemon and supervisor enforce it at startup, restart and continuously.
- **Unavailable.** Block starts and renewal. Retry. At expiry stop ticket
  requests and Harness execution. Outages can delay cleanup.
- **Withdrawn.** Denial, removal or replacement of required credentials
  permanently withdraws the revision. Persist withdrawal and queue cleanup
  under release-only authority even if the deployer loses access. Check
  revision identity to preserve successors and later stops. Copied tickets
  can remain valid until expiry.

## Simplifications

One implementation serves multiple registrations. Kerberos needs a manifest,
a bundled keytab validator and a replaceable daemon. It needs no separate
Driver or Kerberos logic in OCC deployment or Compute. Reuse Namespace
coordination and revision retirement.

## Acceptance Criteria

Use the production workflow, a customer image, an existing KDC, an issued
keytab and a real protected service. Record missing prerequisites. Keep
setup out of test helpers.

- **AC-1. Selection and composition.** Register Kerberos and a ConfigMap-only
  manifest with the same Driver. Verify setup in existing and new Namespaces.
  Redeploy an existing Agent with both. Check order and isolation. Verify
  data alone needs no daemon or credential and unselected Agents get neither
  mount. Edit the manifest and retry the old revision. Verify frozen inputs.
  Reject unsafe manifests, conflicting mounts and unsupported workloads.

- **AC-2. Authentication.** Provision without prior Agent or Secret IDs.
  Redeploy as a regular user. Verify that neither user nor Agent needs or
  gains keytab `operate`. Run a tool through chat on the dedicated Codex
  Harness. Match a fresh value in its reply to the service's record for the
  approved principal. Record whether a live model or deterministic endpoint
  selected the command.
- **AC-3. Isolation.** Inspect the actual mounts and try reads as the Gateway,
  Harness tool and a sibling Agent. Only the daemon can read the projected
  keytab and TGT. Inspect the cache for exactly the approved service ticket.
  Deny a foreign reference, a mismatched principal, an unapproved destination
  and an ordinary binding without its own grant. Deny unauthorized imports.
  Interrupt provisioning. Verify that retries cannot transfer access to a
  replacement with the same name or deploy a different assignment.
- **AC-4. Continuity.** Block the KDC at startup, restore it and observe
  renewal and reacquisition. Crash the daemon and let the ticket expire during an outage. Separately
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
- Consider KDC provisioning separately. Define realm ownership and deletion first.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-08 13:53 PST — Use one Kubernetes manifest Driver for sidecars and data mounts. Configure Kerberos as its first example.
- 2026-12-02 14:59 PST — Propose the four hooks and automated Kerberos provisioning against upstream `80ca13b69`.
