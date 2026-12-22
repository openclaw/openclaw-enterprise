---
status: Proposed
implementation_status: Partially implemented
author: kevinlin-openai
---

# Proposal: QA Matrix and End2End for OpenClaw Enterprise

- **ID** RFC-20261130-integration-test-strategy
- **Created** 2026-11-30. **Updated** 2026-12-21.
- [Migration plan](../../plans/20261130-integration-test-strategy.md) · [Capability map](capabilities.md) · [QA Advisory by topic](advisory.md) · [Other test sources](routing.md) · [Merge budget](merge.md) · [End2End use cases](end2end.md)

## Problem and Decision

A contributor who changes Agent chat must inspect several workflows to find
all relevant tests. The same file can run in several jobs with different
configurations. A green job alone cannot show which user result it verified.

Give each OpenClaw Enterprise (OCE) test one scenario and one workflow.
Use QA Advisory as the feature catalog. Assign [selection tags](merge.md#selection-tags)
to each test configuration to preserve what runs for each request.

| Workflow | What succeeds | When to run |
| --- | --- | --- |
| **QA Matrix** | A caller can use one feature, such as `agent/chat`. | Run only mandatory QA Advisory cases on ordinary merges. Finish in **under 20 minutes**. Keep other Advisory requests, Full Integration and existing direct calls separate. |
| **End2End** | An operator completes a use case, such as setting up an Agent with Slack, GitHub and a plugin through the Console. | Preserve protected requests, including existing Full Integration cases. Select new journeys explicitly for releases, regression checks or manual requests. |

**Implementation status.** [Scenario ownership and selection](../../../docs/testing/scenario-taxonomy.md)
are available on [main at `d8f2e2000`](https://github.com/openclaw/openclaw-enterprise/commit/d8f2e2000477f30152bd38c605a88c1344bb2aca).
PR 9 adds [tags](../../../docs/testing/scenario-taxonomy.md#read-the-selection-tags).
PR 10 selects mandatory lanes by tag. The Full Integration switch remains proposed.
See the
[delivery record](../../plans/20261130-integration-test-strategy.md#delivery-record)
and the [CI guide](../../../docs/testing/ci.md) for current behavior.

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
- **Triggers.** Mark mandatory QA Advisory cases `require-on-every-merge`.
  Mark existing Full Integration cases `full-integ` in either workflow.
  Allow both tags. Record an explicit empty list and caller for other cases.
  A merge must never start broad Advisory by default. Keep
  [extra requests for one merge](merge.md#ad-hoc-requests) as future work.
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

[CI](../../../docs/testing/ci.md) separates automatic tiers from explicit requests.
The [ordered PR plan](../../plans/20261130-integration-test-strategy.md) tracks
release verification, Full Integration retirement and extra requests.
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
also separates selection from execution. Here each failure has one owner.
A test can serve more than one caller without a second scenario or job.

## Acceptance Criteria

- **AC-1.** Reconcile all discovered tests with exactly one path each. Prove
  that a topic selects the union of its children once. Detect a missing case,
  a repeated owner and a partial result.
- **AC-2.** Verify the [mandatory merge selection](merge.md) for each SHA.
  Include queue time and cleanup. Compare all existing triggers against their
  current case lists. Require the same cases, configurations and consequences.
- **AC-3.** On a clean supported target, complete both [bootstrap routes and
  first-Agent journeys](end2end.md). Change an eligible environment without
  editing the steps. Reject an incompatible choice before setup.
- **AC-4.** For a fork, a reviewed PR, a merge group, a main push and a release,
  verify the allowed tests and credentials. Reject missing or unrelated proof.
  No third workflow executes tests when the migration ends.
- **AC-5.** Apply the [stage 2 comparisons](merge.md#stage-2-exit-criteria)
  to later moves. Verify execution, fixture sharing, cleanup on failure and
  performance. Keep the current callers if any comparison fails.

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
