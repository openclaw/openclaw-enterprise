---
status: Proposed
implementation_status: Not implemented
author: kevinlin-openai
---

# Proposal: Installation-managed Agent system prompts

- **ID:** RFC-20261221-agent-system-prompts
- **Created:** 2026-12-21
- **Last updated:** 2026-12-21
- **Implementation plan** [Delivery and verification](../plans/20261221-agent-system-prompts.md)

## Summary

At deployment, OCC renders an Installation-wide Handlebars template for
each new Agent revision. By default, the Agent sees a list of its managed
repositories and permissions only if it has access. The Gateway appends the
result to the Harness's normal instructions. Administrators can change the
template through the OCC API. PostgreSQL stores the override and the exact
addition for each immutable AgentRevision.

## Motivation

An Agent asked to investigate a failed check might find one local checkout
when it has access to two repositories. It may ask the user for a project
name that OCC already knows. Local Git remotes describe the workspace. They cannot
tell the Agent which repositories it can use or whether it can push.

Today OCE seeds [editable workspace files](../../packages/contracts/src/workspace-defaults.ts)
and [selects a GitHub skill](../../apps/controller/src/drivers/compute/kubernetes/repository-native-configuration.ts)
for some operations. The Harness builds the default prompt. OCE has no common
admin template. Editing each workspace would leave stale grants after redeployment.

## Proposal

### What the Agent sees

New and upgraded Installations use this built-in Handlebars template.

```text
{{#if repository_access}}
You have access to these repositories.
{{repository_access}}
{{/if}}
```

For an Agent with two grants, the Gateway appends this text.

```text
You have access to these repositories.
- example/client — Git read-only
- example/server — Git read/write, read Actions logs, create pull requests
```

