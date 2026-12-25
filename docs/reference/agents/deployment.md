# Agent identity and deployment

Select an [Agent](../agents.md) execution mode. Creating or editing an Agent does not start a workload.

## Agent service principal and workload credentials

OCC assigns each Agent a distinct, immutable service principal for all its revisions.
The Agent does not inherit its creator's session or permissions. Administrators
can read `servicePrincipalId` and grant exact access, including administrative
actions. Namespace scope and Restrictions apply. Clients cannot replace the
principal or assume a sibling's identity.

[Kubernetes Compute](../drivers/kubernetes-compute.md) separates the Gateway
and Dedicated Codex ServiceAccounts. Only Codex receives the short-lived,
audience-scoped workload identity token required in production. Embedded
OpenClaw shares the Gateway identity and model key. OCC token verification,
identity exchange and ServicePrincipal authentication through the API remain
deferred.

To use a PAT issued for a same-Namespace [ServiceAccount](../service-accounts.md#version-snapshots-and-credential-delivery),
bind its Credential Source through `harnessAuth`. Model authentication is
separate from the Agent's ServicePrincipal and Kubernetes ServiceAccount.

## Execution mode

Each Agent explicitly records how its selected Harness runs:

- `embedded` (default) runs the built-in OpenClaw Harness inside the Gateway.
- `dedicated` runs it separately. Codex uses authenticated app-server transport.
  Dedicated native OpenClaw enrolls a worker with the Gateway.

The Agent's native Configuration selects a Harness through model/provider
`agentRuntime.id` policy. The [Harness execution reference](../harness-execution.md)
owns supported runtime selections, model catalogs, transport, and credential
boundaries. OCC rejects conflicting, unknown, missing, or mode-incompatible
selections before admitting a version: deploy returns `400 INVALID_REQUEST`
with a reason that names the setting to change. A selected Sandbox Driver
requires `dedicated` execution. Check the supported Harnesses for that Driver.

A [Platform Driver selection](../drivers/platform.md) can change without `configurationId`. Omit execution mode, authentication or Backend
to keep them. Set `harnessAuth` or `backendId` to null to clear it.
OCC checks the caller's grant on the existing model binding, so you can replace
it when its owner is unavailable. Selecting or deploying it requires that owner.
OCC also checks Configuration bindings. See
[Harness placement](../../flows/harness-execution-topology.md).

## Development mode

Use development mode for Embedded or unsandboxed execution, even without
credentials. Also opt in if the Agent, Harness or tools can obtain a usable
application or service credential, even through a helper. Copies can work
outside approved routes after Stop. Use disposable credentials. Revoke them at
the provider.

Check every row. **One Yes requires opt-in.** A readable Git token counts
even with a protected model.

| Deployment                                                                             | Opt-in required? | Why                                                                                                           |
| -------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------- |
| Embedded                                                                               | Yes              | Tools can read configured Gateway webhook tokens.                                                             |
| Dedicated without an execution Sandbox                                                 | Yes              | Agent code lacks isolation.                                                                                   |
| Harness receives the actual model key or token                                         | Yes              | The [default Strands receiver](../drivers/strands-box.md#default-container-receiver) lets Codex copy the key. |
| Readable Repository broker session                                                     | Yes              | Tools can reuse it.                                                                                           |
| Sandboxed OpenShell with Credential Proxy                                              | No               | Tools see only a placeholder.                                                                                 |
| [Stock Strands](../drivers/strands-box.md#stock-launcher-preview) Proxy or interceptor | No               | OCC assumes Box isolates the credential from Agent code.                                                      |
| Isolated Gateway or Envoy                                                              | No               | The Agent cannot retrieve that credential.                                                                    |

OCC checks supported placements at admission. Verify isolation separately.
Sharing a Pod alone cannot establish access.

Select **Development mode**, pass `--development`, or send `development: true`
when deploying or provisioning. Permissions, routes and credential types still
apply. Direct delivery accepts only static Credential Sources. Proxy failure
never enables direct delivery.

Each deployment defaults to off, including Start after Stop. The Worker checks
the revision's saved choice before startup and recovery.

<a id="revisions-and-deployment" class="anchor-alias"></a>

## Versions and deployment

[Agent revisions](../../guides/topics/agent-revisions.md) preserve configuration
and execution settings in immutable, ordered history. `activeRevisionId` identifies
the selected version; saving a revision does not select it or prove readiness.

The revision fixes the Configuration ID, kind, generation and document,
[Gateway mode](../agent-native-admin.md#gateway-managed-mode), Harness and
Compute identities, Backend and authentication selection. Public revisions
omit private locators, Backend and workspace metadata. Store only unresolved
[SecretRefs](../configuration/secrets.md#secret-boundaries) in Configuration.

OCC saves the rendered [Agent system prompt](../settings.md#agent-system-prompt)
addition privately with each new Agent revision. Worker retries and Gateway
restarts reuse that text. Redeploying, including resuming a stopped Agent,
uses the current template and grants. Start a new chat to avoid earlier
instructions.

A selected SandboxDriver's `configureAgent` hook can transform a copy before OCC
checks and saves it. The revision records that effective document and the unchanged
source generation. The reusable Configuration remains unchanged. HTTP revisions omit
the SandboxDriver selection and Agent service principal.
See [SandboxDriver](../drivers/sandbox.md).

Deployment saves the Agent `name` as the sole roster entry's `identity.name`,
under `agents.entries.main` if no roster exists. The native admin UI shows up to
50 characters. OCC preserves configured names and does not name larger rosters.

The `POST /namespaces/:namespaceId/agents/:agentId/deploy` requires a
`ready` Namespace, exact-Agent `deploy`, exact
Configuration `read`, and, for managed credentials, the selected
[harness source permissions](../agents.md#harness-authentication). If the selected
Compute Driver requires generated transport credentials and they are missing
before any Agent revision, deployment also requires exact-Agent `read` and
`operate` to create them. Missing credentials after any revision
block deployment and require operator investigation. A `202` confirms a saved
version and queued work, not readiness. Configuration or account credential-reference
edits affect future deployments. Snapshots record Source IDs. Startup delivery uses the authorized value for that revision.

The PostgreSQL worker prepares the Agent gateway and the
workload for that version, sets `activeRevisionId`, activates its route, and retires its
predecessor; see [activation order](#the-selected-version-after-a-failed-deployment).
Each Agent keeps its own Gateway across versions. Kubernetes Compute supports
managed authentication. SSH Compute supports Embedded OpenClaw with
[operator-managed runtime credentials](../drivers/ssh-compute.md#credentials-and-supported-boundaries).
Drivers reject unsupported bindings and topologies before deployment.
Docker rejects all authentication bindings.

Kubernetes Compute runs Dedicated Codex unless a Sandbox Driver provisions it.
A policy-only Sandbox leaves execution with Compute and requires development mode.

Unless Compute requests
[exclusive replacement](../drivers/compute.md#production-revision-stages), as
Kubernetes does for dedicated Agents and Docker for all Agents, a replacement must preserve its
predecessor's Service selector until activation succeeds. Without an
eligible worker, version work remains queued.

When creation included [initial workspace files](../agents.md#initial-contents-at-creation),
the worker passes private setup state to Compute before starting execution.
Compute must support initialization in the exact Agent's durable workspace;
unsupported Drivers or storage layouts fail deployment. Native setup, file
application, and the durable completion marker must succeed before the gateway
or Harness runs. After activation, OCC clears staged contents and retains setup
identity and completion metadata. Later versions check completion without
reapplying the original text, preserving edits made in the live workspace.

Admission checks what the Installation supports before the Agent service
principal's grants: an unsupported topology, such as dedicated native OpenClaw
without [native worker support](../harness-execution.md#native-worker-support),
gets its capability error even when the Agent principal lacks a grant.
When only the Agent principal's grant is missing, the `403` names the Agent's
missing grant and asks an Installation administrator to give it. It names the
Credential Source only when you sent its ID or can read both it and
the Agent. Its audit
event records your request with reason code `AGENT_PRINCIPAL_NOT_AUTHORIZED`
and names that principal, its grant and IAM evidence.
Admission then asks Compute to check the Configuration's gateway settings. On
Kubernetes, a gateway setting it refuses answers `409 RESOURCE_CONFLICT` naming
the setting and what is accepted, never its value, before any version is created
(see [gateway authentication](../drivers/kubernetes-compute/networking-and-isolation.md#gateway-authentication)).

### Pending deployment progress

While a version is not ready, deployment `progress.lastAttempt.code` says why
when Compute knows. Kubernetes reports `REVISION_UNSCHEDULABLE` when a live
Pod is `Unschedulable`, `REVISION_IMAGE_PULL_FAILED` when a container waits on
`ErrImagePull` or `ImagePullBackOff`, `NAMESPACE_POD_QUOTA_EXCEEDED` when a
Deployment for that version reports a full Pod quota in `ReplicaFailure`,
`WORKSPACE_SETUP_RETRYING` while restarting a failed workspace setup, and
`WORKSPACE_NODE_PENDING` when only the workspace node's gateway connection is
outstanding. Activation of a dedicated version reports
`WORKSPACE_NODE_BINDING_PENDING` until the gateway applies the workspace node it
was handed, then `WORKSPACE_NODE_PENDING` until that node connects. Otherwise
the code is `REVISION_INCOMPLETE`. The version stays pending until ready, a
startup failure (such as `WORKSPACE_SETUP_REFUSED` or a Kubernetes
[crash loop](../drivers/kubernetes-compute.md#troubleshooting)) ends it, or the
convergence deadline passes. The worker rechecks an unready
version after 500 ms, growing with the deployment's age to 5 s at 200 s.

A dedicated gateway that refuses its own in-Pod CLI as unauthorized can never
apply its workspace node, so activation fails at once with
`AGENT_GATEWAY_UNAUTHORIZED`. Check that the Agent's Configuration sets
`gateway.auth.password` to `OPENCLAW_GATEWAY_PASSWORD` (**Enable gateway password
access**) and deploy again; the gateway log's `runtime.workspace_node` line names
OpenClaw's refusal `reason`. A rate-limited or pairing refusal still waits.

A workspace node setup that expired before the runtime enrolled cannot be
renewed by readiness, so activation fails at once with
`WORKSPACE_NODE_SETUP_EXPIRED` once a status read begun after the deadline
confirms no enrollment; an empty status sampled before it keeps the deployment
pending for a late receipt. The controller worker log for this code names the
expired node setup Secret's namespace and name. Stop the Agent, delete only
that Secret, keep the workspace storage, and deploy again. Preparation renews
an expired setup before a workload restart when its Gateway is available.

A dependency that fails while it converges is pending too.
`AGENT_GATEWAY_UNAVAILABLE` means the worker could not reach the new gateway
through its route yet (for example, the route answers 404 until the gateway
proxy has the new route, or 503 until it has the ready Pod), and
`KUBERNETES_API_UNAVAILABLE` means a Kubernetes API request timed out, could not
connect, or got 429 or 5xx. Both apply in preparation and
activation. `SANDBOX_ADMISSION_LIMIT_REACHED` means the OpenShell gateway holds
its limit of durable request admissions and refuses requests (see
[OpenShell troubleshooting](../drivers/openshell-sandbox.md#troubleshooting));
`SANDBOX_GATEWAY_UNAVAILABLE`, that it did not answer.
The worker retries on the same cadence without spending
`OCC_WORKER_MAX_ATTEMPTS`. A dependency still failing at the convergence
deadline fails the deployment with its own code.

`REFUSED_CANDIDATE_STOP_PENDING` means the worker refused the candidate but could
not yet stop its workload, such as Pods stuck terminating. The
message names the refusal, such as `AUTHORIZATION_DENIED`, which `error` carries
once the stop succeeds. The wait has no deadline or attempt limit, since the
refused version could still serve. Each failed stop doubles the recheck, from the
cadence above up to 5 minutes, and waits at least four times the stop's duration;
every try moves `lastAttempt.at`, and the worker log's `worker.completed` `cause`
says why the stop fails. If an
authorization or backend refusal lifts (`deploy` granted again), the deployment
continues, or past its convergence deadline stops the candidate and fails
`CONVERGENCE_DEADLINE_EXCEEDED`; other refusals stand. A deployment that a
newer version supersedes still finishes the stop, even of a lifted refusal,
then ends superseded.

`AGENT_STOP_YIELDED` (the Agent was stopped), `PREDECESSOR_STOP_YIELDED` (a
dedicated replacement waits for the previous version) and
`SUPERSEDED_STOP_YIELDED` (a newer version replaced this dedicated one) mean a
gateway is still draining. Meanwhile the worker runs other due work, then
repeats the stop without spending attempts.

### Model check failure cause

A `RUNTIME_MODEL_PROBE_FAILED` deployment error's `data.runtimeFailure` names
the runtime component, check, time and, when classified, a `cause`: a `kind` and
an optional `detail` token from this closed vocabulary. A Codex `detail` ending
`-attempt2` comes from a check retried once.

| `kind`           | Meaning                                                    | `detail`                                                                                                                                                                                            |
| ---------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROCESS_EXIT`   | The check process exited nonzero, was killed, or never ran | `exit-<status>`, `signal-<SIGNAL>`, or `error-<ERRNO>`, such as `error-ENOBUFS` (oversized output); others are dropped                                                                              |
| `PROBE_STATUS`   | The check ran and reported the model unusable              | OpenClaw `format`, `rate_limit`, `billing`, `unknown`, `no_model`, or `other`; Codex `rate_limit`, `model_not_found`, `turn-failed`, `error-event`, `tool-event`, `unexpected-event`, or `no-reply` |
| `INVALID_OUTPUT` | The check's output was not what the runtime expects        | `json` (unparseable) or `shape` (an unexpected result, such as another provider's)                                                                                                                  |
| `WRAPPER_ERROR`  | The runtime wrapper could not prepare or read the check    | none                                                                                                                                                                                                |

OpenClaw's `format` covers an unknown model or a request the provider rejected
as malformed, such as invalid provider settings. A 429 or usage limit is
`rate_limit`. Compute drops unknown causes but keeps the code, so a cause never
carries native output, provider text, or credentials. The console shows it as
**Cause**, and `occ agent deployment-status` prints it.

`RUNTIME_AUTHENTICATION_FAILED` means authentication failed during startup.
For example, a missing external access token can stop Codex startup before any
model request. A login or model check that reports HTTP 401 or 403 can produce
the same code. Check the credential and its access to the selected model.
Neither this code nor `RUNTIME_MODEL_PROBE_TIMEOUT` includes a `cause` field.

<a id="the-active-revision-after-a-failed-deployment" class="anchor-alias"></a>

### The selected version after a failed deployment

`activeRevisionId` names the version the worker last committed to run. Stop
shuts it down first, coordinated runtime upgrades require it, and runtime
inspection reads its containers. It is not a health result; each version's [deployment status](../agents.md#deployment-status)
is. Unless Compute activates before commit, the worker sets the pointer before
activation finishes.

Failure before the worker sets the pointer leaves it unchanged: unset for a
first deployment.
With [exclusive replacement](../drivers/compute.md#production-revision-stages),
the unchanged pointer names a predecessor that was already stopped, so nothing
serves until a new version activates. When the worker refuses such a candidate
or a first deployment, for example because its deploying actor lost `deploy`
or a credential source was revoked, it stops the candidate's workload and
records the refusal only after the stop succeeds (until then it waits as
[`REFUSED_CANDIDATE_STOP_PENDING`](#pending-deployment-progress)). Other refused
candidates stay until a later successful deployment, stop, deletion or
[repository cleanup](../repository-credentials.md#deletion-and-restart).
After runtime failures such as `RUNTIME_MODEL_PROBE_FAILED` or
`CONVERGENCE_DEADLINE_EXCEEDED`, existing workloads remain for diagnosis until
redeployment, stop, deletion or repository cleanup removes them. Container logs
require Pods. Repository cleanup clears a stopped revision's pointer only if
it remains selected; credential disposal may remain pending.
Kubernetes embedded replacement reports ready while the predecessor still
serves, so the worker sets the pointer first. Activation then replaces the
shared gateway, and the new gateway runs the startup model probe. If that
probe reports an authentication failure, the deployment fails with
`RUNTIME_AUTHENTICATION_FAILED` (or, for a probe that timed out after its retries,
`RUNTIME_MODEL_PROBE_TIMEOUT`). Unless cleanup stops it, the failed version stays selected;
its predecessor has already been replaced. OCC
never rolls back to an earlier version. To recover, correct the cause and
deploy a new version, or stop the Agent.

Agent revision list and read operations are scoped beneath the exact Namespace and
Agent. Each returned Agent revision requires its own authorized read; substituting a
parent does not grant access to another Agent's history. Public response shapes
are defined by the [API reference](../api.md).

## Harness settings

Revisions save `harnessOverrides` and resolved settings.
See the [provider contract](../drivers/kubernetes-compute/model-provider.md) and
[deployment and recovery workflow](../../guides/topics/agent-revisions.md#choose-a-harness-destination).

## Guarded first deployment

`POST /namespaces/:namespaceId/agents/:agentId/deploy-first` accepts `key`,
`expectedConfigurationId`, and `expectedGeneration`. Fresh admission requires
`active` status, stopped desired state, no history, the reviewed Configuration, and
ordinary deployment validation. `202` returns an admission receipt; conflicts create no revision.

Receipts also bind the caller, scope, operation, overrides and development choice.
The bodyless `GET /namespaces/:namespaceId/agents/:agentId/deploy-first/:key/:expectedConfigurationId/:expectedGeneration`
returns the receipt or `null`, with `Cache-Control: no-store`. Recovery requires
current exact Agent `deploy` and reviewed Configuration `read`. Repeat the original
overrides and development choice in the query. Omission means `false`.

A matching POST or GET adds no Secret, provider, model, or work calls. Concurrent
fresh POSTs can repeat channel credential preparation before committing.
A miss does not authorize a resend. Follow the
[recovery procedure](../../guides/topics/agent-revisions.md#guarded-first-deployment-and-receipt-recovery).

## Stop and resume

Use [**Stop Agent**](../console.md#stop-and-resume-an-agent) or the bodyless
`POST /namespaces/:namespaceId/agents/:agentId/stop` with exact Agent `operate`.
A `202` records stopped intent and queues work. The Worker reauthorizes the
caller, stops routing and execution through Compute and clears the active
revision after shutdown. Stop retains history, credentials, Gateway state
and workspace. Later deployments may
[continue interrupted work](interrupted-turns.md). Repeated stops converge safely without
affecting siblings.

Deployment is the resume operation. It saves the next version in a new Agent revision and
sets desired state to `running`; OCC never restarts an old version by mutating
it. Version preparation and maintenance recheck desired state before publication,
so work that overlaps a stop shuts down its candidate instead of resurrecting the
Agent.
