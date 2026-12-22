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
  - [prepareRevision](#method-prepare-revision)

## Overview

Use a Platform Driver to add a daemon, setup step, read-only files or
an inline OpenClaw plugin to an Agent's Kubernetes Gateway Pod. The Agent
must have a dedicated Harness. Kubernetes Compute owns the Gateway even
when OpenShell owns the Harness. The Harness receives no plugin code or
Platform mounts. A Gateway plugin can send files through File Transfer.

## Interface

The [contract](../../../packages/contracts/src/drivers/platform/index.ts)
extends Driver. Both methods run synchronously without I/O. The
[Worker and Compute](../../flows/compute-driver-lifecycle-hooks.md) own all effects.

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
| <a id="method-prepare-revision"></a>`prepareRevision(context)` | Required    | Return a deterministic `GatewayContribution` from the saved revision. |

## IAM

Draft edits require Agent `update`. Each new deployment requires Agent
`deploy`, including replacement and detach. [Stop](../agents/deployment.md#stop-and-resume)
requires Agent `operate`. Selection grants no Secret access. Existing
Credential Source checks still apply.

## Lifecycle

```mermaid
sequenceDiagram
    participant O as OCC
    participant D as Platform Driver
    participant W as Worker
    participant C as Compute
    O->>D: Request selected routes
    O->>C: Check inputs before replacement
    W->>D: Prepare the saved revision
    D-->>W: Return contribution
    W->>C: Compose and check the Gateway
    alt Deployment succeeded and resources remain authorized
        W->>C: Reconcile the approved revision
    else Check unavailable
        W->>W: Retry without replacing the serving revision
    else Stop or credential withdrawal
        W->>C: Stop consumers and remove copies
    end
```

OCC calls selected Drivers in Installation order. New and existing
Namespaces need no setup. Missing registrations block new selections
and deployments. Compute stops consumers and removes revision grants and
copies from saved inputs. It retries interrupted cleanup. Removing a
registration does not prevent Stop, cleanup or Namespace deletion.

Admission saves the implementation, manifest, destinations, ConfigMap UIDs
and digests. A file edit takes effect after
controller restart and redeployment. Compute uses the same composition rules before
replacement and when it checks the final Gateway template. It verifies the source ConfigMap UID and digest
when it makes a revision copy. Maintenance checks the owned immutable copy.
If that copy is missing, repair requires the original source. New deployments
always need a live source.

Audit records include `platformDrivers` in draft order when an editor selects
Drivers on create or update. Detach records `[]`. Both deployment paths
record IDs in Installation order. The cleanup event identifies the revision
and its registration IDs. Retiring historical revisions again adds no event.
For inline extensions, `gatewayExtensions` records each registration ID,
plugin ID and source SHA-256. When the list is too large for the deployment
event, that event records `gatewayExtensionCount`. Match its ID to
`deploymentEventId` on `openclaw.agents.platform.extensions` events.
Use `batchIndex` and `batchCount` to check that all batches arrived.
If the deployment event has `platformDriverCount`, find `platformDrivers`
in batch zero. The deployment event retains the authorization evidence.
Audit records exclude manifests, module code and credentials.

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

Keep credentials out of manifests. OCC rejects literal Basic authorization
headers, the `--password` option with a separate or attached value, and URLs
containing a password. Use file paths for approved inputs, such as
`--password-file=/run/identity/password`.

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

### Install a Gateway extension

Only trusted Installation operators should be able to write a Platform
manifest or its ConfigMap. An extension runs with the authority of the
Gateway process. It can read Gateway data and make privileged calls.
The source digest identifies the code in a revision. It provides no isolation.

Keep [Gateway managed mode](../agents/gateway-managed-mode.md) enabled.
A native edit could redirect the workspace to another node. Keep the generated
`gateway.auth.password` environment reference. The launcher uses it to read
the live plugin registry. Compute checks both settings before handoff.

Add `extensions` under `gateway` in the registered manifest. This example
registers a startup hook. It requires no sidecar or volume.

```yaml
version: 1
gateway:
  extensions:
    - id: example-start
      inline: |
        export default function register(api) {
          if (api.registrationMode !== "full") return
          api.on("gateway_start", () => api.logger.info("Example extension active"))
        }
```

Each entry requires a unique Platform name and a nonempty inline JavaScript
module. Use a self-contained ES module. File paths, URLs and operator-supplied
digests are invalid as source fields. Keep the entire manifest within 256 KiB.
The API and Worker pin the exact decoded UTF-8 bytes, including any final
newline. Reload both processes and deploy a new revision to change the code.

Compute reserves bundled plugin IDs and their aliases. It rejects conflicts
with configured, disabled or denied plugins. Remove custom `plugins.load.paths`
before selecting an extension. A plugin's directory name can differ from
its manifest ID, so Compute cannot verify the IDs in those paths. OCE can
still load its audit and MCP policy plugins.

The API and Worker check the [combined Gateway ConfigMap size](compute-admission.md#gateway-configmap-size)
before replacement. If the Installation requires tracing, enable plugins,
enable `diagnostics-otel` and remove it from `plugins.deny`.

On startup, verify that the plugin is active in the current Gateway registry.
Check the module's output separately. A plugin can be active before a
workspace node connects.

#### Send a file to a dedicated Harness

Read `plugins.entries["file-transfer"].config.workspaces.main` from the
current runtime configuration. Wait for the node with that exact `nodeId`
to connect. Use `api.runtime.nodes.invoke` to send `file.write` under
`remoteRoot`. The [working example](../../../specs/rfcs/20261217-gateway-extensions.md#write-a-file-through-the-paired-node)
checks the path, size and digest in the receipt. It sends new content
and resends on reconnect. File Transfer enforces the paired node's command
and path permissions.

The workspace retains files after Stop or detach. Overwrites can happen
in place. The application must coordinate readers, expiry and deletion.
Any tool that can read a ticket can copy it. Delivering a usable credential
requires [development mode](../agents/deployment.md#development-mode),
including on OpenShell. Keep the broker token and keytab in the sidecar.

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
OCE does not import the broker's keytab.

## Limits

Embedded execution is unsupported. Existing
[development mode](../agents/deployment.md#development-mode) rules apply.
Unsandboxed Kubernetes Agents require explicit opt-in, including for
data-only mounts. An otherwise eligible sandboxed Agent needs no extra
opt-in for a non-credential file. A copied credential can remain valid after withdrawal.

### Deployment authority and recovery

OCC checks the deployer at admission. The Worker checks again before a
pending deployment stops a serving predecessor, projects inputs or activates.
An unavailable authority check defers the change. A denial refuses the candidate.
If registration or ConfigMap checks fail before the predecessor stops, the
Worker can still repair that predecessor after the candidate fails.

After deployment succeeds, removing `deploy` or disabling the deployer's
account does not stop the Agent. The Worker repairs that active revision
from its saved inputs. A selected revision can still be activating. Until
deployment succeeds, its deployer must remain authorized. If the original
deployment exhausts recovery after publication, the Worker retires that
failed candidate. This rule also applies to detach.

Resource and credential permissions remain independent. For revisions with
bound credentials the Worker rechecks grants during maintenance. Confirmed
loss of required access can withdraw that revision. Use Stop to drain a
running Agent, or [withdraw a Source](../credential-sources/withdrawal.md)
to revoke a specific binding. A Worker outage can delay cleanup. Kubernetes
can restart containers during the outage. Credentials still expire.

## Troubleshooting

| Symptom             | Check                                                                | Recovery and expected result                                             |
| ------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Deployment refused  | Registration IDs, allowlists, ConfigMap identity and mount conflicts | Correct the input and deploy a new revision.                             |
| Replacement pending | Worker health and IAM availability                                   | Restore authority checks. Redeploy after confirmed withdrawal.           |
| Sidecar unready     | Broker status and probes                                             | Restore issuance and check Pod readiness. Never print the token or file. |

## Implementations

[`KubernetesManifestPlatformDriver`](../../../apps/controller/src/drivers/platform/manifest.ts) binds one file per registration.
Kerberos interoperability requires separate qualification.

## Related

- [Driver selection](selection.md)
- [Kubernetes networking](kubernetes-compute/networking-and-isolation.md)
- [Kubernetes verification](../../testing/ci.md#platform-driver)
