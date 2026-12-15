---
kind: reference/driver
---

# PlatformDriver contract

**Interface contents**

- [Properties](#properties)
  - [id](#property-id)
  - [capability](#property-capability)
  - [implementation](#property-implementation)
- [Methods](#methods)
  - [enableRouting](#method-enable-routing)
  - [ensureNamespace](#method-ensure-namespace)
  - [prepareRevision](#method-prepare-revision)
  - [cleanupRevision](#method-cleanup-revision)
  - [deleteNamespace](#method-delete-namespace)

## Overview

Use a Platform Driver to add a daemon, setup step, read-only files or
approved labels to an Agent's Kubernetes Gateway Pod. The Agent must have a
dedicated Harness. Kubernetes Compute owns the Gateway even when OpenShell
owns the Harness. No Platform input reaches the Harness Pod.

## Interface

The [contract](../../../packages/contracts/src/drivers/platform/index.ts)
extends Driver. The [Namespace coordinator](../../flows/compute-driver-lifecycle-hooks.md)
and Worker call the hooks.

### Properties

| Property                                             | Requirement | Value and meaning                 |
| ---------------------------------------------------- | ----------- | --------------------------------- |
| <a id="property-id"></a>`id`                         | Required    | Unique Installation registration  |
| <a id="property-capability"></a>`capability`         | Required    | `platform`                        |
| <a id="property-implementation"></a>`implementation` | Required    | Versioned implementation identity |

### Methods

| Method                                                         | Requirement | Caller and behavior                                                   |
| -------------------------------------------------------------- | ----------- | --------------------------------------------------------------------- |
| <a id="method-enable-routing"></a>`enableRouting()`            | Required    | Return deterministic TCP rules without Secret access.                 |
| <a id="method-ensure-namespace"></a>`ensureNamespace(context)` | Required    | Check prerequisites before dependent deployments.                     |
| <a id="method-prepare-revision"></a>`prepareRevision(context)` | Required    | Return a `GatewayContribution` from the private revision snapshot.    |
| <a id="method-cleanup-revision"></a>`cleanupRevision(context)` | Required    | Release the saved scope after Compute stops its consumers.            |
| <a id="method-delete-namespace"></a>`deleteNamespace(context)` | Required    | Release registration resources before Compute deletes infrastructure. |

## IAM

Draft edits require Agent `update`. Deployment and recovery retain the
[Agent permissions](../agents/deployment.md). Selection grants no Secret access. Existing Credential Source checks still apply.

## Lifecycle

```mermaid
sequenceDiagram
    participant O as OCC
    participant D as Platform Driver
    participant W as Worker
    participant C as Compute
    O->>D: Set up the Namespace
    O->>D: Request selected routes
    O->>C: Check inputs before replacement
    W->>D: Prepare the saved revision
    D-->>W: Return contribution
    W->>C: Compose and check the Gateway
    alt Authority still valid
        W->>C: Reconcile the approved revision
    else Check unavailable
        W->>W: Retry without replacing the serving revision
    else Withdrawn
        W->>C: Stop consumers and remove copies
        W->>D: Clean up the revision
    end
```

Setup and preparation follow Installation order. Cleanup runs in reverse.
New Namespaces wait for setup. The Worker checks existing Namespaces in the
background. Missing registrations block dependent operations. Keep them
installed until their Agents and Namespaces are gone.

Admission saves the implementation, manifest, destinations, ConfigMap UIDs
and digests. A file edit takes effect after
controller restart and redeployment. Compute checks Gateway variable and mount
conflicts before replacement. It verifies the source ConfigMap UID and digest
when it makes a revision copy. Maintenance checks the owned immutable copy.
If that copy is missing, repair requires the original source. New deployments
always need a live source. Compute removes copies and grants after consumers stop.

## Configuration

Mount the same operator-owned, read-only manifest files on the API and Worker.
For Helm, set `installation.platformManifestConfigMap` to an operator-owned
ConfigMap in the controller namespace. Its keys appear under `/etc/oce/platform`.
Add these entries to the Installation YAML.

```yaml
drivers:
  platform:
    - id: reports
      manifestPath: /etc/oce/platform/reports.yaml
platformPolicy:
  configMaps: [report-settings]
```

Create the immutable ConfigMap in the Agent's Gateway namespace. Use this
data-only manifest.

```yaml
version: 1
volumes:
  - name: settings
    configMap: { name: report-settings }
gateway:
  volumeMounts:
    - { name: settings, mountPath: /etc/reports, readOnly: true }
```

Save `platformDrivers: [reports]` on the Agent draft and deploy. The default is
`[]`. PATCH replaces the list and omission preserves it. Deploy `[]` to detach
from the Gateway. A revision reports IDs in Installation order.
For `deploy-first`, send `expectedPlatformDrivers` in draft order. Supply
the same list as a JSON query parameter for receipt recovery.

### Pod labels

List exact key and value pairs under `platformPolicy.podLabels` in the
Installation. For example, set `mesh.example.org/enroll: ["enabled"]`.
A manifest can then set `podLabels: { mesh.example.org/enroll: enabled }`.
The default permits no labels. Conflicting values and reserved selectors,
including OCE, Kubernetes and OpenShell identities, fail admission even
if listed. Compute leaves Deployment selectors and Namespace labels intact.
Check the admission webhooks and network rules each label selects before
you approve it. Operators manage the mesh.

### Processes and access

- List digest-pinned images in `platformPolicy.images`. Each process needs a
  `name` and `image`. Omit `command` to use the image entrypoint. Optional fields include `args`,
  non-secret `env`, `volumeMounts` and CPU and memory `resources.limits`.
- Set non-secret variables in `gateway.env` and read-only directory mounts
  in `gateway.volumeMounts`. Keep names and paths distinct from existing
  Gateway settings and mounts. Use `/run/tickets` for a shared cache.

- One-time `initContainers` complete before `sidecars`. Sidecars use native
  restartable init containers and optional exec startup, readiness and liveness
  probes. The image entrypoint must handle `SIGTERM` as PID 1 to drain promptly.
  Set `terminationGracePeriodSeconds` on startup or liveness probes to limit
  restart time separately from Gateway shutdown. A writable volume must be an
  `emptyDir` with `medium: Memory` and a `sizeLimit`.
- List permitted IP or CIDR TCP rules in `platformPolicy.destinations`. The
  manifest requests ports for those exact destinations. Native NetworkPolicy
  grants access to the whole Gateway Pod. DNS destinations fail admission.
  A Gateway with channels must also satisfy channel egress restrictions.
  Containers share loopback. Use only trusted images and protect local services.
- Declare every Kubernetes API audience in `platformPolicy.apiServerAudiences`,
  including custom audiences. Then allow broker audiences in
  `platformPolicy.tokenAudiences`. The lists must be disjoint. Kubernetes
  discovery does not expose the complete API audience list. Check the API
  server configuration and update both controllers before changing it.
  An omitted API audience could make a broker token usable at the API server.
  The active OCE projection audience is also forbidden. Set `maxTokenLifetimeSeconds` if the
  default of 3600 seconds is unsuitable. A projected volume contains exactly
  one `serviceAccountToken` with `audience`, `expirationSeconds` and a relative
  `path`. Mount it read-only in one sidecar. Reopen the file on each use.
  Token rotation does not extend execution authority.

The Gateway ServiceAccount stays stable for the Agent. Automatic token
mounting stays off. The broker must verify the token and check its bound
Pod UID to distinguish revisions. Keep private broker responses in a
sidecar-only memory volume. Publish only approved output to the Gateway.
OCE provides no import or Gateway-to-Harness file transfer.

## Limits

Embedded execution is unsupported. Existing
[development mode](../agents/deployment.md#development-mode) rules apply.
Unsandboxed Kubernetes Agents require explicit opt-in, including for
data-only mounts. An otherwise eligible sandboxed Agent needs no extra
opt-in. A copied credential can remain valid after withdrawal.

OCC checks authority at deployment. The Worker rechecks before stopping a
predecessor, projecting inputs, activating or repairing a revision.
An unavailable authority check defers the operation. Approved Pods keep
running, and Kubernetes can restart containers while the Worker is offline.

During healthy reconciliation the Worker checks active revisions every
60 seconds. A confirmed denial permanently withdraws that revision.
A Worker outage can delay revocation and cleanup until reconciliation resumes.
Credential expiry remains independent.

## Troubleshooting

| Symptom             | Check                                                         | Recovery and expected result                                             |
| ------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Deployment refused  | Readiness, allowlists, ConfigMap identity and label conflicts | Correct the input and deploy a new revision.                             |
| Replacement pending | Worker health and IAM availability                            | Restore authority checks. Redeploy after confirmed withdrawal.           |
| Sidecar unready     | Broker status and probes                                      | Restore issuance and check Pod readiness. Never print the token or file. |

## Implementations

[`KubernetesManifestPlatformDriver`](../../../apps/controller/src/drivers/platform/manifest.ts) binds one file per registration.
Kerberos interoperability requires separate qualification.

## Related

- [Driver selection](selection.md)
- [Kubernetes networking](kubernetes-compute/networking-and-isolation.md)
- [Kubernetes verification](../../testing/kubernetes.md)