With no admitted repositories, OCC supplies the empty string. The
[`if` block](https://handlebarsjs.com/guide/builtin-helpers.html#if) then
produces no text. The default prompt stays unchanged.

### What the administrator writes

Read the current version with `GET /installation/agent-system-prompt`.
To add guidance for all Agents and a separate instruction for Agents with
repository access, send this body to `PUT` on the same path.

```json
{
  "expectedVersion": 0,
  "template": "Summarize your findings.\n{{#if repository_access}}\nYou have access to these repositories. Ask before pushing.\n{{repository_access}}\n{{/if}}"
}
```

An Agent without grants receives only “Summarize your findings.” An
administrator can also use `{{else}}` to provide alternate guidance.

### Template rules

- A custom template replaces the built-in template. Plain text and
  `{{repository_access}}` alone remain valid. Save `""` to disable the addition
  or `null` to restore the default.
- The only template input is `repository_access`. OCC supplies a nonblank
  list of permission lines without a heading, or `""` for an empty list.
  The template owns all surrounding instructions.
- On PUT, parse the entire template with Handlebars. Allow only plain text,
  `{{repository_access}}` and `{{#if repository_access}}` blocks with optional
  `{{else}}`. Validate both branches, including ones that would not run.
  Reject malformed blocks, other paths, helpers other than `if`, partials
  and subexpressions.
  Reject NUL, nonempty whitespace-only templates and input over 8 KiB in UTF-8.
- At deployment, render once as [plain text](https://handlebarsjs.com/api-reference/compilation.html)
  with the same syntax checks. Never evaluate the result as another template.
  Fail admission on a rendering error or output over 16 KiB in UTF-8.
  Omit blank output. Otherwise append two newlines and the result once.
- Preserve workspace instructions, skills, channel context and higher-priority
  runtime rules. Never put the addition in a user message or write it to
  `AGENTS.md`. Existing policy and credential checks still authorize operations.

### Which permissions appear

`{{repository_access}}` takes its name from [`occ.agents.repository_access`](../../packages/occ/src/state/postgres-schema.ts#L334),
which stores requested access. [GitHub admission](../../apps/controller/src/composition/github-repository-admission.ts#L478)
applies credential and Sandbox limits. Return each canonical `owner/repo`
and its permitted operations alongside the routes in the [admission result](../../packages/occ/src/repository-policy.ts#L142).
Include those operations in the [consistency check](../../packages/occ/src/agent-deployment-admission.ts#L2402).

OCC sorts names in byte order and renders fixed labels for Git read-only
or read/write and any permitted API operations. Distinguish creating a pull
request from requesting a merge. Label issues, Actions, checks and commit
statuses separately. GitHub can still reject a request.

Checks alone and checks with statuses
produce [the same routes](../../apps/controller/src/drivers/repo/github/access/registry.ts#L729).
Never reconstruct permissions from routes or reread a Source during chat.

Only [managed grants on dedicated Harnesses](../../packages/contracts/src/credential-deployment.ts#L132)
supply the variable. Git-only grants have no API labels. Exclude public
access, [separate broker sessions](../../docs/reference/repository-credentials.md#prepared-git-through-the-repository-sender)
and unselected Namespace options. Never insert raw settings, identifiers
for credentials or installations, URLs or tokens. Inconsistent evidence
for a selected managed grant fails admission. Only the rendered addition
and template version need storage.

### Deployment and chat

Dashed arrows show the proposed data flow. The Gateway already builds
instructions through the selected Harness.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  flowchart:
    curve: linear
    nodeSpacing: 28
    rankSpacing: 32
---
flowchart TB
  Admin["<b>Installation admin</b><br/>Save template"] -.->|PUT| Policy[("<b>PostgreSQL</b><br/>Versioned template")]
  Policy -.->|read version| OCC["<b>OCC deployment</b><br/>Resolve once"]
  Grants["<b>GitHub admission</b><br/>Effective grants"] -.->|names and operations| OCC
  OCC -.->|commit| Rev[("<b>AgentRevision</b><br/>Frozen addition")]
  Rev -.->|Compute prepares| Gateway["<b>Gateway</b><br/>Append once"]
  Gateway -->|build turn| Harness["<b>Harness</b><br/>Model instructions"]
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4
  class Admin,Policy,OCC,Rev,Gateway pending
```

1. Preserve [first-deployment receipt recovery](../../docs/reference/agents/deployment.md#guarded-first-deployment).
   Keep the template version and text out of the request digest. After
   authorization, a matching GET or repeated POST returns the original
   receipt without resolving the prompt or queuing work. A GET miss
   returns `null`.
2. Only a fresh deployment resolves the prompt. After repository admission
   and before Compute admission, read the template and version together
   once. That read determines which version applies, even if an admin saves
   another version before commit. Take no extra Installation row lock.
   Commit the rendered addition and version with the revision and queued
   work in one transaction.
3. Compute delivers the frozen addition to that revision's Gateway. A trusted
   image plugin can use OpenClaw's [`before_prompt_build` hook](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/plugins/hook-types.ts#L127-L131) and return
   `appendSystemContext`. Dedicated Codex receives developer instructions.
   The handler ignores conversation data. OpenClaw requires both conversation
   access and prompt modification for this hook. Restrict them to verified
   platform code. Never override an explicit denial or trust a plugin by name.
4. Require the complete addition on new and resumed turns, including channel
   turns. Replace the previous managed section when the revision changes.
   Reject an incompatible resume instead of retaining stale instructions.
   Block activation if delivery is unsupported or disabled. Refuse the turn
   if the runtime cannot include the full section. Verify the section at
   final prompt assembly after all hooks and [context limits](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/plugins/hook-prompt-context.ts#L40-L69). Registration
   alone cannot detect a later replacement or truncation. If the pinned
   runtime lacks this check, delivery requires upstream support.
5. A worker retry or process restart on the same revision uses its frozen
   text. [Resuming a stopped Agent](../../docs/reference/agents/deployment.md#stop-and-resume)
   and [restoring earlier settings](../../docs/guides/topics/agent-revisions.md#inspect-an-earlier-version)
   both require a new deployment. Each uses the current template and newly
   admitted grants. OCE has no public revision rollback operation. Withdrawal
   still prevents access even if an older prompt lists that repository.

## Interface changes

### APIs

Follow the [Installation routes](../../packages/contracts/src/api/routes.ts).
GET and PUT return HTTP 200 with the saved override, built-in template,
version and supported variable names. A null override selects the default.
Before the first write, GET returns the following response.

```json
{
  "data": {
    "version": 0,
    "template": null,
    "defaultTemplate": "{{#if repository_access}}\nYou have access to these repositories.\n{{repository_access}}\n{{/if}}",
    "variables": ["repository_access"]
  },
  "meta": { "requestId": "example" }
}
```

PUT requires exactly `expectedVersion` (a nonnegative integer) and `template`
(string or null). Reject invalid input with 400. Check the version before
detecting a no-op. Return 409 `RESOURCE_CONFLICT` for a stale write. Increment
the version once per change. After a lost response, GET before retrying.
Existing deployment and chat requests need no new parameters. Clients cannot
supply variable values. Keep rendered text out of public revision responses.

### IAM

Require existing `administer` on the exact Installation for both operations.
Recheck authorization in the write transaction. Agent ownership, Namespace
administration and chat access alone grant neither operation. Preserve
[deployment permissions](../../docs/reference/agents/deployment.md#versions-and-deployment).
No new grants or native Gateway edit path. Audit changes and denials with
actor, target, request ID, outcome and versions. Omit prompt content and
repository names from management audit events and errors. Treat template
text as visible to all affected users and model providers. Never store secrets
in it. Anyone who can chat with an Agent may learn the repository names in
its prompt. Document this default in the upgrade guide.

### Database entities

- Add `occ.installation_agent_system_prompt` following the
  [Installation policy table](../../migrations/0143_installation_network_policy_ceiling.sql).
  Use `installation_id` as primary key and cascading foreign key, positive
  integer `version`, nullable `template` text with a byte limit, `updated_at`
  and `updated_by`. Limit the application role to SELECT, INSERT and UPDATE.
  A missing row selects the default at version 0. Use the existing
  [conditional insert and version-checked update](../../packages/occ/src/state/postgres-state.ts#L1499)
  pattern. Keep the row on reset so old versions stay stale.
- Add private `system_prompt` to [`occ.agent_revisions.admitted_spec`](../../packages/occ/src/state/postgres-revisions.ts).
  Store the rendered text and template version, including an empty result.
  Existing revisions without this field retain their original behavior.
  Update the [snapshot constraint](../../migrations/0151_model_providers.sql)
  to check shape and size on non-retired rows. Retired rows keep only
  metadata. Preserve revision retention and deletion rules.

### Driver contracts

Add the frozen text to [AgentRevision](../../packages/contracts/src/index.ts)
and a capability flag to [ComputeDriver](../../packages/contracts/src/drivers/compute/index.ts).
The existing method signatures below stay unchanged.

```ts
interface AgentRevision {
  readonly systemPrompt?: {
    readonly templateVersion: number;
    readonly addition: string;
  };
}

interface ComputeDriver {
  readonly supportsSystemPrompt?: true;
  admitRevision?(revision: Readonly<AgentRevision>): string | undefined;
  prepareRevision(
    revision: AgentRevision,
    context?: ComputeRevisionContext,
  ): Promise<ComputeReadiness>;
}
```

For a nonempty addition, OCC requires `supportsSystemPrompt: true`.
Use [existing Compute admission](../../packages/occ/src/deployment-revision.ts)
to reject incompatible settings and oversized snapshots before saving
the revision. During preparation, verify the Gateway can deliver the
addition before reporting readiness. Kubernetes must cover embedded
OpenClaw, dedicated OpenClaw and dedicated Codex. Docker and SSH reject
unsupported nonempty additions. Empty or absent additions require no
capability. No Sandbox or credential Driver changes.

## Simplifications

One Installation template uses Handlebars' built-in conditional and one
string value. No custom helpers, variable registry or per-Agent overrides
are needed. Reuse GitHub and Compute admission. Render only at deployment
to avoid per-turn lookups. Edits require redeployment.

## Acceptance Criteria

- **AC-1 — Save and recover.** With real PostgreSQL, an Installation admin
  saves, reads after controller restart, races two writes and resets. Verify
  one winner, one 409, durable versions and metadata-only audit. Race a
  deployment with a save and verify the stored text and version come
  from the same read. An Agent owner without Installation authority gets
  403 on GET and PUT. Invalid templates leave the saved version unchanged.
- **AC-2 — Discover access.** Deploy Agents with different grants in one
  Namespace on each supported dedicated Harness. Start without a checkout.
  Ask which projects are accessible without naming them. Verify model input
  and replies distinguish Git read, push and PR creation. Compare checks-only
  with checks plus statuses under identical routes. Only the second lists
  statuses. Exclude other grants and credentials. Confirm a forbidden push
  fails against a controlled repository. On embedded OpenClaw verify an empty
  expansion, custom text and preserved default instructions.
- **AC-3 — Defaults and failures.** On fresh and upgraded Installations,
  deploy without a PUT. Verify automatic discovery, no addition without
  grants and unchanged older revisions. Disable with `""`, then reset with
  `null`. Check the next deployment after each write. A blocked hook,
  unsupported Driver or oversized result must fail visibly when a nonempty
  addition is required.
- **AC-4 — Recover a lost receipt.** Lose the first successful `deploy-first`
  response and edit the template. With the original caller and request,
  verify GET and repeated POST return the original receipt. Check that
  PostgreSQL contains one revision with the original text and no duplicate work.
- **AC-5 — Restart and redeploy.** Edit the template. Restart the same
  revision and verify its text stays frozen. Withdraw a grant and confirm
  access stops. Remove the withdrawn selection before redeploying. Resume
  a stopped Agent and separately restore earlier configuration settings.
  Each deployment must create a new revision with the current template,
  only the newly admitted grants and unchanged workspace files.
- **AC-6 — Render conditions.** Save the example through PUT and verify
  GET returns the original template after restart. Deploy Agents with and
  without grants. Check the model input for the shared instruction in both
  cases and the introduction and list only in the first. Add `{{else}}`
  and verify only the Agent without grants receives the fallback. An
  unclosed block, unknown helper or unapproved field in either branch must
  return 400 on PUT without changing the saved version.

## Delivery and verification

The [implementation plan](../plans/20261221-agent-system-prompts.md)
maps AC-1 through AC-6 to the required integration checks. Before rollout,
qualify the pinned runtimes with real model turns and verify every eligible
worker understands the new field. All six criteria remain unverified.
