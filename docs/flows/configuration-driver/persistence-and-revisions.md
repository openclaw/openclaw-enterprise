<span id="configuration-persistence-and-revision-snapshots" class="anchor-alias"></span>

# Configuration persistence and Agent revision snapshots

Trace how OCC reads a Configuration and saves its values in an Agent revision. See the [parent flow](../configuration-driver.md) for its context and overall sequence.

## Execution trace

### 4. Lock metadata and invoke the selected Configuration Driver

`apps/controller/src/drivers/configuration/kubernetes/index.ts:KubernetesConfigurationDriver.create`

Configuration ownership, immutable `kind: "agent"`, generation, creation time,
normalized Credential Source bindings, and server-generated `cfg_` identity are persisted by
[PostgreSQL platform state](../../../packages/occ/src/state/postgres-state.ts);
the live configuration document is not duplicated into Configuration metadata.
Before calling the bundled or installed Configuration Driver, OCC validates model
provider settings and applies [the roster rules](../../../packages/occ/src/openclaw-roster.ts).
`requireDeployableRoster` rejects invalid `agents` rosters, models outside the
`<provider>/<model>` format (including `openrouter:auto`) and fallbacks on
another provider. `requireConsistentModelPolicy` runs the deployment resolver.
It rejects conflicting runtime settings and catalog rows without a matching
[primary, fallback, or selectable Codex model](../../reference/harness-execution.md#native-runtime-selection).
Save and deployment report these errors in the same order. A draft can still
omit a required model or runtime until deployment.
OCC also applies [the settings rules](../../../packages/occ/src/configuration-settings.ts).
These reject unsupported Codex approval policies, a literal `gateway.auth.password`
or unreadable password reference (`gatewayPasswordRequirement`), retired
settings such as `security.preset`, and startup-invalid `utilityModel` shapes
(empty strings, aliases, and older stored rows remain allowed).
OCC also calls the selected Compute Driver's optional
[`validateConfiguration`](../../reference/drivers/compute-admission.md). On
Kubernetes, this check refuses unsupported channels, model credentials outside the Harness
authentication binding, and model selections or provider `apiKey`s off the
primary model's provider. Configuration create and update, Agent provisioning and
Preset save run this one set (`validateConfigurationContent` in
[OCC](../../../packages/occ/src/configuration-operations.ts)); a Preset value that waits on a
variable is checked as far as its written text goes, and in full once filled.
Preset save skips the catalog and runtime checks; its launch's Configuration runs them.

Bundled Kubernetes [channel validation](../../../packages/occ/src/channel-secret-bindings.ts)
refuses Slack policy references on Configuration writes and before deployment
can resolve a Slack credential. Enter the policy IDs directly.

Create, update and provisioning first call the Driver's optional
[`validateSize`](../../reference/drivers/configuration.md#optional-validation).
An oversized document returns `400 INVALID_REQUEST` with the size limit before
content validation.
A stored row that predates a rule still reads and an edit can replace it: a
bundled Driver checks a stored document only against
the credential-reference rules in force before 2026-10-12, and every write and
deployment against all of them. Those include a `${NAME}` reference or SecretRef
in every slot OpenClaw marks sensitive, channel and plugin secrets included
([list](../../reference/configuration/secrets.md#secret-boundaries)), and in a
plugin secret input also OpenClaw's whole `$NAME` shorthand, checked in
[the credential rules](../../../apps/controller/src/drivers/configuration/model-auth.ts),
which a Preset save runs too. The Driver owns backing document
storage and checks storage-specific identity and ownership. When the bundled
Kubernetes implementation is selected, `KubernetesConfigurationDriver` in
[the Kubernetes Configuration implementation](../../../apps/controller/src/drivers/configuration/kubernetes/index.ts)
validates its storage envelope, discovers its exact tenant-labeled Kubernetes
namespace using the existing cluster-scoped namespace-observer `get`/`list`
grant, and derives its deterministic ConfigMap name. For an externally owned
namespace explicitly selected by `existingNamespace`, the Compute worker first
binds its tenant identity during provisioning; Configuration creation returns
`409` until that explicitly external platform Namespace is `ready`. It then
checks object
ownership labels, kind/generation annotations, and creation time. Each ConfigMap
has exactly one data entry: `openclaw.json`, containing the serialized native
configuration document and its unresolved inline SecretRefs. Kubernetes driver
reads reject malformed stored objects, extra entries, and oversized documents.
Create calls
`createNamespacedConfigMap`, read calls `readNamespacedConfigMap`, replace calls
`replaceNamespacedConfigMap` with the observed `resourceVersion`, and delete
calls `deleteNamespacedConfigMap` with the observed object identity when
available. Creation starts at generation `1`; PATCH replaces the native document
and increments its stored generation. A document ahead of OCC metadata after rollback
makes GET and fresh deployment return `503 DEPENDENCY_UNAVAILABLE`.
See [PATCH recovery](../../reference/drivers/configuration.md#troubleshooting).

OCC registers compensation before Driver writes, skipping it on unknown PostgreSQL
commit outcome. After a lost reply, `inspectExact` permits undoing a
create on exact match or a delete on confirmed absence. Without it (filesystem development Driver), either requires reported success. Update restores
the prior document only if `read` finds the attempted generation. Failed
compensation returns `503`.

Rollback releases row locks. Before restoring deleted or updated documents, OCC rereads
metadata and skips changed or missing records. Restoration can
proceed if the reread fails and can race with in-flight writes or changes after the reread.

Each Kubernetes call has its own 10-second limit. A Configuration or Secret create,
update or delete gives all of its Kubernetes calls 12 seconds from the start of its API
handler (`apps/controller/src/admission/mutation-deadline.ts:withMutationDeadline`;
finding 3106). A call gets only the time left. A write is sent only with at least 2 seconds
left, and a read is retried only when its pause and 2 seconds fit. Otherwise nothing more is
sent: the request fails with `503 DEPENDENCY_UNAVAILABLE`, or with the error a sent read
already got. The audit append and the commit run after the budget and are not bounded by
it. Compensations, and the cleanup of a Secret create that was sent, also run after it,
each call with its own 10 seconds.
A referenced Configuration cannot be deleted. Tenant child-data access remains
limited to namespaced ConfigMap `create`, `get`, `update`, and `delete`;
Kubernetes cannot restrict `create` by `resourceNames`, so that verb must use
its own namespaced Role rule. ConfigMap `list`/`watch`, Secrets, Pods, and
cluster-wide tenant-resource access remain unavailable.

Startup validates the bundled Kubernetes Configuration Driver's authentication
configuration but does not probe tenant ConfigMaps or ConfigMap RBAC. Its first
exact CRUD call checks actual tenant namespace existence and authorization; a
driver-managed provisioning Namespace can return `503` until its Kubernetes
namespace and API RoleBinding are ready. Explicitly selected external Namespaces
instead reject Configuration creation with `409` before readiness; after
readiness, a missing API RoleBinding returns `503`. The development filesystem
Driver persists OCC-validated
documents under the configured root and checks only server-generated file
ownership. Installed implementations validate and use their own backing-storage
prerequisites.

<span id="5-resolve-the-agent-reference-and-freeze-an-immutable-revision" class="anchor-alias"></span>

<span id="5-resolve-the-agent-reference-and-freeze-an-immutable-agent-revision" class="anchor-alias"></span>

### 5. Resolve the Agent reference and save the deployment configuration

`packages/occ/src/agent-deployment-admission.ts:admitAgentDeployment`

`createAgent` and `updateAgent` in
[OCC](../../../packages/occ/src/agent-drafts.ts) separately authorize and verify the
Agent's exact same-Namespace `configurationId` and ensure its Configuration kind
is `"agent"`. They also run deployment's checks of the Agent against that
Configuration ([Agent save](../../reference/drivers/compute-admission.md#agent-save)):
the Sandbox execution mode, the Harness and its mode, and the Compute checks.
Agent save and deployment also refuse a stored Configuration that still contains
`security.preset`. The operator can read it and replace the field with
[explicit settings](../../guides/console/configuration-plugins-and-files.md#configuration-tab).
With a Compute Driver and a Harness resolver selected, every Agent save reads
its Configuration once from the Configuration Driver, inside the save's
transaction; a Driver outage then fails the save with `503`. `deployAgent` then locks the Agent, authorizes a read of the
referenced Configuration, and locks its ownership metadata. It authorizes the
caller's exact use of each bound Credential Source and checks the Agent service
principal's access. OCC verifies that each Source is ready, static and owned by
the selected TokenService. It checks Gateway delivery support and records the
owner instance in the revision. This check reads no credential values.

Next OCC reads the selected Configuration Driver's stored document. For the
bundled Kubernetes Driver, that document is the `openclaw.json` ConfigMap entry.
When the selected Sandbox Driver exposes `configureAgent`, OCC transforms a
frozen copy before Configuration Driver validation and Harness selection. The
stored reusable Configuration and its generation remain unchanged.
[`admitGatewaySecurityDefaults`](../../../packages/occ/src/gateway-security-defaults.ts)
then fills the [Gateway security defaults](../../reference/configuration.md#agent-references-and-immutable-versions)
on the copy. It preserves explicit settings. OCE refuses an explicit OpenClaw
sandbox mode other than `"off"` or a `tools.exec.host` of `"sandbox"` at save and
deployment because OCE provides the Agent's sandbox. Compute then
checks the Harness authentication binding (Kubernetes Compute also runs the shared
`requireOpenClawRoster`, the dedicated OpenClaw and Codex `main` Agent rules, and
[the rules](../../../apps/controller/src/drivers/compute/kubernetes/configuration-rules.ts)
preparation and the Gateway entrypoint apply after a dedicated deployment stops its
predecessors: enabled channels need a dedicated workload and `runtime.channelEgress`, a
Gateway hosting a workspace node needs the file-transfer plugin, and a Dedicated Codex
Gateway needs its codex plugin left on) and, through optional
`validateGatewaySettings`, the native gateway settings: Kubernetes and Docker Compute
refuse a setting every preparation would refuse with `409`, naming the setting and never
its value, before an Agent revision exists. Kubernetes and Docker Compute also refuse
listeners that routed traffic cannot reach, which the local readiness check would
pass: a `gateway.bind` other than `auto`, `lan` or `custom`, `custom` unless
`customBindHost` is `0.0.0.0`, and any `gateway.tailscale.mode` but `off`.
Kubernetes renders `lan` for an omitted or `auto` bind; an Agent revision prepared before
that keeps its immutable gateway document, and maintenance accepts exactly that
earlier rendering, until the Agent is deployed again. Every Compute Driver refuses native TLS and
a Codex approval policy outside `never`, `on-request` and `on-failure` this way;
Kubernetes also refuses a `gateway.auth.password` other than the
`OPENCLAW_GATEWAY_PASSWORD` reference. The selected PluginDriver's
optional `validateAgentConfiguration` then checks plugin selections against the
admitted values. OCC then applies
[`withAgentIdentityName`](../../../packages/occ/src/openclaw-roster.ts), which
sets the Agent name as the sole roster entry's `identity.name` unless the
Configuration names it ([rules](../../reference/agents/deployment.md#versions-and-deployment)).
OCC freezes the values and unresolved SecretRefs in `AgentRevision.configuration`.
The revision pins `configurationId`, `configurationKind`, `configurationGeneration`,
the OpenClaw or Codex Harness descriptor, execution mode, Compute and optional
Sandbox identities, Agent service principal and normalized Source bindings.
Model bindings identify the selected TokenService. The revision excludes backend
locators and credential values. Later Configuration edits apply to new deployments.

After any required runtime credential provisioning,
[`prepareComputeRevision`](../../../packages/occ/src/deployment-revision.ts)
calls the optional `admitRevision` hook. [Kubernetes Compute](../../../apps/controller/src/drivers/compute/kubernetes/index.ts)
uses `gatewayToolAndSkillConfiguration` during admission, preparation and activation.
It refuses [malformed settings](../../reference/drivers/compute-admission.md#gateway-tools-and-skills)
and [oversized Gateway ConfigMaps](../../reference/drivers/compute-admission.md#gateway-configmap-size)
before OCC saves the revision or queues replacement.

OCC saves the selected Driver's optional `snapshotRuntimeInputs` result in
`compute.runtimeInputs`. For locally managed dedicated Codex without protected
egress, Kubernetes uses the admitted Gateway and Agent images during preparation
and activation, including Gateway-based workspace setup. Missing snapshots use
current settings. Malformed or unknown snapshots fail validation. When immutable
images are required, saved tags fail before reconciliation. Deploy a new revision
with digest-pinned images. See [immutable runtime inputs](../../reference/drivers/compute-admission.md#immutable-runtime-inputs).

PostgreSQL enforces the supported kind, positive generation, exact admitted
snapshot shape, ownership, and Agent revision immutability. OCC records an
attributable sanitized admission event and hands the Agent revision to
Compute-owned reconciliation without resolving credential bytes or starting a
gateway during HTTP admission. During revision preparation, a development worker
can create or reuse exactly one gateway for the owning Agent.
When Kubernetes Compute owns that gateway, it creates a distinct immutable,
Agent-owned ConfigMap from the admitted configuration and mounts it
read-only at `OPENCLAW_CONFIG_PATH=/etc/openclaw/openclaw.json`. The gateway
wrapper (`GATEWAY_RUNTIME_ENTRYPOINT` in `kubernetes/runtime-entrypoints.ts`)
starts OpenClaw with `OPENCLAW_CONFIG_READONLY=1` whenever that file's directory
is not writable, so OpenClaw skips its last-known-good backup. It never mounts
the mutable Configuration Driver ConfigMap; each changed admitted generation
selects a new immutable snapshot and rolls the stable Agent gateway.

[`KubernetesComputeDriver.reconcile`](../../../apps/controller/src/drivers/compute/kubernetes/index.ts)
rechecks the rendered size at `gateway_config_map` only when creating a missing snapshot.

During embedded repair or activation, Compute can update the gateway Deployment
template. It can remove the predecessor revision's gateway ConfigMap only after
the predecessor's dedicated Harness Deployment, Agent Pods, and Gateway Pods are
absent. Cleanup can precede successor readiness. Dedicated activation skips this
early cleanup. Stop and retirement await that revision's Gateway Pod termination.
The saved Agent revision retains its configuration.

Production workers also reconcile
embedded OpenClaw and dedicated Codex Agent revisions, connecting each
Agent-owned gateway only to its own active workload.

## Guarded first admission

`apps/controller/src/http/agents.ts:createAgentHandlers` handles `deployAgentFirst` and
`recoverAgentFirstDeployment`. The POST accepts an intent; the GET carries the same
key, reviewed Configuration ID, and generation in path parameters. Both use the
authenticated caller. The [deployment reference](../../reference/agents/deployment.md#guarded-first-deployment)
owns the contract; the [Agent revisions guide](../../guides/topics/agent-revisions.md#guarded-first-deployment-and-receipt-recovery)
owns operator commands.

```mermaid
graph TD
  A["Capture original request<br/>and authorize receipt access"] --> B{"Receipt exists?"}
  B -->|yes| R["Return original receipt<br/>without new work"]
  B -->|no, recovery GET| N["Return null<br/>outcome remains uncertain"]
  B -->|no, deployment POST| C{"Active and stopped Agent,<br/>no history, reviewed Configuration?"}
  C -->|no| X["Refuse fresh admission"]
  C -->|yes| D["Prepare channels<br/>outside transaction"]
  D --> E["Lock Agent, reauthorize,<br/>look up receipt again"]
  E -->|match| R
  E -->|miss| F{"Preparation and current<br/>admission checks pass?"}
  F -->|no| X
  F -->|yes| G["Commit revision 1,<br/>receipt digest, and work"]
```

`packages/occ/src/agent-deployment-requests.ts:deployAgentFirst` and
`recoverAgentFirstDeployment` capture the Namespace, Agent, key, Configuration ID, and
generation on entry. They use those values for the digest and each permission check.
The first admission read checks exact receipt authority through
`deployment-authorization.ts:authorizeFirstDeploymentReceipt`, then reads
the receipt, matching draft metadata, and history in one snapshot. PostgreSQL uses
REPEATABLE READ. On a receipt miss, an Agent without `active` lifecycle status
returns `409 AGENT_DELETING` before channel preparation. A changed Agent binding
refuses fresh admission without reading or
authorizing a different Configuration. A stale tuple, existing history, or read error
ends the request from that snapshot. Only preparation after a valid fresh tuple can
fall back to locked recovery.

`prepareDeploymentChannels` validates the reviewed Configuration outside the
admission transaction. As in ordinary deployment, OCC checks Agent `deploy`,
Configuration `read` and exact Source `operate`. It asks the selected TokenService
to resolve the ready static Source in that Namespace. OCC checks access again
before the Channel Driver sends the value to the provider. Revocation blocks
the next step. Concurrent submissions can repeat preparation.

The private `admitAgentDeployment` reuses ordinary admission's Namespace and Agent
locks. Under the Agent lock it rechecks current exact receipt permissions and performs
one receipt lookup, before fresh-only dependencies or a saved preparation error can
refuse the request. A match returns the minimal receipt without decoding the revision
or calling Secrets, providers, models, or work. A contender may already have performed
preparation before this lookup; observing a match adds no fresh work. A different actor
cannot match. A match remains recoverable after Agent deletion starts.

On a locked miss, admission checks `active` lifecycle status before propagating a
saved preparation error; deletion returns `409 AGENT_DELETING`. It then checks stopped desired state, empty history, binding,
generation, and equality with the validated Configuration. It rechecks Source access and
other admission permissions. `deployment-channels.ts:assertPreparedDeploymentDrivers` checks the
actual selected Configuration and Channel instances after locking and immediately
before revision insertion: database locks do not freeze process-local selections.
Any drift refuses admission and queues no work.

`packages/occ/src/state/postgres-state.ts` stores a SHA-256 digest of the versioned operation,
Installation, actor, Namespace, Agent, key, and expected Configuration tuple in
`agent_revisions.first_deployment_digest`. The digest commits with revision 1 and
its reconcile work. It is separate from the admitted snapshot and is never projected
to workers or normal revision responses. The GET reads the original minimal receipt
without consulting the Agent's current Configuration binding or admitting work.
Absence is an observation, not a cancellation or proof of failure. Conflict
responses direct the operator to recover the original receipt after uncertainty,
then inspect current binding, Configuration, or deployment state. Existing history
requires a deliberate later deployment through ordinary `deploy`, not a blind retry.

`internal/occcli/cli.go:application.firstDeploymentRecoveryNotice` preserves the
original POST error and prints a read-only recovery command for an uncertain
transport result, invalid receipt, HTTP `408`, or `5xx`. For those HTTP errors,
`internal/occclient/client.go:Client.postCreation` keeps the status and any
`Retry-After` delay even if it cannot read the body. It wraps the read error
without recommending another deployment. A typed network dial failure
omits the recovery hint. `internal/occclient/client.go:validateFirstDeploymentReceipt`
validates the receipt's
six fields and matches its Namespace, Agent, Configuration, and generation to the
request for POST and non-null recovery GET replies. A null GET remains a receipt
miss. The command retains the original request and connection options; the
service-key file must still identify the original caller. The helper sends no
request.

## Related

- [Return to the parent flow](../configuration-driver.md).
