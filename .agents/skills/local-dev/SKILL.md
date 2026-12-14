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
   integration requirements for new functionality. Follow
   [Add integration tests](#add-integration-tests) when adding coverage. For instruction-only changes,
   check docs, links, skill resources, and any bundled executable; do not run
   product runtime suites solely for prose. Never run `npm run precommit`.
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

## Add integration tests

Choose a [catalog path](../../../scripts/ci/qa-scenarios.json) such as `agent/chat`.
[Register the test](../../../docs/testing/ci.md#register-a-test-under-a-scenario)
in its existing lane. Map new titles in `ownership.cases`. Use
`ownership.scenario` outside Advisory only for a file with one result.
Keep use cases with their authorized callers. Run both registration checks
in the linked guide against the target branch.

1. Extend the supported Agent workflow in
   `tests/integration/qa-matrix-real.test.mjs`. Exercise real callers and dependencies,
   including meaningful failure cases. Use owned disposable fixtures and cleanup.
2. Reuse the selector for added checks. Register new selectors, presets and inputs in
   `tests/helpers/qa-selection.mjs`. Update
   [QA manifest](../../../scripts/ci/test-suites/qa-matrix.json) for new inputs, files, or preparation;
   update [hosted credential setup](../../../scripts/ci/qa-matrix-credentials.mjs) when credentials change.
3. Record each selector in `ownership.selectors`. Match hosted outcomes to
   [verification stages](../../../scripts/ci/qa-matrix-stages.ts). Keep opt-in
   cases opt-in. Reuse the [planner's installation](../../../scripts/ci/qa-advisory.mjs),
   catalogs and cleanup. Explain required isolation in `ownership.isolationReason`.
   Preview the selection and verify one shared teardown after all users stop,
   including after failure. Preserve trusted-PR eligibility and credential scope.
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
