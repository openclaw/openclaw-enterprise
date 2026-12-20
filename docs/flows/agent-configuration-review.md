---
created: 2026-12-20
updated: 2026-12-20
last_updated_session: authoring-run/b771bed5-6130-45c4-9d13-a5622411f9b5
---

# How OCC reviews an Agent configuration

## Overview

An API caller can inspect the settings that OpenClaw Control Plane (OCC)
derives from a saved draft or read the settings saved for a deployment.
Reviewing a draft creates no revision. This flow ends when OCC returns the
review, refuses deployment or queues work for the [worker](controller-worker.md).

## Entry Points

- `apps/controller/src/http/agents.ts:createAgentHandlers` dispatches
  `GET` with `view=configuration` on one Agent or Agent revision. Each
  requires `read` on the requested resource.
- `packages/occ/src/agent-deployment-requests.ts:deployAgentWithAuthorization`
  accepts an optional `expectedReviewId` from the ordinary deployment POST.
  The caller needs [deployment permissions](../reference/agents/deployment.md#versions-and-deployment)
  and Agent `read` to use this check.

## Flow

```mermaid
graph TD
  Read["<b>GET</b><br/>Authorize the requested<br/>configuration view"] -->|Agent| Draft["<b>OCC</b><br/>Resolve saved inputs"]
  Read -->|Agent revision| History["<b>OCC</b><br/>Read saved snapshots"]
  History -->|Present| Saved["Return historical review"]
  History -->|Absent| Missing["No saved review"]
  Draft --> Gate{"Resolved and caller<br/>can read Configuration?"}
  Gate -->|No| Partial["Return permitted fields<br/>without a review ID"]
  Gate -->|Yes| Review["Return both views<br/>and a review ID"]
  Review -->|Caller sends expectedReviewId| Deploy["<b>POST</b><br/>Recheck permissions<br/>and resolve again"]
  Deploy --> Match{"Same result?"}
  Match -->|No| Stale["Reject stale review"]
  Match -->|Yes| Admit["Complete deployment checks"]
  Admit -->|Accepted| Store["Save inputs and result<br/>and queue work"]
  classDef state fill:#EDF2F7,stroke:#879AB0,color:#25364A
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  class Read,History,Saved,Review,Store state
  class Gate,Match,Partial,Missing,Stale gate
  class Draft,Deploy,Admit operation
```

## Execution Trace

### 1. Read the draft without preparing a workload

`packages/occ/src/controller.ts:reviewAgentConfiguration` checks the exact
Agent in a read snapshot. In
`packages/occ/src/agent-deployment-admission.ts:reviewAgentConfiguration`,
OCC reads the referenced Configuration and the Agent's network additions.
It checks Configuration `read` separately to decide which fields to return.
The draft uses the default deployment options, not the previous revision's
development choice or Harness overrides.

OCC uses the same settings selection and policy calculation as deployment.
An imported Namespace Plugin still requires Namespace `read`. OCC checks
the rendered policy on a temporary candidate so that a Driver can report
limits such as OpenShell's policy size. OCC does not save that candidate.
`packages/occ/src/agent-credential-access.ts:reviewCredentialSources` reads
Source metadata and applicable Connection Templates without retrieving
credentials or granting access. OCC does not start repository sessions,
discover hosted accounts or prepare Platform Drivers to answer a GET.
When these steps are necessary or policy resolution fails, OCC can return
`status: unavailable` with the saved selections and no review ID.

### 2. Return the permitted fields

`packages/occ/src/agent-configuration.ts:draftConfigurationReview` separates
the saved inputs from the native document and policy OCC derives. Each
staged binding names its Source, environment and allowed injection requests.
For staged delivery, OCC returns the deployment network policy. Otherwise
it reports Sandbox additions and deployment grants. This is not a list of
all Driver defaults or a check of live enforcement.

Without Configuration `read`, the caller can inspect these policies but not
the draft documents, Gateway bindings, resolved Harness settings or review
ID. For a full result, `configurationReviewId` includes the Namespace and
Agent IDs, both views and the underlying Sandbox, Source, authentication,
Plugin and Proxy selections. A changed Template can change the ID even
when the Configuration generation stays the same.

### 3. Check the review at deployment

`packages/occ/src/agent-deployment-admission.ts:admitPreparedDeployment`
checks current authority and builds a candidate from current inputs.
If the caller sent `expectedReviewId`, OCC rechecks Agent and Configuration
`read` and compares the candidate's review ID. A mismatch stops admission
before runtime credential provisioning, revision creation or queued work.
Channel preparation can already have run. Matching the ID does not skip
the remaining Driver checks.

On acceptance, `packages/occ/src/state/postgres-revisions.ts:createRevision`
saves the authored inputs and Source names alongside the effective settings.
OCC sets the desired state to `running` and queues reconciliation in the
same transaction. This also applies to deployments without a review ID.

### 4. Read a saved revision

`packages/occ/src/agent-queries.ts:getRevision` checks the caller's permission
on the requested revision and verifies its Namespace and Agent.
`findRevisionReview` reads the review fields separately. Compute uses
the execution snapshot alone, so draft inputs cannot change its runtime
compatibility checks or travel to the workload.
`packages/occ/src/agent-configuration.ts:revisionConfigurationReview` uses
the stored inputs, names and effective settings. It returns a conflict if
the revision has no saved review. It does not substitute today's Configuration,
Source names or policies.

## Debugging and Verification

With the [PostgreSQL test database](../testing/postgresql.md), run:

```sh
node --test tests/integration/postgres-agent-sandbox-policy-draft.test.ts
```

Check that changing a Template invalidates the old review, that a matching
request queues work and that later edits leave the revision unchanged.
The test controls Kubernetes and Workspace calls. It does not start an
OpenShell Sandbox or confirm which requests receive credentials.

## Related docs

- [Review a draft through the HTTP API](../guides/topics/agent-revisions.md#review-before-deployment-with-the-http-api)
- [Configuration persistence and revision snapshots](configuration-driver/persistence-and-revisions.md)
- [Sandbox policy and live application](agent-sandbox-policy.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-20 02:54: Trace draft review, deployment checks and historical reads in the accompanying change (authoring-run/b771bed5-6130-45c4-9d13-a5622411f9b5 - 0b3d4a448532158b2963612c60493d3688150930)
