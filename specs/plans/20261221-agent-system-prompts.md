---
rfc: ../rfcs/20261221-agent-system-prompts.md
---

# Give Agents their approved repository context at deployment

- **ID** RFC-20261221-agent-system-prompts
- **Delivery status** Planned
- **Owner** OpenClaw Enterprise maintainers
- **Authority** [Installation-managed Agent system prompts](../rfcs/20261221-agent-system-prompts.md)
- **Source baseline** [cc07c31a76](https://github.com/openclaw/openclaw-enterprise/commit/cc07c31a761827d8515be01e15dbc9a4f5d49b19)

## Outcome and scope

An Agent can name the repositories it can use and explain its permissions
before checking out code. An Installation administrator can change the
instructions for future deployments. Implement the [template rules](../rfcs/20261221-agent-system-prompts.md#template-rules)
and [interfaces](../rfcs/20261221-agent-system-prompts.md#interface-changes)
through the existing deployment and chat paths. Leave repository enforcement,
workspace files and the Console unchanged.

## Implementation

### 1. Verify the runtime can deliver the instructions

Start with the [pinned OpenClaw revision](../../deploy/runtime/openclaw-source.json).
Trace embedded OpenClaw, dedicated OpenClaw and dedicated Codex from prompt
assembly through the final model request. Check both new and resumed sessions.
OpenClaw can [limit hook output](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/plugins/hook-prompt-context.ts#L40-L69)
and [retain the original prompt across turns](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/agents/embedded-agent-runner/session-prompt-state.ts#L880-L945).

The runtime must confirm the full managed section occurs once after all
prompt changes. On a revision change, refresh the session prompt even when
the new addition is empty. Refuse an incompatible resume or incomplete turn
before model dispatch. Distinguish managed instructions from quoted history.
If the runtime cannot do this, identify the missing upstream interface and
hold rollout until a supported version passes these checks. Keep this
decision independent of the API and storage work.

### 2. Save the Installation template

1. Add a [migration](../../migrations/) for the singleton override and the
   optional private revision field. Extend the [snapshot constraint](../../migrations/0151_model_providers.sql)
   without rewriting historical rows. Validate active snapshots and exclude
   prompt text from retired rows. Update the [schema](../../packages/occ/src/state/postgres-schema.ts),
   [Installation ports](../../packages/occ/src/ports/installations.ts), read view,
   PostgreSQL and in-memory stores.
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
   Include operations in the existing consistency recheck. Never derive
   statuses from the shared commit route.
2. Preserve the [first-deployment request digest](../../packages/occ/src/agent-deployment-requests.ts).
   In [deployment admission](../../packages/occ/src/agent-deployment-admission.ts),
   return authorized receipt matches before rendering. For a fresh revision,
   read the template and version together once after repository admission.
   Render the sorted list or the empty string. Add the result to the private
   revision before [Compute admission](../../packages/occ/src/deployment-revision.ts).
3. Update [revision persistence](../../packages/occ/src/state/postgres-revisions.ts)
   in both directions. Commit text, version and queued work together.
   Check public revision, deployment and diagnostic responses for leaks.
   On restart, use the frozen result. Restoring settings or resuming a
   stopped Agent goes through fresh admission.

### 4. Connect Compute and roll out

Add the [Compute capability](../rfcs/20261221-agent-system-prompts.md#driver-contracts).
OCC rejects a nonempty addition when support is absent. Use [Kubernetes
admission](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
to check settings and snapshot size before exclusive replacement can stop
a working Agent. Deliver only the resolved text to the revision's Gateway.
In [Gateway startup](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts),
verify the platform implementation and its permissions before reporting
ready. Respect explicit denials. Never grant conversation access based on
a plugin name alone.

Migrate storage first. Upgrade readers, workers and runtime images before
any writer admits the new field, including the automatic default. Verify an
older worker cannot claim work that requires it. For downgrade, stop new
admissions and drain incompatible work. Retain compatible readers until
saved revisions no longer need them. Disabling the template affects future
deployments only.

Regenerate the OpenAPI reference and update the [deployment guide](../../docs/reference/agents/deployment.md),
[repository credential flow](../../docs/flows/agent-repository-credentials.md),
[Compute reference](../../docs/reference/drivers/compute.md) and upgrade guidance.
Explain who can see repository names and how to disable or restore the default.

## Verification

Use the [RFC acceptance criteria](../rfcs/20261221-agent-system-prompts.md#acceptance-criteria)
as the pass conditions. Register new integration cases in the QA matrix.
All checks below are planned.

- **AC-1 and AC-6.** Follow the [Installation policy integration](../../tests/integration/installation-network-policy-ceiling.test.ts)
  with migrated PostgreSQL and separate admin and Agent-owner identities.
  Exercise HTTP save, restart, stale and concurrent writes, reset and invalid
  inactive branches. Compare rendered outputs with and without grants.
- **AC-2.** Extend the [GitHub permission matrix](../../tests/integration/postgres-staged-github-source-admission.test.ts)
  with checks-only and checks-plus-statuses cases. Use controlled repositories,
  an authorized GitHub App and model credentials for [OpenShell Git turns](../../tests/helpers/openshell-token-service-git-agent.ts)
  and [Actions on both Sandboxes](../../tests/integration/sandbox-github-actions-real.test.ts).
  Ask the discovery question in a fresh chat before any scripted command
  supplies a repository name. Verify an actual denied push.
- **AC-3 and AC-5.** Extend [Gateway startup refusals](../../tests/integration/runtime-image-gateway-configuration-refusal-cases.ts)
  and [Kubernetes worker restart coverage](../../tests/integration/kubernetes-compute-real.test.ts).
  Use disposable Kubernetes, approved images and real model turns on each
  supported Harness. Check new chats, resumed chats, channel turns, disabling,
  withdrawal, restart and redeployment. Exercise denied hooks, truncation,
  incompatible workers and unsupported Compute. Verify no incomplete prompt
  reaches the model.
- **AC-4.** Extend the [PostgreSQL first-deployment replay](../../tests/integration/postgres-staged-strands-credential-binding.test.ts#L606).
  Discard the first successful response, edit the template, recover by GET
  and repeat the same POST. Verify one receipt, one original revision and
  no duplicate work.

Use synthetic names and distinct markers in an isolated environment.
Inspect the outgoing instructions at the model boundary. Keep counts and
pass conditions as evidence. Do not retain raw conversations or credentials.

## Delivery record

No implementation or runtime qualification yet. Delivery depends on the
runtime evidence in step 1 and the integration results above.

## Manual Notes

## Changelog

- 2026-12-21 23:40 UTC — Planned delivery and verification against `cc07c31a76`.
