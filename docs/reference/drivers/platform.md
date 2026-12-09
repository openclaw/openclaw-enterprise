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

Use Platform Drivers to run a daemon or share files with a dedicated Codex
Harness on a single Kubernetes cluster. The operator registers manifests.
Agent owners select registration IDs. Compute controls the Pod and its
NetworkPolicy. The Gateway stays in a separate Pod.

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
| <a id="method-prepare-revision"></a>`prepareRevision(context)` | Required    | Return a typed contribution from the private revision snapshot.       |
| <a id="method-cleanup-revision"></a>`cleanupRevision(context)` | Required    | Release the saved scope after Compute stops its consumers.            |
| <a id="method-delete-namespace"></a>`deleteNamespace(context)` | Required    | Release registration resources before Compute deletes infrastructure. |

## IAM

Draft edits require Agent `update`. Deployment and recovery retain the
[Agent permissions](../agents/deployment.md). Private file operations require
Installation `administer` and exact Namespace and Agent `read`. The importer
and the Agent need no Secret grant. Existing Credential Source checks still apply.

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
    W->>C: Start and check the Harness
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
and digests, and private file references. A file edit takes effect after
controller restart and redeployment. Compute checks Harness variable and mount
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

Create the immutable ConfigMap in the Agent's Kubernetes namespace. Use this
data-only manifest.

```yaml
version: 1
volumes:
  - name: settings
    configMap: { name: report-settings }
harness:
  volumeMounts:
    - { name: settings, mountPath: /etc/reports, readOnly: true }
```

Save `platformDrivers: [reports]` on the Agent draft and deploy. The default is
`[]`. PATCH replaces the list and omission preserves it. Deploy `[]` to detach
without removing assignments. A revision reports IDs in Installation order.

### Processes and access

- List digest-pinned images in `platformPolicy.images`. Each process needs a
  `name` and `image`. Omit `command` to use the image entrypoint. Optional fields include `args`,
  non-secret `env`, `volumeMounts` and CPU and memory `resources.limits`.
- If another Driver has a workload start hook, omit Harness environment
  variables. The hook can choose names only at launch. Admission refuses the
  combination before replacement. Read-only mounts remain available.
- One-time `initContainers` complete before `sidecars`. Sidecars use native
  restartable init containers and optional exec startup, readiness and liveness
  probes. The Harness reads directory mounts. A writable volume must be an
  `emptyDir` with `medium: Memory` and a `sizeLimit`.
- List permitted IP or CIDR TCP rules in `platformPolicy.destinations`. The
  manifest requests ports for those exact destinations. Native NetworkPolicy
  grants access to the whole Harness Pod. DNS destinations fail admission.
  Codex command permissions can restrict access further.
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

For a limited Codex network profile, allow the service IP in
`plugins.entries.codex.config.appServer.networkProxy.domains`. Compute adds
the frozen Harness mounts, such as `/run/tickets`, to the native profile's
read-only paths. Sidecar-only mounts stay private.

### Private files

Declare `credential` with `name`, `format` (`opaque` or `kerberos-keytab`),
`target` sidecar and `subjectEnv`. Add a volume with
`secretRef: {input: <name>, file: <relative-path>}`. Only the named sidecar
can mount it. The mode is `0440`.

Use HTTPS for
`/namespaces/{namespaceId}/agents/{agentId}/platform-drivers/{driverId}/credential`.
For TLS termination, configure an HTTPS public origin and the ingress peer in
Helm `api.trustedProxy`. The ingress must replace `X-Forwarded-Proto` with the
single value `https`. Direct loopback imports also work.
PUT accepts `subject` and canonical base64 `file` up to 256 KiB decoded.
Omit `expectedVersion` for the first import. Send the current version on
rotation or DELETE. GET returns the committed version or null during a pending
write. An unchanged result cannot rule out later publication. Stop if the
outcome is unclear. Pending reservations block conflicting writes until
publication or collection.

The keytab validator accepts [MIT v2 records](https://web.mit.edu/kerberos/krb5-latest/doc/formats/keytab_file_format.html)
and [Heimdal flags](https://manpages.debian.org/testing/heimdal-dev/krb5_fileformats.3.en.html)
after the 32-bit key version. Each live key must match the subject.
Deleted slots must contain only zero bytes.

For `deploy-first`, send `expectedPlatformDrivers` in draft order and
`expectedPlatformAssignments` as an object keyed by registration ID. Supply
the same values as JSON query parameters for receipt recovery.
Rotation and withdrawal invalidate dependent revisions. Redeploy to resume.

## Limits

Plain Kubernetes Codex uses a readable model credential and requires
[development mode](../agents/deployment.md#development-mode), even with a
data-only manifest. Shared files can contain copyable credentials. A copied
credential can remain valid after withdrawal. Embedded and provider-managed
Harnesses are unsupported.

OCC checks authority at deployment. The Worker rechecks before stopping a
predecessor, projecting private data, activating or repairing a revision.
An unavailable authority check defers the operation. Approved Pods keep
running, and Kubernetes can restart containers while the Worker is offline.

During healthy reconciliation the Worker checks active revisions every
60 seconds. A confirmed denial permanently withdraws that revision.
A Worker outage can delay revocation and cleanup until reconciliation resumes.
Credential expiry remains independent.

## Troubleshooting

| Symptom             | Check                                                            | Recovery and expected result                                             |
| ------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Deployment refused  | Readiness, allowlists, ConfigMap identity and assignment version | Correct the input and deploy a new revision.                             |
| Replacement pending | Worker health and IAM availability                               | Restore authority checks. Redeploy after confirmed withdrawal.           |
| Sidecar unready     | Broker status and probes                                         | Restore issuance and check Pod readiness. Never print the token or file. |

## Implementations

[`KubernetesManifestPlatformDriver`](../../../apps/controller/src/drivers/platform/manifest.ts) binds one file per registration.
Kerberos interoperability requires separate qualification.

## Related

- [Driver selection](selection.md)
- [Kubernetes networking](kubernetes-compute/networking-and-isolation.md)
- [Kubernetes verification](../../testing/kubernetes.md)
