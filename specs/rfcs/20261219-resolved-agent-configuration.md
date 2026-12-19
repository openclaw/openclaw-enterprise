---
status: Proposed
implementation_status: Not implemented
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

**`ResolvedAgentConfiguration` is a data type, not a separate resource.**
The Agent holds the draft. Each revision keeps an immutable copy of both
fields. The types are the same; the values can differ.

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

Compare the plan with the **request** to identify any extra permissions.
Show each binding's contribution before combining grants, so reviewers can
distinguish a broader rule from access already granted elsewhere. Compare
the plan with the **active revision** to see what deployment would change.

### Deploy

OCC rechecks authorization, consent, input versions and Driver support.
Approval covers the reviewed settings and permissions, not future edits.
If the reviewed result changes, return it for review without creating a
revision or queuing work. Once approved, store both configurations, Driver
identities, input versions and approvals together. Store Source IDs, not
credential values.

Drivers apply the approved settings from the revision, not the latest draft.
Retries recheck authorization and use that same revision. Pod recovery and
routine token renewal do not create revisions.

Today, [live network updates](../../docs/reference/sandbox-policies.md#desired-and-applied-versions)
can target the active revision. Instead, create a new revision for every
deployed configuration change. An eligible network-only change can still
apply in place. A saved revision describes what should run. The tester
simulates its policies; it does not send requests. Show **Current: Unknown**
until the Drivers confirm what is active.

## Example: review an Inventory change

Revision 7 permits only GET on the Inventory endpoint. The administrator
attaches a Source whose Template permits the key only on POST. OCC derives
the POST route without asking the administrator to enter it again.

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

- **Supported.** Revision 7 blocks POST. The draft permits POST and allows
  injection when the binding, header and placeholder match. Both versions
  allow GET without the key.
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
- A policy test selects a draft or revision and a request. It returns
  separate network and injection decisions with their sources.

### IAM

Keep [deployment](../../docs/reference/agents/deployment.md#versions-and-deployment),
[Configuration](../../docs/reference/drivers/configuration.md#iam) and
[Source](../../docs/reference/credential-sources.md#bind-a-source-to-an-agent)
permissions. Agent `deploy` alone cannot approve extra access.
[Network edits](../../docs/reference/sandbox-policies.md#authority-and-admission)
require enabled editing, Agent `manage_policy` and SandboxPolicy `update`.
Apply the same read checks to details, comparisons and test results.
Do not reveal hidden Source routes.

### Database entities

Give each Agent one authoritative draft. Record both configurations in
[agent revisions](../../docs/reference/cheatsheets/database-entities.md#agent_revisions)
at admission. Whether OCC caches the draft's derived value or recomputes
it is an implementation choice. It has no independent edit history.

### Driver contracts

Move the [effective native document](../../docs/reference/configuration.md#agent-references-and-immutable-versions)
from `AgentRevision.configuration` into `resolvedConfiguration`. Revision
consumers must use the resolved settings. Reuse [deployment policy](../../packages/contracts/src/deployment-policy.ts)
for the network and credential checks. This proposal requires no new Driver
role. It does not decide whether to retire the Configuration Driver.

## Simplifications

A draft `AgentRevision` would need to represent incomplete or unsupported
settings wherever Drivers expect an approved snapshot. Keeping the draft
on the Agent avoids that extra revision state. Reusing the resolved type
also avoids a second policy calculation just for the Console.

## Acceptance Criteria

Use the Console and API with PostgreSQL, the worker, real Drivers and a
controlled Inventory service. Give the administrator the permissions above.

- **AC-1 — Review.** Save the Inventory change. Verify the tester results
  above, grant origins and unchanged revision 7. Verify a reader without
  Source access cannot discover restricted routes.
- **AC-2 — Admission.** Exercise each capability outcome. Check revision
  history and queued work: a missing approval, unsupported plan or change
  to the reviewed policies must prevent deployment.
- **AC-3 — Deployment.** Deploy the supported draft as revision 8. Confirm
  at the service that only the matching POST receives the credential.
  Edit the draft and verify that testing or retrying revision 8 still uses
  its snapshot.
- **AC-4 — Live update.** Deploy an eligible network edit. Verify a new
  revision, the same running process and the new access at the service.
  Withhold confirmation and verify that the Console reports unknown status.

## Delivery and verification

Start by showing whether the Drivers can enforce the requested policies
exactly. If not, save the draft and explain what blocks deployment. Add
alternatives only when OCC can identify and validate the extra permissions.
A separate implementation plan will cover API and storage changes, Driver
qualification and verification against AC-1 through AC-4. None of these
outcomes has been verified by this RFC.
