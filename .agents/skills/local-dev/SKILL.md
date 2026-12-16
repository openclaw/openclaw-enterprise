---
name: local-dev
description: Develop OpenClaw Enterprise changes with proportional verification and source-backed flow documentation for non-trivial behavior.
dependencies: [design-review, enterprise-testing, mermaid-diagrams, technical-writing]
---

# Local development

Use this skill for repository development changes. Read the root and applicable
nested `AGENTS.md` in the checkout you will change. Use the
[design guidance](../../../docs/contributing/design-philosophy.md) and the
owning reference. Keep work within approved scope and preserve unrelated work.
Run repository commands from its root; bundled `./` paths below are relative to
this skill directory. No global skill installation is required.

## Required boundaries

**Keep internal context private.** This repository is public. Never include
internal names, code names or private background, even for attribution. Use
public product names or neutral descriptions. Check the entire change before
handoff or publication, including examples, fixtures, generated files, commits
and PR text. Remove any such references.

**Keep implementation-specific behavior in its Driver or Backend.** Core code
must use platform contracts. Never bypass them with special cases, defaults
or direct calls for one implementation, vendor or deployment. Extend the
owning contract when necessary. For Driver changes, follow the
[Driver RFC rule](../../../AGENTS.md#submit-an-rfc-before-changing-a-driver-contract).

If a developer or agent proposes or introduces such a violation, **stop the
session's implementation work**. Identify the code or design, explain the
boundary and request a design that moves the behavior to its Driver or Backend.
Do not implement, commit or publish the violation. Resume only after the revised
design resolves it and the user approves.

## Keep one contract per Driver capability

Use the [proposed Driver checklist](../../../specs/rfcs/20261216-driver-contract-parity.md#review-a-new-implementation)
before adding or changing a Driver. Start with a working request for a
shared feature. Change only the Installation's Driver selection and
connection settings. The same request must still produce the result the
contract guarantees. For the first implementation, record the request
and expected result with the contract.

- Reuse the API, response fields, configuration schema, CLI flags and
  Console workflow. Define defaults, units, limits and the meaning of
  omitted, empty and null values once in the shared contract.
- Let the resource owner validate and authorize the request. Share the
  decision logic across preview, save, deployment, supported live changes
  and recovery. Preserve each approval and restriction. Never ask an operator
  to grant the same access twice.
- Keep native translation and enforcement in the Driver. Distinguish saved
  settings from confirmed effects. Preserve error, retry, revocation, audit
  and cleanup behavior. Declare limits through capability discovery. Refuse
  unsupported requests without dropping fields or widening access. Follow
  the Driver RFC rule above if the contract must change.

## Workflow

1. Follow the caller through the current source and flow. Identify what the
   owner promises, which inputs it can trust and what the operator sees if the
   operation fails or runs again. Check why existing limits apply.
2. Choose the simplest change that covers the approved behavior. Check an
   ordinary variation. If changing one setting requires edits in several
   components, look for a decision they should share. Preserve authorization,
   state and ownership checks. When extracting behavior, keep dependencies
   explicit and factories focused.
3. Apply the flow-doc trigger below. For a qualifying change, read
   [the workflow](./references/flow-doc/workflow.md) and update the existing
   behavior flow in the same change. Use [the template](./references/flow-doc/template.md)
   only when no existing document owns that flow. Use $mermaid-diagrams for
   diagram semantics. For these flow docs, override its notation defaults: start
   the Mermaid block with `graph TD`, omit Mermaid YAML frontmatter, and retain
   this workflow's required sections so the bundled validator accepts it.
4. Use $technical-writing when creating, editing, or reviewing documentation.
   Update affected current references, guides, and navigation. Preserve historical
   specs and user-owned Manual Notes. Do not create a second source of truth.
5. Use $enterprise-testing to select proportional checks and satisfy repository
   integration requirements for new functionality. [Name and group every new test](#name-and-group-tests).
   For integration coverage, also follow [Add integration tests](#add-integration-tests).
   For instruction-only changes, check docs, links, skill resources and bundled
   executables. Do not run product tests for prose. Never run `npm run precommit`.
   When changing a default image version, source pin, or bundled runtime version,
   always complete [image version verification](./references/image-version-verification.md)
   before merging. A green ordinary PR check does not replace this workflow.
6. Review the resulting path, including failure and cleanup where relevant.
   For substantial changes, use $design-review to assess design and readability
   separately from correctness. Remove superseded logic within scope.
7. When publication is authorized, follow the
   [PR policy](../../../CONTRIBUTING.md#prepare-a-pull-request).
   Verify identity, repository URLs, and the push destination. Preserve existing
   remotes; their names do not establish ownership. Preserve the head repository
   and branch when updating an assigned existing PR. Use the verified base for
   branch comparisons and reviews.
   Complete the [PR readiness checklist](./references/pr-readiness.md) before
   requesting review and recheck its merge requirements at the final PR head.
8. Report changed behavior, the flow updated (or a short reason none is needed),
   checks run, and remaining verification gaps. Do not equate a structural doc
   check with proof of runtime behavior.

## Name and group tests

1. Choose one owner for each new test from the [scenario taxonomy](../../../docs/testing/scenario-taxonomy.md).
   Update it with the [scenario catalog](../../../scripts/ci/qa-scenarios.json) when a path changes.
   Use QA Matrix for a feature such as `agent/chat`. Use End2End for a complete
   use case across features, such as `first-agent/console`.
2. Name the scenario `{topic}+/{scenario}`. Use one or more feature segments
   and one final scenario name. Separate them with `/`. Each segment must match
   `[a-z0-9]+(?:-[a-z0-9]+)*`. A path cannot name both a topic and a scenario.
   Use `drivers/sandbox/openshell/git-access` for OpenShell Git behavior.
   Chat on OpenShell stays `agent/chat`. Keep environment choices separate.
   Name a client only when the procedure itself is under test.
3. Extend a scenario when the caller expects the same result. Give each test
   a descriptive title. Keep unit, denial, retry and cleanup checks with their
   flow. Add a scenario only for an independent result that a caller can observe.
   Helpers can serve several scenarios. A supporting check alone cannot prove a flow.
4. [Register the test](../../../docs/testing/ci.md#register-a-test-under-a-scenario)
   in its existing lane. Map new titles in `ownership.cases`. Use
   `ownership.scenario` outside Advisory only for a file with one result.
   Run both registration checks in the linked guide against the target branch.
   Assigning a path does not authorize changes to selectors, jobs, triggers or credentials.

Preserve existing shared setup and teardown. Register cleanup on acquisition,
including during partial setup. Keep mutable state per test and incompatible
configurations separate. One fixture owner starts shared teardown once after
all users stop, even on failure. Preserve existing cleanup retries and recovery.
Report both test and cleanup failures.

## Add integration tests

Extend existing coverage first. Register new `*.test.ts` integration files in
their CI lane. Keep each use case with its authorized caller until it moves.
Use the QA matrix for new feature integration scenarios.

1. Extend the supported Agent workflow in
   `tests/integration/qa-matrix-real.test.mjs`. Exercise real callers and dependencies,
   including meaningful failure cases. Use owned disposable fixtures and cleanup.
2. Reuse the selector for added checks. Register new selectors, presets and inputs in
   `tests/helpers/qa-selection.mjs`. Update
   [QA manifest](../../../scripts/ci/test-suites/qa-matrix.json) for new inputs, files, or preparation;
   update [hosted credential setup](../../../scripts/ci/qa-matrix-credentials.mjs) when credentials change.
3. Keep opt-in cases opt-in. Record each selector and its configurations in
   `ownership.selectors`. Match hosted outcomes to [verification stages](../../../scripts/ci/qa-matrix-stages.ts).
   Reuse the [planner's installation](../../../scripts/ci/qa-advisory.mjs), catalogs
   and cleanup. Explain required isolation in `ownership.isolationReason`.
   [Preview the selection](../../../docs/testing/ci.md#select-qa-advisory-by-feature)
   and verify shared setup and teardown. Preserve eligibility on `main` and
   trusted PRs labeled `full-qa`. Scope credentials to the job's environment.
4. Update the [QA scenarios and advisory coverage](../../../docs/testing/ci.md#qa-matrix).
   Follow the [fixture conventions](../../../docs/testing/fixtures-and-scenarios.md)
   and run the selected scenario with its required prerequisites. Verify passing
   cases without skips and complete run-owned cleanup; report any missing proof.

## When a flow doc is required

A change is **non-trivial** when it adds or materially changes a runtime path,
state transition, ownership or authorization boundary, persistence behavior,
external integration, asynchronous handoff, or consequential decision/failure
handling. This includes fixes and refactors that change how these work even if
an API signature stays the same. Size and line count do not decide the trigger:
a one-line authorization or retry-policy change can qualify.

Create or update a source-backed flow doc for every such change. Cover the
changed path and its meaningful boundaries, not every touched file. Prefer a
focused update to an existing behavior-named document under `docs/flows/`;
create a new one only for a distinct runtime flow without an existing owner.
Link adjacent phases instead of duplicating their traces.

Typos, formatting, copy/link corrections, comment-only edits, behavior-preserving
local renames, and test-only or instruction-only maintenance do not require a
new flow doc when they leave the documented lifecycle accurate. Correct stale
source pointers or flow claims if those edits invalidate them. An explicit
request for a flow doc still applies. Do not manufacture runtime documentation
for an instruction change merely to satisfy this skill.

## Resources and validation

- [Image version verification](./references/image-version-verification.md): mandatory
  native image checks before merging version changes and publication follow-through.
- [PR readiness checklist](./references/pr-readiness.md): evidence and handoff
  requirements before review and merge.
- [Flow workflow](./references/flow-doc/workflow.md): source gathering, sections,
  preservation, provenance, and the required validator command.
- [Flow template](./references/flow-doc/template.md): scaffold for new flow docs.
- [Validator](./scripts/validate_flow_doc.py): portable structural checks using
  Python 3.10+ and only its standard library; no package installation needed.

Flow guidance and validator are adapted from Specy 2.0.0. The repository owns
this adaptation; it has no dependency on personal skills, memory stores, or
session lookup tools. See the developer-skills catalog for provenance.
