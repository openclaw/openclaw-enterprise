# Per-Agent sandbox network policies

The Namespace-scoped `SandboxPolicy` stores one Agent's network additions.
Select a Sandbox Driver with per-Agent policy support. The `networking`
facet alone does not imply support. Use this facet in the HTTP path and CLI
(`--facet networking`). Requests for `filesystem` or `process` fail without
reading or changing network additions.

## Network rules

Installation administrators set ordinary defaults under
`drivers.sandbox.configuration` on OpenShell and Strands Box. For example,
add this fragment to the Driver's other required settings.

```yaml
policy:
  networkPolicies:
    - name: documentation
      binaries: [{ path: "/**" }]
      endpoints:
        - host: docs.example.com
          ports: [443, 8443]
    - name: status
      endpoints:
        - host: status.example.com
          ports: [80]
```

Each rule grants access for every listed executable and endpoint.
`networkPolicies: []` grants no custom defaults. Omit `binaries` to grant
every process in the Agent's Sandbox access (`/**`). Only
[OpenShell](drivers/openshell-sandbox.md#configuration) accepts narrower
paths and patterns. [Box](drivers/strands-box.md#network-rules) cannot distinguish executables.

Private DNS answers require exact name approval, even after DNS changes.
A [wildcard ceiling](settings/installation-network-policy-ceiling.md)
permits only public addresses, even for exact additions. One `*` per label
matches zero or more characters within that label. A canonical IPv4 literal
permits only that address. Exact names cannot bypass restrictions on cloud
metadata, loopback, link-local addresses or
[protected cluster ranges](drivers/kubernetes-compute/configuration.md#network).
Check the [stock Box limitation for private HTTPS on port 443](drivers/strands-box.md#known-limitation-for-private-https-on-port-443).

OpenShell and both Box launchers accept Agent additions. Each uses one
`binary`, which OCC defaults to `/**` before preview, ceiling checks and
save. Ceilings, generated grants and revision snapshots require explicit
selectors. Empty binary lists, null selectors and network `subject` fields
are invalid.

## Discovery and preview

The selected Sandbox implementation contributes the shared definition for
`(agent, sandbox-network-policy)`, whose value is `{ additions }`. Agent discovery
returns its schema and contextual read, validate, save, and apply URLs. Policy GET
includes the same `configuration` descriptor when supported. Discovery requires
exact-Agent read and filters out contributions whose owner read is denied.
Unavailable actions remain hints; every invocation rechecks current authority.

`POST /namespaces/{namespaceId}/agents/{agentId}/sandbox-policy/{facet}/validate`
accepts `{ expectedVersion, additions }`. It uses the same `manage_policy` and
policy `update` checks, editing flag, version, pending-work checks, schema,
semantics, ceiling, and provider admission as save, without policy or job writes.
Invalid additions return HTTP 200 with `data.success: false` and `error.details`;
a malformed envelope returns HTTP 400. Authorization and concurrency refusals
keep their resource errors. Details include JSON Pointers, codes and safe messages.
Preview and save use the draft's Configuration and Sources for the next
deployment. The running revision keeps its frozen bindings. Success returns
normalized `additions` and [port restrictions](#managed-requests). Seeing
methods and paths requires `read` on the Agent, Configuration and each draft
Source. Otherwise `requests: []` hides the details.
Preview grants no save or apply authority.
Ceiling refusals identify the Installation delegation limit and retain
`OUTSIDE_CEILING` details at the rejected addition. CLI errors include these field details.

## Authority and admission

Editing defaults to disabled. Enabling or disabling
`Agent.sandboxPolicyEditing` requires both Installation and exact-Agent
`administer`. Changing additions or requesting live application requires exact-Agent
`manage_policy` and exact-SandboxPolicy `update`. Live application also requires
SandboxPolicy `read`: it admits and returns the saved additions. When saved
additions exist, Agent deploy and an Agent update that leaves repository bindings
also require SandboxPolicy `read` before any refusal that names them. Reads require
`read` on both resources. Ordinary Agent `update` does not authorize these operations.
`TEMPORARY_API_WILL_BREAK_IN_FUTURE_setAgentSandboxPolicyEditing` is a temporary
controller/HTTP operation; callers must expect replacement when Guardrails owns
these restrictions.
Disabling editing preserves additions and admitted work.
Revocation requires an explicit policy change or Agent shutdown.
If the Driver lacks per-Agent network policy support, enabling editing returns
HTTP 409 even if the Agent has a saved repository list. You can still disable
editing. When the Installation selects no Sandbox Driver,
validate, save and apply return the same 409 right after authorization. Policy GET
then returns `capability: null` and the cause in `unavailableReason`.

Policy GET reports `capability.distinguishesExecutable`. If false, only
`/**` is available. Live application requires `capability.live` and a valid
revision without staged credentials. With `credentialDeployment`, GET reports
`protectedExecution: true`. Nonempty edits fail for an unreadable active
revision or unsupported draft bindings. Authorized editors can still clear additions.

If the controller cannot read the active revision of an Agent with saved
repository grants, GET returns the saved policy with `protectedExecution`,
`capability` and `defaults` set to `null`. See `unavailableReason`.
Use a compatible controller and Worker to inspect or stop the workload and confirm retirement.

## Installation ceiling

The root setting `sandboxNetworkPolicyDefaults` selects optional Driver rules,
such as [public Git reads](repository-credentials/public-git-reads.md).

The [Installation ceiling](settings/installation-network-policy-ceiling.md)
limits additions and pending applications. Startup seeds it once.
Administrators use Settings or the API to change it. The ceiling grants
no access and cannot revoke running access.

The ceiling must cover each addition's executable, host and ports.
A curl-only rule cannot authorize `/**`. Ceilings and additions each allow
16,384 grants with up to 16 ranges per grant. OpenShell limits each grant to 1,024 distinct ports.
Preview, update and apply accept 32 MiB including JSON escaping and whitespace,
subject to an explicit `maxBodyBytes` override. Required grants are checked before
reading these bodies.

Helm stores complete trusted startup for API, worker and preflight in one Secret.
All decoded fields must fit the [1 MiB limit](https://kubernetes.io/docs/concepts/configuration/secret/#size-limit).
Measure compact UTF-8 bytes; variable grant sizes prevent a fixed entry count.
The 16,384-rule fixture's ceiling alone is 1,780,053 bytes and cannot fit.
File startup proves schema capacity, not full-size Helm deployability.

Only the Installation can set defaults. Workspace access and Compute isolation
remain independent. Users cannot supply provider YAML or share, move or
create standalone policies. The policy ID uses `sbp_` and the Agent's UUID.
Deleting the Agent removes its policy and exact policy AccessBindings and
Restrictions.

### Managed requests

Check the [Credential Proxy limits](drivers/credential-proxy.md#limits)
before approving a route. OpenShell can inject credentials on matching
plaintext requests. Box may forward an opaque placeholder on an allowed
request outside its binding.

A preset or Connection Template approves model or direct API requests.
The deployer and Agent need [Source access](credential-sources.md#bind-a-source-to-an-agent).
Neither an ordinary grant nor a ceiling entry is required. A network grant
alone never authorizes [credential injection](drivers/credential-proxy.md#properties).

OCC removes the protected port from every exact addition for that host when
it compiles the revision, regardless of executable or edit order. For example,
an addition for `api.openai.com` on 443 and 8443 plus a Responses-only binding
requires limiting 443 to `POST /v1/responses`. Port 8443 and the saved
addition stay unchanged. Only a successful preview lists the
[restrictions](#discovery-and-preview).
Withdrawal cannot restore unrestricted access on the running revision.

Remove covering wildcard rules or ambiguous overlaps before deployment.
Check [public Git conflicts](repository-credentials/public-git-reads.md#conflicts-with-agent-access).
OpenShell rejects credential rules for IP literals and conflicting `HEAD`
grants. Do not target its Workspace enrollment host with a Template. OCC
adds the enrollment rule separately.

## Desired and applied versions

Saving requires `expectedVersion`, advances the desired version and performs no
provider mutation. Deploy explicitly to freeze defaults and additions into a new
AgentRevision, with normal authorization and interruption behavior.
**Save and apply to current revision** sends reviewed additions, expected version
and running revision to the apply URL; save and enqueue are atomic. Empty additions
remove Agent grants; omission applies the saved version. After a lost response,
refresh policy and application status before proceeding.

Live application additionally requires a supporting Driver, enabled editing, the
expected desired version, and the exact running revision. OCC records a durable
application with its requester, operation ID, snapshot, and expected provider
resource version. The worker rechecks authority, ownership, lifecycle, and the
current ceiling before effects. It preserves defaults from the admitted revision.
A concurrent provider update causes a conflict instead of an overwrite.
OCC rejects a save that removes a pending application. After the worker records
`applied` or `failed`, a save that advances the policy to its next version can
clear the application record.

`pending` means enforcement is unconfirmed. `applied` requires the provider's
complete desired policy to match the admitted candidate and its active, loaded
version to match. `failed` includes an unconfirmed outcome: the provider may have
accepted a request before a connection or worker was lost. The worker commits exhausted stale work and
its failed application together. Rollback leaves both recoverable.
[Audit delivery](../flows/audit-ledger.md) follows confirmed commit. Refresh, inspect, and
retry explicitly. Failure never triggers automatic redeployment.

For `failed` applications, the Console explains `reason`. The worker rechecks
each pass; failure after sending can leave rules enforced. It does not resend.

| `reason`                               | Cause and next step                                                                                    |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `SANDBOX_POLICY_REVISION_CHANGED`      | The Namespace or Agent changed state, or the revision changed. Refresh the Agent and policy.           |
| `AUTHORIZATION_DENIED`                 | The requester lost Agent `manage_policy` or SandboxPolicy `update`. Ask an Installation administrator. |
| `SANDBOX_POLICY_CEILING_CHANGED`       | The delegation ceiling no longer covers every rule. Remove those rules and save.                       |
| `SANDBOX_POLICY_UNSUPPORTED`           | The version's Sandbox Driver cannot apply or refused the rules. Deploy instead.                        |
| `SANDBOX_POLICY_PROTECTED_EXECUTION`   | The revision cannot accept live rules. Stop the Agent and deploy the reviewed settings.                |
| `SANDBOX_POLICY_VALIDATION_FAILED`     | The Driver settings refused the rules. Review, correct and save them.                                  |
| `SANDBOX_POLICY_PLACEMENT_UNAVAILABLE` | The Compute Driver changed since the version deployed. Deploy a new version.                           |
| `SANDBOX_POLICY_PROVIDER_FAILED`       | The provider reported failure or changed version. Refresh and apply again.                             |
| `SANDBOX_POLICY_UNCONFIRMED`           | No confirmation in time; the provider may have applied part. Refresh and retry.                        |

Policy GET reports stored `defaultsRevisionId` and `deployedPolicyVersion`;
check workload status separately. If the running replacement deployed the saved
version and no application targets it, skip retrying. An earlier failure can still
show **Application unconfirmed** instead of **Deployed**.

After `SANDBOX_POLICY_REVISION_CHANGED`, retry only for a ready Namespace,
an active, running Agent and a revision needing the rules. Deploy a stopped
Agent only to start it.

Changing additions preserves the last confirmed live version. Revision snapshots
and attributable audit records preserve original admission. The Console separates
read-only revision or Driver defaults from the ceiling and additions.

OpenShell changes network rules through `UpdateConfig`, using a fixed nonzero CAS
version and request ID. It retains static filesystem/process policy and generated
transport access. Its create-time Sandbox spec remains unchanged; status reads
confirm the later policy version independently. Box applies saved changes at the next deployment.

The OCC gateway identity needs OpenShell `sandbox:read` and Workspace role `user`
for `GetSandbox` and `GetSandboxPolicyStatus`, and `config:write` and Workspace
role `admin` for `UpdateConfig`. Recommendations through `GetDraftPolicy` need
`config:read` and Workspace role `user`. OpenShell scope enforcement must be configured
on its OIDC gateway; these permissions are separate from OCE resource authority.

## Repository network policy

Repository grants govern managed access. OpenShell and managed stock Box
allow [public Git reads](repository-credentials/public-git-reads.md) by default
under a separate rule.

For [Console-managed Git](repository-credentials/access-levels.md#console-managed-access),
omit `repositoryNetworkPolicyCeiling`. Use Namespace grants. The Sandbox
network ceiling governs ordinary additions separately.

For configured Git, the Installation’s `repositoryNetworkPolicyCeiling` allows
up to 32 repositories with `read` or `write` access. Use lowercase `owner/name`
without `.git`. TokenService Git also accepts short names. An absent or empty
ceiling grants nothing. Policy reads return the Namespace’s approved subset.

### Source-backed native Git

Select the GitHub App Client and per-repository access in the Agent's
`repositoryAccess`. OCC resolves a Git Source for the approved repositories
and derives the [Git and API routes](repository-credentials/access-levels.md)
for the Agent revision. Deployment
returns `409 RESOURCE_CONFLICT` if the Agent also has a
[separately saved repository policy](#separately-saved-repository-grants),
including an empty list.

Native Git requires a supported TokenService model Source, a dedicated Harness
and a compatible [Sandbox and Credential Proxy](repository-credentials/access-levels.md#native-git-delivery).
You can add native Git to an existing Agent regardless of earlier Git access
or execution mode. Complete Stop before replacing an active managed
revision. OCC checks the new scope and current approvals at deployment.
Clear the Agent's repository selections to request withdrawal on its running
revision. [GitHub App setup](../guides/repository-credentials.md#set-github-app-access-for-an-openshell-agent)

### Separately saved repository grants

With Agent and SandboxPolicy `read`, GET returns the saved
`repositoryNetworkPolicy` if present and the `repositoryNetworkPolicyCeiling`.
The list is read-only. Agent creation and Sandbox policy PUT reject
`repositoryNetworkPolicy` as an unknown field. PUT also rejects
`resetLegacyRepositoryPolicy`. Saving network additions preserves the list.
Live application fails if the saved policy or active revision contains a list,
even an empty one.

The [upgrade](../guides/deploy/production-upgrade-credentials.md) removes
the list only for Agents with a retired `protected` revision. It leaves
other Agents, including drafts that have never run, unchanged.

When a Channel needs a bound Secret, OCC checks the saved repository policy
and the caller's Secret access before handing the value to the Channel Driver.
It rechecks deployment admission before creating the revision.

## Denials and recommendations

The console's **Policy denials** tab uses the existing bounded, exact-revision
Sandbox log path and its `read_logs`/administration rules. Typed metadata is
optional. Recognized OpenShell records are parsed by the Driver; OCC validates,
redacts, and applies the normal output and retention limits. Unknown fields stay
unknown. The denial count describes retained records, not unique requests or
lifetime denials. The console retains up to 1,000 log records and initially shows
five denials per page, newest first. Search filters the loaded window. Follow
collects new records without moving inspected rows; **Show newest** displays them. Buffer gaps, withheld records, permission denial, and missing
metadata remain visible. An empty successful read says **No denials in this window.**

The **Network policy** card precedes the denial log and distinguishes saved
policy from confirmed live application. **Allow this** prefills one exact rule;
**Allow selected** stages eligible denials selected across pages. **Select page**
selects only the visible page. Repeated executable/host/port requests and requests
covered by existing rules do not create additional rules. The complete proposed
policy preserves existing rules and passes the normal preview, save, and apply
admission. Selecting denials grants no access until the user reviews and saves.
**Manage rules** searches and pages explicit rules, five at a time, with separate
controls to edit or remove a rule. Installation defaults stay read-only.
The **Policy editing** switch sits beside **Manage rules**. With editing off,
**View rules**, suggestions, and **View network limits** remain available for
inspection; mutation controls are hidden. The ceiling has a separate read-only
dialog. **Policy details** on the page shows versions and Installation defaults.
Suggestions initially show three entries, with an explicit action to show the rest.
Their executable basenames have expandable full paths. Bulk review shows selected
record and new-rule counts, repeated requests, and already-covered requests.
The rule dialog footer offers review for unsaved changes, application for saved
changes, and **Done** when no action remains. Save feedback distinguishes saved,
pending, confirmed, and unconfirmed outcomes. **Refresh status** only reads;
**Retry application** requires an explicit refresh of the failed application and
rechecks application authority. Neither action starts a deployment.

Provider suggestions use a separate authorized and audited read. OpenShell's
`GetDraftPolicy` returns aggregated chunks, including its lifecycle and observation
count. Chunks can be observation-generated or agent-authored; origin is not
inferred. Only representable executable/host/port suggestions are shown. A
suggestion is an untrusted candidate, and its observation count is not a denial
count. Reviewing it prefills the ordinary policy editor. OCE validates and applies
its canonical policy; it does not approve native drafts directly.

Recommendation reads return at most 32 suggestions, with a 4 MiB provider message
limit. They share the replica-local read limits of two requests per second per
principal/Agent, burst ten and sixteen concurrent reads. Follow polls logs every
three seconds and suggestions every five seconds. Draft versions are not used as
complete change signals. Editing works without logs or suggestions.

See the [operator workflow](../guides/topics/agent-sandbox-policy.md),
[Driver contract](drivers/sandbox.md), [API](api.md), and
[source flow and verification](../flows/agent-sandbox-policy.md#debugging-and-verification).
The [implementation plan](../../specs/plans/0045-python-sandbox-policy-denials.md)
records the original runtime qualification.
