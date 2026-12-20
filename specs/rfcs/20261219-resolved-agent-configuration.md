---
status: Proposed
implementation_status: Partially implemented
author: stevenlee-oai
---

# Add resolved configuration to Agent drafts and revisions

## Summary

An administrator who attaches a Credential Source should be able to see
which requests the Agent could make and which could receive the credential
**before deploying the change**.

We propose three changes to how OpenClaw Control Plane (OCC) handles Agent configuration:

- **Consolidate editable settings in one draft per Agent.** Administrators
  edit `Agent.configuration`, including the model, Harness, channels, Plugins,
  credential bindings and additional network access.
- **Resolve the draft on save.** OCC derives the settings and policies for
  the selected Drivers. Administrators can review and test the read-only
  `Agent.resolvedConfiguration` and see which rules the Drivers cannot enforce.
- **Preserve both configurations on deployment.** Each new `AgentRevision`
  records what the administrator configured and what OCC approved for the
  Drivers to apply. This includes network edits that do not require a restart.

This RFC defines the data model. Driver roles and the mechanics of live
updates are out of scope.

## Motivation

Today, saved settings span [Configuration and Agent](../../packages/contracts/src/index.ts)
and [SandboxPolicy](../../packages/contracts/src/sandbox-policy.ts).
OCC already [previews network additions](../../docs/reference/sandbox-policies.md#discovery-and-preview)
and [assembles a candidate revision](../../packages/occ/src/agent-deployment-admission.ts)
during deployment. The [revision](../../docs/reference/agents/deployment.md#versions-and-deployment)
already captures the effective native document and other deployment settings.

The missing piece is a common way to inspect the result for the whole Agent
before deployment. An administrator can select a Source without typing a
single network rule. Comparing draft edits alone would show the new Source,
but not the access OCC derives from it. Resolving the draft lets the policy
tester compare the same request across the draft and any saved revision.

## Proposal

The Agent owns one editable `AgentConfiguration`. OCC transforms it into
a read-only `ResolvedAgentConfiguration` for review, testing and deployment.
Both are data types, not separate resources. Each `AgentRevision` preserves
an immutable copy of both values for that deployment.

```yaml
Agent:
  configuration: AgentConfiguration
  resolvedConfiguration: ResolvedAgentConfiguration
  activeRevisionId: rev-7

AgentRevision:
  id: rev-7
  revision: 7
  configuration: AgentConfiguration
  resolvedConfiguration: ResolvedAgentConfiguration
  approvals: ...
  deploymentMetadata: ...
```

### Edit and save

Identity, desired runtime state, status and `activeRevisionId` stay on
`Agent`. Two Agents can start from the same [Configuration](../../docs/reference/configuration.md#agent-references-and-immutable-versions).
Editing one draft must not change the other. An `AgentCredentialBinding`
selects a Source by ID, either directly on the draft or in a credential
slot on an `AgentPluginBinding`.

On save, OCC resolves Plugin and Harness settings and derives two policies:

- **Credential injection.** For each active binding, OCC checks the
  binding restrictions and any applicable Connection Template and consent.
  The `ResolvedAgentCredentialBinding` includes the Source ID, delivery
  instructions and a `CredentialInjectionPolicy` for that binding.
- **Network access.** OCC derives the routes each binding needs, then
  combines them with Installation defaults, Agent additions and other
  approved grants in one `NetworkAccessPolicy`. OCC preserves each grant's
  origin. An [idle Plugin connection](20261214-active-plugin-revisions.md)
  can remain in the authored settings without granting access.

Attaching or removing a binding preserves independently authorized access.
A network grant never expands credential injection. This changes today's
[protected-port behavior](../../docs/reference/sandbox-policies.md#managed-requests):
OCC must not narrow an independent grant to compensate for a proxy limitation.

### Review and test

OCC checks the complete policies against the selected Drivers. It keeps
the requested rules separate from the narrowest enforceable plan that
satisfies them. If OCC cannot verify a permissible plan, the draft remains
editable with an explanation. Saving neither creates a revision nor changes
the running Agent.

Compare each binding's plan with its **request** before combining grants.
This reveals broader rules even when another grant already allows that
access. Compare the combined plan with the **active revision** to see what
deployment would change. The tester simulates requests without sending
them or retrieving credentials.

### Deploy

OCC rechecks authorization, consent, input versions and Driver support.
Approval covers the reviewed settings and permissions, not future edits.
If the reviewed result changes, return it for review without creating a
revision or queuing work. Store both configurations, Driver identities,
input versions and approvals together. Preserve Source IDs and the names
shown at review, never credential values.

Drivers apply the approved settings from the revision, not the latest draft.
Retries recheck authorization and use that same revision. Pod recovery and
routine token renewal do not create revisions.

Today, [live network updates](../../docs/reference/sandbox-policies.md#desired-and-applied-versions)
can leave the saved revision out of sync with the running policy.
We propose **a new revision for every deployed configuration change**,
even when a Driver applies it without restarting the workload.

A revision records approval. It neither transfers workload ownership nor
confirms enforcement. OCC must verify ownership on each live update and
show **Current: Unknown** until the Driver confirms the running policy.
A follow-up design will specify how OCC tracks ownership, when it advances
`activeRevisionId` and how it recovers from interrupted updates.

## Example: review an Inventory change

Revision 7 permits only GET on the Inventory endpoint. The administrator
attaches the **Inventory API** Source. Its Template permits the key only
on POST. OCC derives the POST route without asking the administrator to
enter it again.

All rules below apply to the same Inventory host and port, omitted for
clarity. Method and path on an Agent addition illustrate the proposal,
not today's [network rule syntax](../../docs/reference/sandbox-policies.md#network-rules).

```yaml
Agent:
  configuration:
    networkAdditions:
      - { method: GET, path: /v1/items }
    credentialBindings:
      - sourceId: inventory
  resolvedConfiguration:
    networkAccessPolicy:
      - { method: GET, path: /v1/items, from: networkAdditions }
      - { method: POST, path: /v1/items, from: inventory }
    credentialBindings:
      - sourceId: inventory
        injectionPolicy: { method: POST, path: /v1/items }
    assessment: { status: supported }
```

- **Supported.** Revision 7 blocks POST. For the draft, the tester shows
  **Network: Allowed · Credential: Inventory API** when the binding, header
  and placeholder match. Both versions allow GET without the key.
- **Requires approval.** If network rules can match the path but not the
  method, allowing POST would also allow DELETE and every other method.
  Only POST could receive the key. If the Installation permits this
  expansion, OCC shows the extra access and requires explicit approval
  from an administrator authorized to edit the network policy.
- **Unsupported.** If the proxy cannot restrict injection to POST, the
  Template forbids the broader use. OCC blocks deployment rather than
  exposing the key on GET or removing GET access.

## Interface changes

### APIs

Change the [Agent API](../../packages/contracts/src/api/routes.ts):

- `PATCH` accepts authored changes and rejects writes to derived fields.
  Agent and revision `GET` return the authorized view of both fields.
- `POST …/deploy` must identify the reviewed result, not just a Configuration
  generation. Live application must use the same revision checks.
- A policy test selects a draft or revision and a request. It explains
  the network and injection decisions separately and names the matching
  rules and Credential Source, if any.

### IAM

**Visibility follows the Agent.** Agent readers can inspect and test the
draft, including its referenced resources and how the Agent uses them.
Unlike [today's preview](../../docs/reference/sandbox-policies.md#discovery-and-preview),
this includes Source names, routes and injection rules without separate
Source `read` permission. The same applies to readers of a specific
revision. Comparisons require read access to both versions.

**Use requires permission on the resource.** Agent access grants neither
the credential value nor permission to use the Source. OCC still checks
the editor's `operate` permission on each affected Source before saving
[bindings](../../docs/reference/credential-sources.md#bind-a-source-to-an-agent).

Keep existing [Configuration](../../docs/reference/drivers/configuration.md#iam)
and [deployment](../../docs/reference/agents/deployment.md#versions-and-deployment) permissions.
Agent `deploy` alone cannot approve extra access.
[Network edits](../../docs/reference/sandbox-policies.md#authority-and-admission)
require enabled editing, Agent `manage_policy` and SandboxPolicy `update`.

### Database entities

Keep one draft per Agent. Record both configurations in
[agent revisions](../../docs/reference/cheatsheets/database-entities.md#agent_revisions)
at admission. The resolved draft has no independent edit history.

### Driver contracts

Move the [effective native document](../../docs/reference/configuration.md#agent-references-and-immutable-versions)
from `AgentRevision.configuration` into `resolvedConfiguration`. Revision
consumers use the resolved settings. Reuse [deployment policy](../../packages/contracts/src/deployment-policy.ts)
for network and credential checks. Whether to retire the Configuration
Driver remains open.

## Simplifications

A draft `AgentRevision` would need to represent incomplete or unsupported
settings wherever Drivers expect an approved snapshot. Keeping the draft
on the Agent avoids that extra revision state. Reusing the resolved type
also avoids a second policy calculation just for the Console.

## Acceptance Criteria

Use the Console and API with PostgreSQL, the worker, real Drivers and a
controlled Inventory service. Give the administrator the permissions above.

- **AC-1 — Review.** Save the Inventory change without changing revision 7.
  As a reader of both versions without Source permissions, compare POST
  results, reasons and grant origins. Verify the draft names Inventory API
  but exposes no key and the reader cannot reuse the Source. Deny access
  to one version and verify OCC withholds its results and the comparison.
- **AC-2 — Admission.** Exercise each capability outcome. Check revision
  history and queued work: a missing approval, unsupported plan or change
  to the reviewed policies must prevent deployment.
- **AC-3 — Deployment.** Deploy the supported draft as revision 8. Confirm
  at the service that only the matching POST receives the credential.
  Remove the binding from the draft. A reader of revision 8 without
  Source permissions must still see Inventory API in its POST results.
  Verify that retrying revision 8 uses its snapshot.
- **AC-4 — Live updates (follow-up).** Deploy two successive network edits
  in place. Confirm a new revision and the expected access at the service
  each time, with the same running process. Interrupt confirmation of a
  third edit. Verify that OCC reports unknown status and checks workload
  ownership before recovery.

## Delivery and verification

Start by showing whether the Drivers can enforce the requested policies
exactly. If not, save the draft and explain what blocks deployment. Add
alternatives only when OCC can identify and validate the extra permissions.
The [implementation plan](../plans/20261219-resolved-agent-configuration.md)
tracks the first API and storage changes. These do not establish the full
outcomes in AC-1 through AC-4.
