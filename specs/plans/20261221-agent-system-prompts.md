---
rfc: ../rfcs/20261221-agent-system-prompts.md
---

# Give Agents their approved repository context at deployment

- **ID** RFC-20261221-agent-system-prompts
- **Delivery status** Planned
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

### 1. Verify the runtime can deliver the instructions

Start with the [pinned runtime](../../deploy/runtime/openclaw-source.json).
Trace embedded OpenClaw, dedicated OpenClaw and dedicated Codex through the
last point where each Harness can stop a model request.

1. Before choosing a [pinned prompt](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/agents/embedded-agent-runner/run/attempt-prompt-build.ts#L335-L343),
   check whether its managed section matches the revision. If it changed,
   including a change to empty, reuse OpenClaw's internal
   [`retireSessionSystemPrompt`](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/agents/embedded-agent-runner/session-prompt-state.ts#L958-L967)
   to clear both cached prompts and record a restart. Preserve the transcript.
   This requires runtime access. Use the equivalent thread instruction
   refresh in dedicated Codex or reject the resume. Keep session state in
   the runtime.
2. Require the Harness to check the managed section after all hooks and
   [context limits](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/plugins/hook-prompt-context.ts#L40-L69).
   Wait for success before dispatch. Verify one exact addition or, for
   empty output, no managed section. Ignore quoted history. The
   [`llm_input` observer](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/agents/harness/lifecycle-hook-helpers.ts#L39-L51)
   logs failures and returns immediately. It cannot stop a request.

If either operation is unavailable, require upstream support and a qualified
runtime image before enabling delivery. API and storage work can proceed
independently.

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
   and OCC. Check exact Installation `administer` authority. Use a conditional
   insert for the first change and a version-checked update thereafter.
   Keep the version on reset. Audit the actor, outcome and versions without
   prompt contents. Preserve the original record on invalid or stale writes.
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
   read the template and version together once after repository admission.
   Render the template with the sorted list or the empty string. Attach
   the result to the private revision at [Compute admission](../../packages/occ/src/deployment-revision.ts),
   after Platform validation.
3. In [`freezeAgentRevision`](../../packages/contracts/src/index.ts#L1439-L1469),
   copy `systemPrompt` with `immutableCopy` before a Driver sees it.
   Keep the field absent on legacy revisions. Store an explicit empty
   addition when rendering produces no text. Verify the same immutable
   value in the [in-memory store](../../packages/occ/src/state/platform-state.ts)
   and on [PostgreSQL write and read](../../packages/occ/src/state/postgres-revisions.ts).
   Commit text, version and queued work together.
   Check public revision, deployment and diagnostic responses for leaks.
   On restart, use the frozen result. Restoring settings or resuming a
   stopped Agent goes through fresh admission.

### 4. Connect Compute and roll out

Apply the [Compute capability rules](../rfcs/20261221-agent-system-prompts.md#driver-contracts)
before exclusive replacement can stop a working Agent. Treat a resumable
session as potentially stale unless the Driver can rule out reuse. Check
settings and snapshot size in [Kubernetes admission](../../apps/controller/src/drivers/compute/kubernetes/index.ts).
Deliver the frozen text to the Gateway even when it is empty.

If using the image hook, reserve its ID and exact image path in the
[Gateway extension policy](../../apps/controller/src/drivers/compute/kubernetes/gateway-extension-policy.ts).
At [startup](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts),
verify the code origin, activation, conversation access and prompt modification
permissions. Respect explicit denials. Check runtime support for clearing
and blocking before reporting ready.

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
Explain who can see repository names and how to disable or restore the default.

## Verification

Run these three scenarios against the [RFC acceptance criteria](../rfcs/20261221-agent-system-prompts.md#acceptance-criteria).
Register new integration cases in the QA matrix. Use synthetic names in an
isolated environment. Inspect final instructions and count model requests.
Retain only pass conditions and counts. All checks are planned.

### 1. Admin configuration and rendering (AC-1, AC-6)

Follow the [Installation policy integration](../../tests/integration/installation-network-policy-ceiling.test.ts)
with migrated PostgreSQL. Verify admin save, restart, stale writes, two
competing edits, reset, metadata-only audit and denial for an Agent owner.
Race a save with deployment and check that text and version come from one
read. Exercise both branches with and without grants. Reject invalid syntax
in either branch without changing the saved version.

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
  revisions and verify that a Driver cannot change the addition or version
  in either store. Follow the [PostgreSQL receipt replay](../../tests/integration/postgres-staged-strands-credential-binding.test.ts#L606).
  Lose the response, edit the template and retry by GET and POST. Expect
  the original receipt, one unchanged revision and no duplicate work.
- Use disposable Kubernetes, approved images and real new, resumed and
  channel turns on each supported Harness. Extend [worker restart coverage](../../tests/integration/kubernetes-compute-real.test.ts).
  Restart a revision, then redeploy. Resume the same chat across replacement,
  disabling, reset and removal of the last grant. Check history survives and
  no old section remains. Confirm withdrawal blocks access before redeployment.
  Separately resume a stopped Agent and restore earlier settings.
- Extend [startup refusals](../../tests/integration/runtime-image-gateway-configuration-refusal-cases.ts)
  for denied hooks, unsupported delivery and oversized output. At dispatch,
  force missing, stale, duplicate and truncated sections and a failed check.
  Expect zero model requests in every failure case.

## Delivery record

No implementation or runtime qualification yet. Delivery depends on the
runtime evidence in step 1 and the integration results above.

## Manual Notes

## Changelog

- 2026-12-22 00:26 UTC — Revised session handling, admission, rollout and verification against `91a0d43f59`.
- 2026-12-21 23:40 UTC — Planned delivery and verification against `cc07c31a76`.
