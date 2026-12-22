---
rfc: ../rfcs/20261221-agent-system-prompts.md
---

# Give Agents their approved repository context at deployment

- **ID** RFC-20261221-agent-system-prompts
- **Delivery status** In progress
- **Owner** OpenClaw Enterprise maintainers
- **Authority** [Installation-managed Agent system prompts](../rfcs/20261221-agent-system-prompts.md)
- **Source baseline** [91a0d43f59](https://github.com/openclaw/openclaw-enterprise/commit/91a0d43f5996d6fd1354369dfdde82ac0211a6a7)

## Outcome and scope

An Agent can name the repositories it can use and explain its permissions
before checking out code. An Installation administrator can change the
instructions for future deployments. Implement the [template rules](../rfcs/20261221-agent-system-prompts.md#template-rules)
and [interfaces](../rfcs/20261221-agent-system-prompts.md#interface-changes)
through the existing deployment and chat paths. Leave repository enforcement,
workspace files and the Console unchanged.

## Implementation

### 1. Package the OCE-owned Gateway plugin

Use the [pinned OpenClaw runtime](../../deploy/runtime/openclaw-source.json)
and its existing [prompt hook](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/plugins/hook-types.ts#L127-L131).
Package the plugin in the [Gateway image](../../deploy/runtime/Dockerfile#L495-L501)
independently of optional audit capture. Reserve its ID and exact image
path in the [Gateway extension policy](../../apps/controller/src/drivers/compute/kubernetes/gateway-extension-policy.ts).
Read the frozen addition at startup from the revision's read-only snapshot.
For nonempty text, register one handler.

```ts
api.on("before_prompt_build", () => ({ appendSystemContext: addition }));
```

The handler ignores the event. It needs no credentials, template parser
or access to the control plane. Use the same handler for embedded OpenClaw,
[dedicated OpenClaw](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/gateway/worker-environments/worker-turn-prompt.ts#L234-L245)
and [dedicated Codex](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/agents/harness/prompt-compaction-hook-helpers.ts#L145-L166).
Leave existing prompts, session updates and conversation history to the
Harness. No upstream patches or model request hooks are required.

### 2. Save the Installation template

1. Add a [migration](../../migrations/) for the singleton override and the
   optional private revision field. Extend the [snapshot constraint](../../migrations/0151_model_providers.sql)
   without rewriting historical rows. Validate active snapshots and exclude
   prompt text from retired rows. Update the [schema](../../packages/occ/src/state/postgres-schema.ts),
   [Installation ports](../../packages/occ/src/ports/installations.ts),
   [read view](../../packages/occ/src/ports/platform-read-view.ts),
   [write bindings](../../packages/occ/src/ports/platform-unit-of-work.ts)
   and both stores.
2. Implement GET and PUT in the [route catalog](../../packages/contracts/src/api/routes.ts),
   [Installation handlers](../../apps/controller/src/http/installation-handlers.ts)
   and OCC. Check exact Installation `administer` authority. Return only the
   effective `template` in `data`. Accept only `template` on PUT and use a
   single upsert. The last write wins. An empty string disables additions.
   Null restores the default. Keep `updated_at` and `updated_by` and audit
   the actor and outcome without prompt contents.
3. Use one Handlebars parser and syntax check for PUT and deployment. Review
   the dependency under the [repository policy](../../CONTRIBUTING.md#dependency-release-waiting-period).
   Walk both branches before rendering. Supply only the approved string to
   an isolated renderer. Enforce input and output limits in UTF-8 bytes.
   Persist the template source exactly as submitted. A failed render must
   leave no new revision or queued work.

### 3. Freeze the prompt during fresh admission

1. Extend [GitHub admission](../../apps/controller/src/composition/github-repository-admission.ts)
   to return the final operations per canonical repository with the existing
   [admission result](../../packages/occ/src/repository-policy.ts). Use the
   same Git, API, credential and Sandbox decisions that produced the routes.
   Put the operations in `stagedAdmission`. The [existing comparison](../../packages/occ/src/agent-deployment-admission.ts#L2402-L2414)
   checks the entire result, including operations with identical routes.
2. Preserve the [first-deployment request digest](../../packages/occ/src/agent-deployment-requests.ts).
   In [deployment admission](../../packages/occ/src/agent-deployment-admission.ts),
   return authorized receipt matches before rendering. For a fresh revision,
   read the effective template once after repository admission.
   Render the template with the sorted list or the empty string. Attach
   the result to the private revision at [Compute admission](../../packages/occ/src/deployment-revision.ts),
   after Platform validation.
3. In [`freezeAgentRevision`](../../packages/contracts/src/index.ts#L1439-L1469),
   copy `systemPrompt` with `immutableCopy` before a Driver sees it.
   Keep the field absent on legacy revisions. Store an explicit empty
   addition when rendering produces no text. Verify the same immutable
   value in the [in-memory store](../../packages/occ/src/state/platform-state.ts)
   and on [PostgreSQL write and read](../../packages/occ/src/state/postgres-revisions.ts).
   Commit the rendered text and queued work together.
   Check public revision, deployment and diagnostic responses for leaks.
   On restart, use the frozen result. Restoring settings or resuming a
   stopped Agent goes through fresh admission.

### 4. Connect Compute and roll out

Apply the [Compute capability rules](../rfcs/20261221-agent-system-prompts.md#driver-contracts)
in OCC. In [Kubernetes admission](../../apps/controller/src/drivers/compute/kubernetes/index.ts),
check snapshot size, plugin conflicts and explicit denials before exclusive
replacement can stop a working Agent. Project only the rendered addition
into the Gateway snapshot. For an empty addition, omit the prompt plugin
and remove only its OCE-managed settings from the previous revision.
Preserve legacy revisions.

For a nonempty addition, verify the image code origin, activation, hook
registration, conversation access and prompt modification permissions at
[Gateway startup](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts).
Fail readiness when any requirement is missing. Keep explicit denials in
effect. The plugin needs no `allowModelRequest` permission.

Use the [existing maintenance window](../../docs/guides/deploy/production-upgrade.md#rehearse-before-the-maintenance-window).
Pause deployments, settle queued work and stop all writers, including
independent workers. Migrate storage and upgrade the API, workers and
runtime images. Verify compatible versions before reopening admission.
Keep the work queue unchanged. For recovery, repeat the pause and require
a [compatible recovery controller](../../docs/guides/deploy/production-upgrade.md#upgrade-the-control-plane)
that can read saved revisions. Disabling the template only affects new revisions.

Regenerate the OpenAPI reference and update the [deployment guide](../../docs/reference/agents/deployment.md),
[repository credential flow](../../docs/flows/agent-repository-credentials.md),
[Compute reference](../../docs/reference/drivers/compute.md) and upgrade guidance.
Explain who can see repository names, how to disable or restore the default
and when to start a new chat. Document the [delivery limits](../rfcs/20261221-agent-system-prompts.md#delivery-limits).

## Verification

Run these three scenarios against the [RFC acceptance criteria](../rfcs/20261221-agent-system-prompts.md#acceptance-criteria).
Use synthetic names in an isolated environment. Observe the hook result and
model input in the integration harness only. Retain pass conditions and counts.

### 1. Admin configuration and rendering (AC-1, AC-6)

Run the [Installation prompt integration](../../tests/integration/installation-agent-system-prompt.test.ts)
with migrated PostgreSQL. Verify admin save, restart, last-write-wins updates,
reset, metadata-only audit and denial for an Agent owner. Race a save with
deployment and check that the revision keeps the text it read. Exercise both
branches with and without grants. Reject invalid syntax in either branch
without changing the saved template.

### 2. Repository discovery and enforcement (AC-2)

Extend the [GitHub permission matrix](../../tests/integration/postgres-staged-github-source-admission.test.ts)
with checks-only and checks-plus-statuses under identical routes. Use
controlled repositories, an authorized GitHub App and model credentials
for [OpenShell Git turns](../../tests/helpers/openshell-token-service-git-agent.ts)
and [Actions on both Sandboxes](../../tests/integration/sandbox-github-actions-real.test.ts).
On both dedicated Harnesses, ask two Agents with different grants in
one Namespace about access before naming a repository or checking out code.
Compare the instructions and replies with effective permissions. Verify a
denied push. Check the empty list and preserved defaults on embedded OpenClaw.

### 3. Revision lifecycle and recovery (AC-3, AC-4, AC-5)

- On fresh and upgraded Installations, deploy with the default. Check legacy
  revisions and verify that a Driver cannot change the addition
  in either store. Follow the [PostgreSQL receipt replay](../../tests/integration/postgres-staged-strands-credential-binding.test.ts#L606).
  Lose the response, edit the template and retry by GET and POST. Expect
  the original receipt, one unchanged revision and no duplicate work.
- Use disposable Kubernetes, approved images and real model turns on
  each supported Harness. Extend [worker restart coverage](../../tests/integration/kubernetes-compute-real.test.ts).
  Restart a revision, then redeploy. Confirm withdrawal blocks access
  before redeployment. Separately resume a stopped Agent and restore
  earlier settings.
- Redeploy after each change to the template or grants. Compare a resumed
  chat with a fresh one after editing, disabling, resetting and removing
  the last grant. Check the current contribution,
  including no addition for empty output. Observe the Harness's native
  updates and retained history. Verify the fresh chat uses the current
  revision. Include a channel turn and confirm the default instructions
  remain intact.
- Extend [startup refusals](../../tests/integration/runtime-image-gateway-configuration-refusal-cases.ts)
  for missing or untrusted plugins, disabled registration and denied
  permissions. Check unsupported Compute and oversized output at admission.
  Verify that empty output needs no plugin and that repository enforcement
  still rejects a forbidden operation without prompt guidance.

## Delivery record

The [implementation](https://github.com/openclaw/openclaw-enterprise/pull/9009)
includes the [Installation operations](../../packages/occ/src/agent-system-prompt-operations.ts),
[migration](../../migrations/0164_agent_system_prompt.sql),
[renderer](../../packages/occ/src/agent-system-prompt.ts) and
[Gateway plugin](../../deploy/runtime/managed-system-prompt/index.mjs).

- **PostgreSQL 18.6.** The admin scenario passed, including authorization,
  validation, reset and disable. In a separate check, two edits succeeded
  while a deployment waited to commit. It kept its original text. All 15 GitHub
  admission cases and 19 Strands credential cases passed. They cover the
  permission labels, output limit and recovery of the original deployment
  after an edit. Fresh and populated migration checks passed.
- **Embedded OpenClaw.** All seven managed-file cases passed on a local
  ARM64 image with the plugin added to the pinned runtime. An isolated
  model endpoint observed the supplied instructions, their replacement
  and removal on a resumed chat, and the owner's workspace instructions.
  The Gateway refused missing, untrusted and disabled plugins and denied
  hook permissions.
- **Live model turns.** Two isolated Gateways used the rendered additions
  from PostgreSQL admission. Without repository names in the question,
  the model identified both test repositories, checks and status access.
  It reported push and PR creation only for the Agent with write access.
  These turns used synthetic grants and made no GitHub requests.
- **Before rollout.** Verify the complete image recipe on both architectures.
  Run the Kubernetes restart, resume and upgrade cases. Verify discovery,
  denied Git operations, grant withdrawal, restored settings and channel
  turns with real providers on both dedicated Harnesses. Confirm fresh
  and resumed chats after removal of the last grant.

## Manual Notes

## Changelog

- 2026-12-22 01:18 UTC — Simplified reads and writes to one effective template. Each revision keeps only its rendered addition.
- 2026-12-22 00:59 UTC — Recorded implementation and local verification at `3867cc4992`.
- 2026-12-22 00:37 UTC — Selected the OCE-owned Gateway plugin on `91a0d43f59` and moved delivery verification to integration runs.
- 2026-12-22 00:26 UTC — Revised session handling, admission, rollout and verification against `91a0d43f59`.
- 2026-12-21 23:40 UTC — Planned delivery and verification against `cc07c31a76`.
