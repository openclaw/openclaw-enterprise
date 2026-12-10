---
status: Proposed
implementation_status: Not implemented
author: kevinlin-openai
---

# Proposal: QA Matrix and End2End for OpenClaw Enterprise

- **ID** RFC-20261130-integration-test-strategy
- **Created** 2026-11-30. **Updated** 2026-12-09.
- [Migration plan](../../plans/20261130-integration-test-strategy.md) · [Capability map](capabilities.md) · [QA Advisory by topic](advisory.md) · [Other test sources](routing.md) · [Merge budget](merge.md) · [End2End use cases](end2end.md)

## Problem and Decision

A contributor who changes Agent chat must inspect several workflows to find
all relevant tests. The same file can run in several jobs with different
configurations. A green job alone cannot show which user result it verified.

Give each OpenClaw Enterprise (OCE) test one scenario and one workflow.
Use the scenario to choose coverage. Keep existing jobs and fixtures together
during the first change to selection.

| Workflow | What succeeds | When to run |
| --- | --- | --- |
| **QA Matrix** | A caller can use one feature, such as `agent/chat`. | Start every feature lane in parallel on each push to protected `main`. Publish the complete result in **under 20 minutes**. Keep required checks before merge. |
| **End2End** | An operator can complete a use case, such as setting up a first Agent with Slack, GitHub and a plugin through the Console. | Run only for a release, an explicitly requested regression check or a manual choice. No routine PR, push or scheduled runs. |

**Decision for PR 1.** Review the [feature owners and expected results](capabilities.md),
[Advisory assignments](advisory.md) and [current costs and gates](merge.md).
This PR changes contributor guidance only. The [CI guide](../../../docs/testing/ci.md)
still defines the commands that run today.

## Scope

Include unit, conformance, integration, browser, Go, tooling and scripted tests.
Attach supporting checks to the feature they protect. Include tests that
currently run only on prepared installations. Build, lint, scan, sign, publish
and deploy operations can keep their workflows. Move any tests inside them to
one of the two owners. Local commands can still invoke the same cases.

This proposal changes no product capabilities, credentials or supported runtime combinations.

## Contract

- **Topic.** A topic names a feature or a family of features. A group is the
  set of scenarios under a topic. Use `{topic}+/{scenario}` with one or more
  topic segments and one final scenario. Each segment matches
  `[a-z0-9]+(?:-[a-z0-9]+)*`. For example, `drivers/sandbox/openshell/git-access`
  tests Git access in OpenShell. Select whole path segments.
- **Scenario.** Follow a caller from setup to an observable result. For
  `agent/chat`, send a turn, resume the conversation and verify recall. Check
  that a different caller cannot read it. One scenario can contain many tests.
  Keep denial, retry, persistence and cleanup checks with that result. A render,
  helper or simulation alone cannot prove a live flow.
- **Ownership.** Each test belongs to one scenario and each scenario has one
  path and workflow. Split mixed tests only at independent outcomes. Keep file,
  test and stage selectors for diagnosis. A shared step cannot prove a result.
- **Fixtures.** Preserve shared setup and teardown for every existing test at
  every stage. Keep each resource's owner and lifetime. Set up a shared fixture
  once. Its owner starts teardown once after all users stop. Preserve cleanup
  retries and recovery. Keep mutable test state and its cleanup separate.
  Assigning a path alone must never create a job or installation.
- **Selection.** Choose a path or a whole topic. Expand descendants and combine
  selections once per case and configuration. Reject unknown, empty or ambiguous
  selections. Keep the environment separate from the path. A focused result
  covers only its selected cases. It cannot satisfy a wider request.
- **Results.** Compare the selected list with the completed cases by source SHA,
  run, attempt, path and configuration. Link steps with the same relevant resource
  IDs. Require the caller's result, required checks and cleanup. Report failures,
  skips, cancellations, missing evidence and unsupported choices with their reason.
  None can satisfy a required result. Preserve the first failure if cleanup fails.
- **Authority.** Keep [CI Required and release checks](merge.md#which-result-counts)
  separate. A label or path never grants credentials. Record the trigger, required
  approval, variant and consequence of failure in [the CI guide](../../../docs/testing/ci.md)
  as each PR ships.

## Implementation

Follow the [ordered PR plan](../../plans/20261130-integration-test-strategy.md).
Keep each existing caller until its replacement proves the same obligations.
For a worked example, two [`console-secrets` outcomes](advisory.md#credentials-identity-and-installation)
still use one invocation per configuration. Changing a topic must never
duplicate the installation.

## Interface changes

### APIs

No changes.

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

No changes.

## Simplifications

Extend the suite manifests and use the existing runner, fixtures and reports.
Derive topic selections and the CI guide's test index from the same assignments.
Separate lists for each workflow would allow one caller to miss a test.
A new scenario per assertion would hide the result the caller needs.

[The earlier tagged QA proposal](https://github.com/openclaw/openclaw-enterprise/pull/4710)
also separates selection from execution. It proposes multiple tags and hourly
QA. This proposal uses a single path per result, feature checks on merge and
explicit End2End requests. One path gives each failure an unambiguous owner.

## Acceptance Criteria

- **AC-1.** Reconcile all discovered tests with exactly one path each. Prove
  that a topic selects the union of its children once. Detect a missing case,
  a repeated owner and a partial result.
- **AC-2.** Verify [every merge](merge.md) against the complete QA selection.
  Include queue time and cleanup. Retain a separate result for each commit.
- **AC-3.** On a clean supported target, complete both [bootstrap routes and
  first-Agent journeys](end2end.md). Change an eligible environment without
  editing the steps. Reject an incompatible choice before setup.
- **AC-4.** For a fork, a reviewed PR, a merge group, a main push and a release,
  verify the allowed tests and credentials. Reject missing or unrelated proof.
  No third workflow executes tests when the migration ends.
- **AC-5.** Before merging PR 3, meet [all stage 2 exit criteria](merge.md#stage-2-exit-criteria).
  Show that path selection preserves execution, fixture sharing, cleanup on
  failure and performance. Keep the current callers if any comparison fails.

## Verification

The [source review](routing.md#reconcile-the-inventory) at
`d5575b5efeec7568d6e58985eb1410d4711bd882` covers 56 lanes and the direct
callers outside them. The [Advisory map](advisory.md) assigns the checks from
19 files to 28 proposed QA scenarios. It distinguishes file names,
[expected titles](advisory-files.md) and [additional registrations](advisory-checks.md).
Complete case assignments for other callers belong to their migration PRs.

The [full Advisory run](merge.md#what-the-timing-data-shows) at this commit
took 35 minutes 47 seconds. It cannot establish the proposed merge target.

## Manual Notes
